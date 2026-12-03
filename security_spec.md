# RailOne Firestore Security Specification

## Phase 0: Data Invariants
1. **Default Deny:** Any path not explicitly matched is denied for all reads and writes.
2. **Authenticated Identity & Strict Admin Verification:** No unauthenticated (`auth == null`) requests may read or write any document. APK/Web users authenticate silently via Firebase Anonymous Auth (`request.auth != null`) and remain strictly isolated to their own `uid` and claimed MPIN; Admin access (`isAdmin()`) additionally mandates `email_verified == true` and explicit Admin allowlist verification.
3. **Sharded 1-Lakh Pool Protection & Anti-Forgery:** Only an Admin may create, list, or delete `mpinShards`, `mpinBuckets`, and `mpinClaims`. Standard users may NEVER `list` `mpinBuckets` or `mpinCodes`; first-time MPIN activation requires cryptographic SHA-256 proof against `mpinBuckets/{bucketId}` (`get()` + `hashing.sha256`) and atomic creation of `mpinClaims/{mpin}` (`existsAfter`).
4. **One User, One MPIN Ownership:** Once claimed, `mpinCodes/{mpin}` binds strictly to the owning `identityHash` (SHA-256 of normalized Name + Mobile) and `ownerUid`, preventing any other user from claiming or hijacking it. Same-user re-login across Anonymous UID refreshes requires matching `identityHash` (and matching `deviceId` when `deviceLocked == true`).
5. **PII Isolation:** `mpinShards`, `mpinBuckets`, and `mpinCodes` store zero PII (no name, mobile, or email). User PII resides exclusively in `mpinClaims/{mpin}` and `users/{userId}/accounts/{accountKey}`, readable only by the owning UID or an Admin.
6. **User Snapshot Isolation & Temporal Integrity:** `users/{userId}/accounts/{accountKey}` requires the parent `users/{userId}` document to exist (Master Gate), verifies `ownerUid == request.auth.uid`, enforces strict key allowlists (`hasAll`/`hasOnly` + `affectedKeys().hasOnly()`), validates all timestamps against `request.time`, and restricts R-Wallet credits strictly to Admins or verified booking cancellation refunds.

## The "Dirty Dozen" Rejection Payloads
1. **Unauthenticated read:** `get /mpinCodes/Ab12Cd` or `get /mpinBuckets/0a` with `auth == null` -> `PERMISSION_DENIED`.
2. **Anonymous/Unverified Admin privilege escalation:** `list /mpinShards`, `list /mpinCodes`, or `set /adminConfig/global` with anonymous auth or `auth.token.email_verified == false` -> `PERMISSION_DENIED`.
3. **Non-admin list MPINs or hash buckets:** `list /mpinBuckets` or `list /mpinShards` as standard user -> `PERMISSION_DENIED`.
4. **Forged MPIN activation:** `create /mpinCodes/FAKE99` where SHA-256(FAKE99) does not match `/mpinBuckets/{hex2}` metadata -> `PERMISSION_DENIED`.
5. **Cross-user MPIN hijack:** `update /mpinCodes/Ab12Cd` changing `ownerUid` from `"uidA"` to `"uidB"` without matching `identityHash` -> `PERMISSION_DENIED`.
6. **Shadow field injection:** `create /users/uid1/accounts/acc1` or `/mpinBuckets/0a` with extra field `isAdmin: true` -> `PERMISSION_DENIED`.
7. **Orphan claim without code batch:** `create /mpinClaims/Ab12Cd` without creating/updating `/mpinCodes/Ab12Cd.ownerUid` in the same batch -> `PERMISSION_DENIED`.
8. **Spoofed timestamp:** `update /users/uid1/accounts/acc1` or `/mpinShards/shard_0000` setting `updatedAt != request.time` -> `PERMISSION_DENIED`.
9. **Mutable createdAt / serialNumber:** `update /mpinCodes/Ab12Cd` altering `serialNumber` or `batchId` -> `PERMISSION_DENIED`.
10. **ID Poisoning:** `create /users/uid1/accounts/bad..id` or `get /mpinBuckets/zzz` -> `PERMISSION_DENIED`.
11. **Non-admin adminConfig or shard write:** `update /adminConfig/global` or `create /mpinShards/shard_0000` as non-admin user -> `PERMISSION_DENIED`.
12. **List user accounts cross-UID:** `list /users/uidA/accounts` requested by `"uidB"` -> `PERMISSION_DENIED`.
13. **Non-admin wallet balance inflation:** `update /users/uid1/accounts/acc1` increasing `profile.rWalletBalance` without booking cancellation -> `PERMISSION_DENIED`.
