import {
  collection,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import {
  auth,
  db,
  firebaseConfig,
  handleFirestoreError,
  OperationType,
} from './firebase';
import type {
  BookingRecord,
  FeedbackEntry,
  RailMadadComplaint,
  SavedPassenger,
  UserProfile,
  WalletTransaction,
} from '../types/rail';
import type { UserDataSnapshot } from '../utils/railLogic';
import type {
  AdminAuditLog,
  AdminMpinRecord,
  AdminMpinStatus,
  AdminStats,
  AdminUserHistorySummary,
} from '../components/AdminPanelView';
import {
  isSafeUserFirestoreSession,
  isVerifiedGoogleAuthUser,
  mapFirestoreAccountToAdminUserSummary,
} from '../utils/firebaseAdminHelpers';
import {
  buildMpinBucketPatches,
  buildMpinShards,
  buildUserIdentityHash,
  decodeBucketTokenValue,
  decodeShardEntry,
  encodeShardEntry,
  getMpinBucketId,
  getMpinHashKey,
  MPIN_SHARD_SIZE,
  type CompactMpinPoolEntry,
} from '../utils/mpinShards';

const ADMIN_BOOTSTRAP_EMAIL = 'indsamantaabhijit3691@gmail.com';
const UPPER_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER_CHARS = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT_CHARS = '23456789';
const ALL_MPIN_CHARS = UPPER_CHARS + LOWER_CHARS + DIGIT_CHARS;

export function sanitizeFirestoreId(raw: string, fallback = 'default_user'): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  return cleaned || fallback;
}

export function sanitizeForFirestore<T>(input: T): T {
  if (input === null || input === undefined) {
    return null as T;
  }
  if (Array.isArray(input)) {
    return input.map((item) => sanitizeForFirestore(item)) as unknown as T;
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeForFirestore(v);
      }
    }
    return out as T;
  }
  return input;
}

function timestampToIso(value: unknown, fallback = ''): string {
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return fallback;
}

function formatFirestoreQuotaMessage(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("Free daily read units per project")) {
    return `Quota exceeded for daily Firestore reads (resets tomorrow). Manage database: https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firebaseConfig.firestoreDatabaseId}/data?openUpgradeDialog=true`;
  }
  if (msg.includes('Quota exceeded') || msg.includes('resource-exhausted')) {
    return 'Firestore daily quota exceeded on the free Spark tier. Quota resets automatically tomorrow.';
  }
  return null;
}

function isPermissionDeniedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes('permission-denied') || msg.includes('missing or insufficient permissions');
}

function generateUniqueAlphanumericMpins(count: number, usedSet: Set<string>): string[] {
  const result: string[] = [];
  const randBuf = new Uint32Array(2048);
  let randIdx = randBuf.length;
  const nextRand = (): number => {
    if (randIdx >= randBuf.length) {
      crypto.getRandomValues(randBuf);
      randIdx = 0;
    }
    return randBuf[randIdx++];
  };

  while (result.length < count) {
    const c0 = DIGIT_CHARS[nextRand() % DIGIT_CHARS.length];
    const c1 = UPPER_CHARS[nextRand() % UPPER_CHARS.length];
    const c2 = LOWER_CHARS[nextRand() % LOWER_CHARS.length];
    const c3 = ALL_MPIN_CHARS[nextRand() % ALL_MPIN_CHARS.length];
    const c4 = ALL_MPIN_CHARS[nextRand() % ALL_MPIN_CHARS.length];
    const c5 = ALL_MPIN_CHARS[nextRand() % ALL_MPIN_CHARS.length];
    const chars = [c0, c1, c2, c3, c4, c5];
    for (let i = chars.length - 1; i > 0; i -= 1) {
      const j = nextRand() % (i + 1);
      const tmp = chars[i];
      chars[i] = chars[j];
      chars[j] = tmp;
    }
    const code = chars.join('');
    if (!usedSet.has(code)) {
      usedSet.add(code);
      result.push(code);
    }
  }
  return result;
}

function makeLogId(prefix = 'log'): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`.slice(0, 64);
}

// ============================================================================
// User Root & Account Snapshot Operations
// ============================================================================

export async function ensureUserRoot(
  user: User,
  activeAccountKey: string,
  preferredDisplayName?: string
): Promise<void> {
  if (!isSafeUserFirestoreSession({ liveAuthUser: auth.currentUser, stateUser: user })) {
    throw new Error('Firebase user session expired. Please retry.');
  }
  const userPath = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  const safeKey = sanitizeFirestoreId(activeAccountKey);
  const cleanPreferred = (preferredDisplayName || '').trim().slice(0, 100);

  try {
    const existingSnap = await getDoc(ref);
    if (!existingSnap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email: (user.email || `${user.uid}@railone.user`).slice(0, 160),
        displayName: (cleanPreferred || user.displayName || 'RailOne User').slice(0, 100),
        activeAccountKey: safeKey,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        email: (user.email || existingSnap.data().email || `${user.uid}@railone.user`).slice(0, 160),
        displayName: (
          cleanPreferred ||
          user.displayName ||
          existingSnap.data().displayName ||
          'RailOne User'
        ).slice(0, 100),
        activeAccountKey: safeKey,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, userPath);
  }
}

export interface FirestoreUserAccountRecord {
  accountKey: string;
  mpin: string;
  snapshot: UserDataSnapshot;
  updatedAt: string;
}

export async function loadAllUserAccountsFromFirestore(
  user: User
): Promise<FirestoreUserAccountRecord[]> {
  if (!isSafeUserFirestoreSession({ liveAuthUser: auth.currentUser, stateUser: user })) {
    return [];
  }
  const path = `users/${user.uid}/accounts`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'users', user.uid, 'accounts'),
        where('ownerUid', '==', user.uid)
      )
    );
    return snap.docs.map((docSnap) => {
      const data = docSnap.data();
      return {
        accountKey: String(data.accountKey || docSnap.id),
        mpin: typeof data.mpin === 'string' ? data.mpin : '',
        snapshot: {
          profile: data.profile as UserProfile,
          bookings: Array.isArray(data.bookings) ? (data.bookings as BookingRecord[]) : [],
          savedPassengers: Array.isArray(data.savedPassengers)
            ? (data.savedPassengers as SavedPassenger[])
            : [],
          walletTransactions: Array.isArray(data.walletTransactions)
            ? (data.walletTransactions as WalletTransaction[])
            : [],
          complaints: Array.isArray(data.complaints)
            ? (data.complaints as RailMadadComplaint[])
            : [],
          feedbacks: Array.isArray(data.feedbacks) ? (data.feedbacks as FeedbackEntry[]) : [],
        },
        updatedAt: timestampToIso(data.updatedAt),
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function loadUserAccountFromFirestore(
  user: User,
  accountKey: string
): Promise<FirestoreUserAccountRecord | null> {
  if (!isSafeUserFirestoreSession({ liveAuthUser: auth.currentUser, stateUser: user })) {
    return null;
  }
  const safeKey = sanitizeFirestoreId(accountKey);
  const path = `users/${user.uid}/accounts/${safeKey}`;
  try {
    const snap = await getDoc(doc(db, 'users', user.uid, 'accounts', safeKey));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      accountKey: safeKey,
      mpin: typeof data.mpin === 'string' ? data.mpin : '',
      snapshot: {
        profile: data.profile as UserProfile,
        bookings: Array.isArray(data.bookings) ? (data.bookings as BookingRecord[]) : [],
        savedPassengers: Array.isArray(data.savedPassengers)
          ? (data.savedPassengers as SavedPassenger[])
          : [],
        walletTransactions: Array.isArray(data.walletTransactions)
          ? (data.walletTransactions as WalletTransaction[])
          : [],
        complaints: Array.isArray(data.complaints)
          ? (data.complaints as RailMadadComplaint[])
          : [],
        feedbacks: Array.isArray(data.feedbacks) ? (data.feedbacks as FeedbackEntry[]) : [],
      },
      updatedAt: timestampToIso(data.updatedAt),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export function subscribeUserAccountInFirestore(
  user: User,
  accountKey: string,
  onUpdate: (record: FirestoreUserAccountRecord) => void
): () => void {
  if (!isSafeUserFirestoreSession({ liveAuthUser: auth.currentUser, stateUser: user })) {
    return () => {};
  }
  const safeKey = sanitizeFirestoreId(accountKey);
  const path = `users/${user.uid}/accounts/${safeKey}`;
  const ref = doc(db, 'users', user.uid, 'accounts', safeKey);
  return onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) return;
      const data = snap.data();
      onUpdate({
        accountKey: safeKey,
        mpin: typeof data.mpin === 'string' ? data.mpin : '',
        snapshot: {
          profile: data.profile as UserProfile,
          bookings: Array.isArray(data.bookings) ? (data.bookings as BookingRecord[]) : [],
          savedPassengers: Array.isArray(data.savedPassengers)
            ? (data.savedPassengers as SavedPassenger[])
            : [],
          walletTransactions: Array.isArray(data.walletTransactions)
            ? (data.walletTransactions as WalletTransaction[])
            : [],
          complaints: Array.isArray(data.complaints)
            ? (data.complaints as RailMadadComplaint[])
            : [],
          feedbacks: Array.isArray(data.feedbacks) ? (data.feedbacks as FeedbackEntry[]) : [],
        },
        updatedAt: timestampToIso(data.updatedAt),
      });
    },
    (err) => {
      console.warn(`Firestore account listener error on ${path}:`, err);
    }
  );
}

export async function saveUserAccountToFirestore(
  user: User,
  accountKey: string,
  mpin: string,
  snapshot: UserDataSnapshot,
  baseWalletBalance?: number | null
): Promise<UserDataSnapshot> {
  const safeKey = sanitizeFirestoreId(accountKey);
  await ensureUserRoot(user, safeKey, snapshot.profile.name);

  const accountPath = `users/${user.uid}/accounts/${safeKey}`;
  const ref = doc(db, 'users', user.uid, 'accounts', safeKey);
  const incomingBalance = Math.max(
    0,
    Math.min(1_000_000, Number(snapshot.profile.rWalletBalance) || 0)
  );
  const cleanBookings = sanitizeForFirestore(snapshot.bookings.slice(0, 200));
  const cleanPassengers = sanitizeForFirestore(snapshot.savedPassengers.slice(0, 100));
  let cleanWalletTx = sanitizeForFirestore(snapshot.walletTransactions.slice(0, 300));
  const cleanComplaints = sanitizeForFirestore(snapshot.complaints.slice(0, 100));
  const cleanFeedbacks = sanitizeForFirestore(snapshot.feedbacks.slice(0, 100));

  try {
    const existingSnap = await getDoc(ref);
    if (!existingSnap.exists()) {
      const initialBalance = Math.min(5001, incomingBalance);
      const clientSafeWalletTx = sanitizeForFirestore(
        cleanWalletTx.filter(
          (t) =>
            t &&
            t.category !== 'Admin Adjustment' &&
            !(typeof t.id === 'string' && t.id.startsWith('wt-adm-'))
        )
      );
      const incomingProfileCopy: Record<string, unknown> = {
        ...(snapshot.profile as unknown as Record<string, unknown>),
      };
      delete incomingProfileCopy.adminWalletUpdatedAt;
      const cleanProfile = sanitizeForFirestore({
        ...incomingProfileCopy,
        name: (snapshot.profile.name || '').slice(0, 100),
        userId: safeKey,
        mobile: (snapshot.profile.mobile || '').replace(/\D/g, '').slice(0, 15),
        rWalletBalance: initialBalance,
        mpinSet: Boolean(snapshot.profile.mpinSet),
        isGuest: Boolean(snapshot.profile.isGuest),
      });
      await setDoc(ref, {
        ownerUid: user.uid,
        accountKey: safeKey,
        mpin: mpin && /^[A-Za-z0-9]{6}$/.test(mpin) ? mpin : '',
        profile: cleanProfile,
        bookings: cleanBookings,
        savedPassengers: cleanPassengers,
        walletTransactions: clientSafeWalletTx,
        complaints: cleanComplaints,
        feedbacks: cleanFeedbacks,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return {
        ...snapshot,
        profile: { ...snapshot.profile, userId: safeKey, rWalletBalance: initialBalance },
        walletTransactions: clientSafeWalletTx,
      };
    }

    const existingData = existingSnap.data();
    const existingMpin = typeof existingData.mpin === 'string' ? existingData.mpin : '';
    const existingProfile =
      existingData.profile && typeof existingData.profile === 'object'
        ? (existingData.profile as Record<string, unknown>)
        : {};
    const prevRaw = Number(existingProfile.rWalletBalance ?? incomingBalance);
    const prevBalance = Number.isFinite(prevRaw)
      ? Math.max(0, Math.min(1_000_000, prevRaw))
      : incomingBalance;

    let refundAllowance = 0;
    const prevBookings = Array.isArray(existingData.bookings) ? existingData.bookings : [];
    const prevById = new Map<string, Record<string, unknown>>();
    for (const raw of prevBookings) {
      if (raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string') {
        prevById.set((raw as { id: string }).id, raw as Record<string, unknown>);
      }
    }
    for (const b of cleanBookings) {
      if (!b?.id || (b.status !== 'Cancelled' && b.status !== 'Refunded')) continue;
      const prevMatch = prevById.get(b.id);
      if (!prevMatch) continue;
      const prevStatus = String(prevMatch.status ?? '');
      if (prevStatus !== 'Cancelled' && prevStatus !== 'Refunded') {
        const refundAmt = Number(b.refundAmount ?? prevMatch.fare ?? b.fare ?? 0);
        if (Number.isFinite(refundAmt) && refundAmt > 0) {
          refundAllowance += Math.min(50_000, refundAmt);
        }
      }
    }

    const prevTx = Array.isArray(existingData.walletTransactions)
      ? (existingData.walletTransactions as WalletTransaction[])
      : [];
    const prevAdminTxIds = new Set(
      prevTx
        .filter(
          (t) =>
            t &&
            (t.category === 'Admin Adjustment' ||
              (typeof t.id === 'string' && t.id.startsWith('wt-adm-')))
        )
        .map((t) => String(t.id ?? ''))
        .filter(Boolean)
    );

    // Non-admin client writes must never inject unapplied Admin Adjustment entries into Firestore.
    cleanWalletTx = sanitizeForFirestore(
      cleanWalletTx.filter((t) => {
        if (!t || typeof t !== 'object') return false;
        const id = String(t.id ?? '');
        const isAdminEntry = t.category === 'Admin Adjustment' || id.startsWith('wt-adm-');
        return !isAdminEntry || (id !== '' && prevAdminTxIds.has(id));
      })
    );

    let safeBalance = incomingBalance;
    if (typeof baseWalletBalance === 'number' && Number.isFinite(baseWalletBalance)) {
      const cleanBase = Math.max(0, Math.min(1_000_000, baseWalletBalance));
      const boundedDelta = Math.min(incomingBalance - cleanBase, refundAllowance);
      safeBalance = Number(
        Math.max(0, Math.min(1_000_000, prevBalance + boundedDelta)).toFixed(2)
      );
      if (Math.abs(prevBalance - cleanBase) > 0.001) {
        const incomingIds = new Set(cleanWalletTx.map((t) => t?.id).filter(Boolean));
        const missingAdminTx = prevTx.filter(
          (t) => t && t.category === 'Admin Adjustment' && t.id && !incomingIds.has(t.id)
        );
        if (missingAdminTx.length > 0) {
          cleanWalletTx = sanitizeForFirestore([...missingAdminTx, ...cleanWalletTx].slice(0, 300));
        }
      }
    } else {
      safeBalance = Number(
        Math.max(0, Math.min(incomingBalance, prevBalance + refundAllowance, 1_000_000)).toFixed(2)
      );
    }

    const existingAdminTs =
      typeof existingProfile.adminWalletUpdatedAt === 'string' &&
      existingProfile.adminWalletUpdatedAt.trim()
        ? existingProfile.adminWalletUpdatedAt.trim()
        : undefined;
    const incomingProfileCopy: Record<string, unknown> = {
      ...(snapshot.profile as unknown as Record<string, unknown>),
    };
    delete incomingProfileCopy.adminWalletUpdatedAt;

    const cleanProfile = sanitizeForFirestore({
      ...incomingProfileCopy,
      name: (snapshot.profile.name || '').slice(0, 100),
      userId: safeKey,
      mobile: (snapshot.profile.mobile || '').replace(/\D/g, '').slice(0, 15),
      rWalletBalance: safeBalance,
      mpinSet: Boolean(snapshot.profile.mpinSet),
      isGuest: Boolean(snapshot.profile.isGuest),
      ...(existingAdminTs ? { adminWalletUpdatedAt: existingAdminTs } : {}),
    });

    await updateDoc(ref, {
      mpin: existingMpin || (mpin && /^[A-Za-z0-9]{6}$/.test(mpin) ? mpin : ''),
      profile: cleanProfile,
      bookings: cleanBookings,
      savedPassengers: cleanPassengers,
      walletTransactions: cleanWalletTx,
      complaints: cleanComplaints,
      feedbacks: cleanFeedbacks,
      updatedAt: serverTimestamp(),
    });

    return {
      ...snapshot,
      profile: {
        ...snapshot.profile,
        userId: safeKey,
        rWalletBalance: safeBalance,
        ...(existingAdminTs ? { adminWalletUpdatedAt: existingAdminTs } : {}),
      },
      walletTransactions: cleanWalletTx,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, accountPath);
  }
}

// ============================================================================
// User MPIN Verification & Atomic Claim
// ============================================================================

async function recordFailedLoginLog(
  user: User,
  mpin: string,
  reason: string,
  deviceId: string,
  deviceType: 'Android' | 'iOS'
): Promise<void> {
  const safeMpin = (mpin.trim().replace(/[^A-Za-z0-9_-]/g, '') || 'INVALID').slice(0, 12);
  const logId = makeLogId('fail');
  try {
    await setDoc(doc(db, 'loginLogs', logId), {
      actorUid: user.uid,
      mpin: safeMpin,
      outcome: 'Failed',
      reason: reason.slice(0, 200),
      deviceId: deviceId.slice(0, 128),
      deviceType,
      attemptedAt: serverTimestamp(),
    });
  } catch {
    // non-fatal if audit log fails on unauthenticated/quota check
  }
}

export interface VerifyMpinFirestoreResult {
  ok: boolean;
  error?: string;
  authoritativeDeny?: boolean;
  serverSnapshot?: UserDataSnapshot | null;
  resolvedAccount?: {
    userKey: string;
    userName: string;
    userMobile: string;
  } | null;
}

export async function verifyAndClaimMpinInFirestore(params: {
  user: User;
  enteredMpin: string;
  userName: string;
  userMobile: string;
  userKey: string;
  deviceId: string;
  deviceType: 'Android' | 'iOS';
}): Promise<VerifyMpinFirestoreResult> {
  const { user, enteredMpin, userName, userMobile, userKey, deviceId, deviceType } = params;
  const cleanMpin = enteredMpin.trim();
  const cleanName = userName.trim().replace(/\s+/g, ' ');
  const cleanMobile = userMobile.replace(/\D/g, '').slice(0, 15);
  const safeKey = sanitizeFirestoreId(userKey);

  if (!/^[A-Za-z0-9]{6}$/.test(cleanMpin)) {
    return {
      ok: false,
      error: 'MPIN must be 6 characters (digits, uppercase and lowercase letters).',
    };
  }

  const codePath = `mpinCodes/${cleanMpin}`;
  const codeRef = doc(db, 'mpinCodes', cleanMpin);
  const claimRef = doc(db, 'mpinClaims', cleanMpin);

  let codeSnap;
  try {
    codeSnap = await getDoc(codeRef);
  } catch (err) {
    const quota = formatFirestoreQuotaMessage(err);
    if (quota) return { ok: false, error: quota };
    if (isPermissionDeniedError(err)) {
      return {
        ok: false,
        error: 'Unable to read MPIN record cleanly from Firestore.',
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to reach Firestore.',
    };
  }

  const nowIso = new Date().toISOString();
  const logId = makeLogId('ok');
  const logRef = doc(db, 'loginLogs', logId);
  let resolvedKey = safeKey;
  let resolvedAccount: { userKey: string; userName: string; userMobile: string } | null =
    cleanName && /^\d{10}$/.test(cleanMobile)
      ? { userKey: safeKey, userName: cleanName, userMobile: cleanMobile }
      : null;

  const incomingIdentityHash = buildUserIdentityHash(cleanName, cleanMobile);

  // Path A: MPIN is not in sparse mpinCodes yet -> verify O(1) via SHA-256 hash in mpinBuckets
  if (!codeSnap.exists()) {
    const bucketId = getMpinBucketId(cleanMpin);
    const hashKey = getMpinHashKey(cleanMpin);
    let bucketSnap;
    try {
      bucketSnap = await getDoc(doc(db, 'mpinBuckets', bucketId));
    } catch (err) {
      const quota = formatFirestoreQuotaMessage(err);
      if (quota) return { ok: false, error: quota };
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to verify MPIN bucket in Firestore.',
      };
    }

    const tokensMap =
      bucketSnap.exists() && typeof bucketSnap.data()?.tokens === 'object'
        ? (bucketSnap.data().tokens as Record<string, unknown>)
        : null;
    const rawToken = tokensMap ? tokensMap[hashKey] : undefined;
    const bucketMeta = decodeBucketTokenValue(rawToken);

    if (!bucketMeta) {
      await recordFailedLoginLog(user, cleanMpin, 'MPIN not found in database', deviceId, deviceType);
      return {
        ok: false,
        error: 'Invalid or unregistered MPIN. Contact admin for a valid MPIN.',
      };
    }

    if (bucketMeta.expiresAt && new Date(bucketMeta.expiresAt).getTime() <= Date.now()) {
      await recordFailedLoginLog(user, cleanMpin, 'MPIN has Expired', deviceId, deviceType);
      return {
        ok: false,
        authoritativeDeny: true,
        error: 'This MPIN has Expired. Please request a fresh MPIN.',
      };
    }

    if (!cleanName || !/^\d{10}$/.test(cleanMobile) || !incomingIdentityHash) {
      return {
        ok: false,
        error:
          'New user MPIN requires your Full Name and 10-digit Mobile Number first. Click "Different User?" to enter them.',
      };
    }

    try {
      const batch = writeBatch(db);
      batch.set(codeRef, {
        mpin: cleanMpin,
        serialNumber: bucketMeta.serialNumber,
        batchId: bucketMeta.batchId,
        status: 'Used',
        ownerUid: user.uid,
        identityHash: incomingIdentityHash,
        deviceId: deviceId.slice(0, 128),
        deviceLocked: bucketMeta.deviceLocked,
        totalLoginCount: 1,
        failedAttempts: 0,
        generatedAt: serverTimestamp(),
        expiresAt: bucketMeta.expiresAt,
        firstLoginAt: nowIso,
        lastLoginAt: nowIso,
        updatedAt: serverTimestamp(),
      });
      batch.set(claimRef, {
        mpin: cleanMpin,
        serialNumber: bucketMeta.serialNumber,
        ownerUid: user.uid,
        boundUserKey: safeKey,
        boundUserName: cleanName.slice(0, 100),
        boundUserMobile: cleanMobile,
        deviceId: deviceId.slice(0, 128),
        deviceType,
        firstLoginAt: serverTimestamp(),
        lastLoginAt: serverTimestamp(),
        totalLoginCount: 1,
        updatedAt: serverTimestamp(),
      });
      batch.set(logRef, {
        actorUid: user.uid,
        mpin: cleanMpin,
        outcome: 'Success',
        reason: 'First-time MPIN activation & login',
        deviceId: deviceId.slice(0, 128),
        deviceType,
        attemptedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      const quota = formatFirestoreQuotaMessage(err);
      if (quota) return { ok: false, error: quota };
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to activate MPIN in Firestore.',
      };
    }

    const savedAccount = await loadUserAccountFromFirestore(user, resolvedKey);
    return {
      ok: true,
      serverSnapshot: savedAccount ? savedAccount.snapshot : null,
      resolvedAccount,
    };
  }

  // Path B: Sparse mpinCodes/{cleanMpin} exists (legacy or already claimed/blocked/expired)
  const codeData = codeSnap.data();
  const status = codeData.status as AdminMpinStatus;
  if (status === 'Blocked') {
    await recordFailedLoginLog(user, cleanMpin, 'MPIN is Blocked by Admin', deviceId, deviceType);
    return {
      ok: false,
      authoritativeDeny: true,
      error: 'This MPIN has been Blocked by the Admin.',
    };
  }
  if (
    status === 'Expired' ||
    (typeof codeData.expiresAt === 'string' &&
      codeData.expiresAt.length > 0 &&
      new Date(codeData.expiresAt).getTime() <= Date.now())
  ) {
    await recordFailedLoginLog(user, cleanMpin, 'MPIN has Expired', deviceId, deviceType);
    return {
      ok: false,
      authoritativeDeny: true,
      error: 'This MPIN has Expired. Please request a fresh MPIN.',
    };
  }

  if (status === 'Active' && (!codeData.ownerUid || codeData.ownerUid === '')) {
    if (!cleanName || !/^\d{10}$/.test(cleanMobile) || !incomingIdentityHash) {
      return {
        ok: false,
        error:
          'New user MPIN requires your Full Name and 10-digit Mobile Number first. Click "Different User?" to enter them.',
      };
    }
    try {
      const batch = writeBatch(db);
      batch.update(codeRef, {
        status: 'Used',
        ownerUid: user.uid,
        identityHash: incomingIdentityHash,
        deviceId: deviceId.slice(0, 128),
        firstLoginAt: nowIso,
        lastLoginAt: nowIso,
        totalLoginCount: Number(codeData.totalLoginCount || 0) + 1,
        updatedAt: serverTimestamp(),
      });
      batch.set(claimRef, {
        mpin: cleanMpin,
        serialNumber: Number(codeData.serialNumber || 1),
        ownerUid: user.uid,
        boundUserKey: safeKey,
        boundUserName: cleanName.slice(0, 100),
        boundUserMobile: cleanMobile,
        deviceId: deviceId.slice(0, 128),
        deviceType,
        firstLoginAt: serverTimestamp(),
        lastLoginAt: serverTimestamp(),
        totalLoginCount: 1,
        updatedAt: serverTimestamp(),
      });
      batch.set(logRef, {
        actorUid: user.uid,
        mpin: cleanMpin,
        outcome: 'Success',
        reason: 'First-time MPIN activation & login',
        deviceId: deviceId.slice(0, 128),
        deviceType,
        attemptedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      const quota = formatFirestoreQuotaMessage(err);
      if (quota) return { ok: false, error: quota };
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to activate MPIN in Firestore.',
      };
    }
  } else if (status === 'Used') {
    const existingOwnerUid = String(codeData.ownerUid || '');
    const existingIdentityHash = String(codeData.identityHash || '');
    const sameUid = existingOwnerUid === user.uid;

    if (
      Boolean(codeData.deviceLocked) &&
      typeof codeData.deviceId === 'string' &&
      codeData.deviceId.length > 0 &&
      codeData.deviceId !== deviceId
    ) {
      await recordFailedLoginLog(
        user,
        cleanMpin,
        `Device lock mismatch (expected ${codeData.deviceId}, got ${deviceId})`,
        deviceId,
        deviceType
      );
      return {
        ok: false,
        authoritativeDeny: true,
        error: 'This MPIN is locked to another registered device. Contact Admin to reset device lock.',
      };
    }

    if (!sameUid) {
      // Returning user on a new Anonymous UID / browser / APK install -> verify via identityHash
      if (!incomingIdentityHash || !existingIdentityHash) {
        return {
          ok: false,
          error:
            !cleanName || !/^\d{10}$/.test(cleanMobile)
              ? 'Returning on a new device? Tap "Different User?" and enter your registered Full Name & Mobile, or ensure backend server is reachable.'
              : 'This MPIN was activated from another session.',
        };
      }
      if (incomingIdentityHash !== existingIdentityHash) {
        await recordFailedLoginLog(
          user,
          cleanMpin,
          'MPIN belongs to another user (identity mismatch)',
          deviceId,
          deviceType
        );
        return {
          ok: false,
          authoritativeDeny: true,
          error: 'This MPIN is already used and linked to another user. Each user must use their own MPIN.',
        };
      }

      // Identity matches! Atomically re-link ownerUid in mpinCodes + mpinClaims
      try {
        const batch = writeBatch(db);
        batch.update(codeRef, {
          ownerUid: user.uid,
          deviceId: deviceId.slice(0, 128),
          lastLoginAt: nowIso,
          totalLoginCount: Number(codeData.totalLoginCount || 0) + 1,
          updatedAt: serverTimestamp(),
        });
        batch.update(claimRef, {
          ownerUid: user.uid,
          deviceId: deviceId.slice(0, 128),
          deviceType,
          lastLoginAt: serverTimestamp(),
          totalLoginCount: increment(1),
          updatedAt: serverTimestamp(),
        });
        batch.set(logRef, {
          actorUid: user.uid,
          mpin: cleanMpin,
          outcome: 'Success',
          reason: 'Returning user MPIN verified & re-linked session',
          deviceId: deviceId.slice(0, 128),
          deviceType,
          attemptedAt: serverTimestamp(),
        });
        await batch.commit();
      } catch (err) {
        const quota = formatFirestoreQuotaMessage(err);
        if (quota) return { ok: false, error: quota };
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Unable to re-link returning MPIN session.',
        };
      }

      const savedAccount = await loadUserAccountFromFirestore(user, resolvedKey);
      return {
        ok: true,
        serverSnapshot: savedAccount ? savedAccount.snapshot : null,
        resolvedAccount,
      };
    }

    let claimSnap;
    try {
      claimSnap = await getDoc(claimRef);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `mpinClaims/${cleanMpin}`);
    }
    let backfillIdentityHash = existingIdentityHash;
    if (claimSnap.exists()) {
      const claimData = claimSnap.data();
      const rawBoundName = String(claimData.boundUserName || '').trim().replace(/\s+/g, ' ');
      const existingName = rawBoundName.toLowerCase();
      const existingMobile = String(claimData.boundUserMobile || '').replace(/\D/g, '');
      const boundKey = String(claimData.boundUserKey || '').trim();

      if (
        (cleanName && existingName && existingName !== cleanName.toLowerCase()) ||
        (cleanMobile && existingMobile && existingMobile !== cleanMobile)
      ) {
        await recordFailedLoginLog(
          user,
          cleanMpin,
          `MPIN linked to ${rawBoundName || 'another user'}`,
          deviceId,
          deviceType
        );
        return {
          ok: false,
          authoritativeDeny: true,
          error: `This MPIN is already used and linked to ${rawBoundName || 'another user'}.`,
        };
      }

      if (!backfillIdentityHash && rawBoundName && existingMobile) {
        backfillIdentityHash = buildUserIdentityHash(rawBoundName, existingMobile);
      }
      if (boundKey) {
        resolvedKey = sanitizeFirestoreId(boundKey);
      }
      resolvedAccount = {
        userKey: resolvedKey,
        userName: rawBoundName || cleanName || 'RailOne User',
        userMobile: existingMobile || cleanMobile,
      };
    } else if (!cleanName || !/^\d{10}$/.test(cleanMobile)) {
      return {
        ok: false,
        error: 'Please enter your Full Name and 10-digit Mobile Number via "Different User?".',
      };
    }

    try {
      const batch = writeBatch(db);
      const codeUpdate: Record<string, unknown> = {
        deviceId: deviceId.slice(0, 128),
        lastLoginAt: nowIso,
        totalLoginCount: Number(codeData.totalLoginCount || 0) + 1,
        updatedAt: serverTimestamp(),
      };
      if (backfillIdentityHash && !existingIdentityHash) {
        codeUpdate.identityHash = backfillIdentityHash;
      }
      batch.update(codeRef, codeUpdate);
      if (claimSnap.exists()) {
        batch.update(claimRef, {
          deviceId: deviceId.slice(0, 128),
          deviceType,
          lastLoginAt: serverTimestamp(),
          totalLoginCount: Number(claimSnap.data().totalLoginCount || 1) + 1,
          updatedAt: serverTimestamp(),
        });
      }
      batch.set(logRef, {
        actorUid: user.uid,
        mpin: cleanMpin,
        outcome: 'Success',
        reason: 'Verified MPIN login',
        deviceId: deviceId.slice(0, 128),
        deviceType,
        attemptedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      const quota = formatFirestoreQuotaMessage(err);
      if (quota) return { ok: false, error: quota };
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to verify MPIN login in Firestore.',
      };
    }
  } else {
    return {
      ok: false,
      authoritativeDeny: true,
      error: `MPIN cannot be used (status: ${status}).`,
    };
  }

  const savedAccount = await loadUserAccountFromFirestore(user, resolvedKey);
  return {
    ok: true,
    serverSnapshot: savedAccount ? savedAccount.snapshot : null,
    resolvedAccount,
  };
}

export async function checkMpinStatusInFirestore(
  mpin: string
): Promise<{
  status: 'Active' | 'Used' | 'Blocked' | 'Expired' | 'Missing' | 'Skip';
  clearedAllAt: string | null;
}> {
  if (!/^[A-Za-z0-9]{6}$/.test(mpin)) {
    return { status: 'Skip', clearedAllAt: null };
  }
  try {
    await auth.authStateReady();
  } catch {
    // ignore auth init failures
  }
  if (!auth.currentUser) {
    return { status: 'Skip', clearedAllAt: null };
  }
  let clearedAllAt: string | null = null;
  try {
    const configSnap = await getDoc(doc(db, 'adminConfig', 'global'));
    if (configSnap.exists()) {
      const rawCleared = configSnap.data()?.clearedAllAt;
      if (typeof rawCleared === 'string' && rawCleared.trim()) {
        clearedAllAt = rawCleared.trim();
      }
    }
  } catch {
    // non-fatal
  }

  try {
    const snap = await getDoc(doc(db, 'mpinCodes', mpin));
    if (snap.exists()) {
      const data = snap.data();
      const status = data.status as AdminMpinStatus;
      if (
        status !== 'Blocked' &&
        typeof data.expiresAt === 'string' &&
        data.expiresAt.length > 0 &&
        new Date(data.expiresAt).getTime() <= Date.now()
      ) {
        return { status: 'Expired', clearedAllAt };
      }
      return { status, clearedAllAt };
    }

    // Fallback to O(1) SHA-256 bucket check (for unclaimed sharded 1L pool MPINs)
    const bucketSnap = await getDoc(doc(db, 'mpinBuckets', getMpinBucketId(mpin)));
    if (bucketSnap.exists()) {
      const tokens = bucketSnap.data()?.tokens as Record<string, unknown> | undefined;
      const meta = decodeBucketTokenValue(tokens?.[getMpinHashKey(mpin)]);
      if (meta) {
        if (meta.expiresAt && new Date(meta.expiresAt).getTime() <= Date.now()) {
          return { status: 'Expired', clearedAllAt };
        }
        return { status: 'Active', clearedAllAt };
      }
    }
    return { status: 'Missing', clearedAllAt };
  } catch {
    return { status: 'Skip', clearedAllAt };
  }
}

// ============================================================================
// Admin Panel Firestore Operations
// ============================================================================

export async function checkIsFirestoreAdmin(user: User | null): Promise<boolean> {
  if (!isVerifiedGoogleAuthUser(user) || !user) return false;
  if ((user.email || '').toLowerCase() === ADMIN_BOOTSTRAP_EMAIL) return true;
  if (auth.currentUser?.uid !== user.uid) return false;
  try {
    await user.getIdToken();
    const adminDoc = await getDoc(doc(db, 'admins', user.uid));
    return adminDoc.exists();
  } catch {
    return false;
  }
}

async function requireVerifiedAdminUser(): Promise<User> {
  try {
    await auth.authStateReady();
  } catch {
    // ignore
  }
  const currentUser = auth.currentUser;
  if (!isVerifiedGoogleAuthUser(currentUser) || !currentUser) {
    throw new Error(
      `Firebase Admin sign-in required. Please sign in with the authorized Google account (${ADMIN_BOOTSTRAP_EMAIL}).`
    );
  }
  try {
    await currentUser.getIdToken();
  } catch {
    throw new Error('Firebase Admin session expired. Please sign in again.');
  }
  if (auth.currentUser?.uid !== currentUser.uid) {
    throw new Error('Firebase Admin session changed. Please reconnect Firebase Admin.');
  }
  const allowed = await checkIsFirestoreAdmin(currentUser);
  if (!allowed) {
    throw new Error(
      `Signed-in account (${currentUser.email || 'user'}) does not have Firebase Admin permission.`
    );
  }
  return currentUser;
}

export function getFirebaseConsoleDatabaseUrl(): string {
  return `https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firebaseConfig.firestoreDatabaseId}/data`;
}

export type FirestoreAdminUserSummary = AdminUserHistorySummary & {
  uid: string;
  email: string;
  displayName: string;
};

export async function adminFetchUsersFromFirestore(): Promise<FirestoreAdminUserSummary[]> {
  await requireVerifiedAdminUser();
  let usersSnap;
  try {
    usersSnap = await getDocs(collection(db, 'users'));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'users');
  }

  const summaries: FirestoreAdminUserSummary[] = [];
  for (const userDoc of usersSnap.docs) {
    const u = userDoc.data();
    const uid = String(u.uid || userDoc.id);
    const email = String(u.email || '');
    const displayName = String(u.displayName || 'RailOne User');
    const accountsPath = `users/${uid}/accounts`;
    let accSnap;
    try {
      accSnap = await getDocs(collection(db, 'users', uid, 'accounts'));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, accountsPath);
    }

    if (accSnap.docs.length === 0) {
      summaries.push(
        mapFirestoreAccountToAdminUserSummary({
          uid,
          email,
          displayName,
          accountKey: String(u.activeAccountKey || uid),
          mpin: '',
          updatedAt: timestampToIso(u.updatedAt),
        })
      );
      continue;
    }

    for (const accDoc of accSnap.docs) {
      const a = accDoc.data();
      summaries.push(
        mapFirestoreAccountToAdminUserSummary({
          uid,
          email,
          displayName,
          accountKey: String(a.accountKey || accDoc.id),
          mpin: typeof a.mpin === 'string' ? a.mpin : '',
          profile: (a.profile ?? {}) as Record<string, unknown>,
          bookings: Array.isArray(a.bookings) ? a.bookings : [],
          savedPassengers: Array.isArray(a.savedPassengers) ? a.savedPassengers : [],
          walletTransactions: Array.isArray(a.walletTransactions) ? a.walletTransactions : [],
          complaints: Array.isArray(a.complaints) ? a.complaints : [],
          feedbacks: Array.isArray(a.feedbacks) ? a.feedbacks : [],
          updatedAt: timestampToIso(a.updatedAt) || timestampToIso(u.updatedAt),
        })
      );
    }
  }

  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export interface AdminDashboardPayload {
  stats: AdminStats;
  items: AdminMpinRecord[];
  logs: AdminAuditLog[];
  shardCount?: number;
}

export async function adminFetchDashboardFromFirestore(): Promise<AdminDashboardPayload> {
  await requireVerifiedAdminUser();
  let configData: Record<string, unknown> = {
    enforceDeviceLock: false,
    lastBatchId: null,
    lastGeneratedAt: null,
    lastSerialNumber: 0,
  };

  try {
    const configSnap = await getDoc(doc(db, 'adminConfig', 'global'));
    if (configSnap.exists()) {
      configData = configSnap.data();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'adminConfig/global');
  }

  // 1. Fetch sharded MPIN pool (at most ~100 docs for 1,00,000 MPINs)
  let shardsSnap;
  try {
    shardsSnap = await getDocs(collection(db, 'mpinShards'));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'mpinShards');
  }

  // 2. Fetch sparse active/used/blocked/expired overrides from mpinCodes
  // If shards exist, ONLY read non-Active sparse records (Used/Blocked/Expired) to stay way below Spark 50k read limit
  let codesSnap;
  try {
    codesSnap = shardsSnap.empty
      ? await getDocs(query(collection(db, 'mpinCodes'), orderBy('serialNumber', 'asc'), limit(10000)))
      : await getDocs(
          query(collection(db, 'mpinCodes'), where('status', 'in', ['Used', 'Blocked', 'Expired']))
        );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'mpinCodes');
  }

  let claimsSnap;
  try {
    claimsSnap = await getDocs(collection(db, 'mpinClaims'));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'mpinClaims');
  }

  let logsSnap;
  try {
    logsSnap = await getDocs(
      query(collection(db, 'loginLogs'), orderBy('attemptedAt', 'desc'), limit(200))
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'loginLogs');
  }

  const claimMap = new Map<string, Record<string, unknown>>();
  for (const cDoc of claimsSnap.docs) {
    claimMap.set(cDoc.id, cDoc.data());
  }

  const codeOverrideMap = new Map<string, Record<string, unknown>>();
  for (const mDoc of codesSnap.docs) {
    codeOverrideMap.set(mDoc.id, mDoc.data());
  }

  const nowMs = Date.now();
  const mergedByMpin = new Map<string, AdminMpinRecord>();

  // Decode all sharded pool entries first
  const sortedShardDocs = [...shardsSnap.docs].sort((a, b) => a.id.localeCompare(b.id));
  for (const sDoc of sortedShardDocs) {
    const rawEntries = Array.isArray(sDoc.data()?.entries) ? sDoc.data().entries : [];
    for (const rawEntry of rawEntries) {
      const decoded = decodeShardEntry(rawEntry);
      if (!decoded) continue;
      mergedByMpin.set(decoded.mpin, {
        id: decoded.serialNumber,
        mpin: decoded.mpin,
        batchId: decoded.batchId,
        generatedAt: decoded.generatedAt,
        expiresAt: decoded.expiresAt || null,
        firstLoginAt: null,
        lastLoginAt: null,
        totalLoginCount: 0,
        deviceId: null,
        deviceType: null,
        loginIp: 'Firebase Firestore',
        status: 'Active',
        failedAttempts: 0,
        deviceLocked: decoded.deviceLocked,
        boundUserName: null,
        boundUserMobile: null,
        boundUserKey: null,
      });
    }
  }

  // Apply sparse overrides & legacy individual mpinCodes docs
  for (const [mpinKey, d] of codeOverrideMap.entries()) {
    const base = mergedByMpin.get(mpinKey);
    const claim = claimMap.get(mpinKey);
    const expiresAtStr =
      typeof d.expiresAt === 'string' && d.expiresAt ? d.expiresAt : base?.expiresAt ?? null;
    mergedByMpin.set(mpinKey, {
      id: Number(d.serialNumber || base?.id || 1),
      mpin: String(d.mpin || mpinKey),
      batchId: String(d.batchId || base?.batchId || ''),
      generatedAt: timestampToIso(d.generatedAt, base?.generatedAt || ''),
      expiresAt: expiresAtStr,
      firstLoginAt: claim
        ? timestampToIso(claim.firstLoginAt)
        : typeof d.firstLoginAt === 'string' && d.firstLoginAt
          ? d.firstLoginAt
          : null,
      lastLoginAt: claim
        ? timestampToIso(claim.lastLoginAt)
        : typeof d.lastLoginAt === 'string' && d.lastLoginAt
          ? d.lastLoginAt
          : null,
      totalLoginCount: Number(d.totalLoginCount || 0),
      deviceId: claim
        ? (claim.deviceId as string) || null
        : typeof d.deviceId === 'string' && d.deviceId
          ? d.deviceId
          : null,
      deviceType: claim ? ((claim.deviceType as 'Android' | 'iOS') || null) : null,
      loginIp: 'Firebase Firestore',
      status: (d.status as AdminMpinStatus) || 'Active',
      failedAttempts: Number(d.failedAttempts || 0),
      deviceLocked: Boolean(d.deviceLocked),
      boundUserName: claim ? String(claim.boundUserName || '') || null : null,
      boundUserMobile: claim ? String(claim.boundUserMobile || '') || null : null,
      boundUserKey: claim ? String(claim.boundUserKey || '') || null : null,
    });
  }

  let activeCount = 0;
  let usedCount = 0;
  let blockedCount = 0;
  let expiredCount = 0;
  let totalSuccessfulLogins = 0;
  let totalFailedAttemptsOnMpins = 0;

  const items: AdminMpinRecord[] = Array.from(mergedByMpin.values())
    .map((rec) => {
      let status = rec.status;
      if (
        (status === 'Active' || status === 'Used') &&
        rec.expiresAt &&
        new Date(rec.expiresAt).getTime() <= nowMs
      ) {
        status = 'Expired';
      }

      if (status === 'Active') activeCount++;
      else if (status === 'Used') usedCount++;
      else if (status === 'Blocked') blockedCount++;
      else if (status === 'Expired') expiredCount++;

      totalSuccessfulLogins += rec.totalLoginCount;
      totalFailedAttemptsOnMpins += rec.failedAttempts;

      return status === rec.status ? rec : { ...rec, status };
    })
    .sort((a, b) => a.id - b.id);

  const logs: AdminAuditLog[] = logsSnap.docs.map((lDoc, idx) => {
    const l = lDoc.data();
    return {
      id: idx + 1,
      mpin: String(l.mpin || ''),
      outcome: (l.outcome as 'Success' | 'Failed') || 'Failed',
      reason: String(l.reason || ''),
      deviceId: typeof l.deviceId === 'string' && l.deviceId ? l.deviceId : null,
      deviceType: (l.deviceType as 'Android' | 'iOS') || null,
      loginIp: 'Firebase Firestore',
      attemptedAt: timestampToIso(l.attemptedAt),
    };
  });

  const totalAuditFailures = logs.filter((l) => l.outcome === 'Failed').length;

  return {
    stats: {
      totalGenerated: items.length,
      activeCount,
      usedCount,
      blockedCount,
      expiredCount,
      totalSuccessfulLogins,
      totalFailedAttemptsOnMpins,
      totalAuditFailures,
      enforceDeviceLock:
        configData.enforceDeviceLock !== undefined ? Boolean(configData.enforceDeviceLock) : false,
      lastBatchId:
        typeof configData.lastBatchId === 'string' && configData.lastBatchId
          ? configData.lastBatchId
          : null,
      lastGeneratedAt:
        typeof configData.lastGeneratedAt === 'string' && configData.lastGeneratedAt
          ? configData.lastGeneratedAt
          : null,
    },
    items,
    logs,
    shardCount: shardsSnap.size,
  };
}

export async function adminGenerateMpinsInFirestore(
  count: number,
  expiryDays: number | null,
  onProgress?: (committed: number, total: number) => void
): Promise<{
  batchId: string;
  generatedCount: number;
  durationMs: number;
  sampleMpins: string[];
}> {
  await requireVerifiedAdminUser();
  const startedAt = performance.now();
  const safeCount = Math.max(1, Math.min(100_000, Math.floor(count)));

  let configSnap;
  try {
    configSnap = await getDoc(doc(db, 'adminConfig', 'global'));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'adminConfig/global');
  }

  let shardsSnap;
  try {
    shardsSnap = await getDocs(collection(db, 'mpinShards'));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'mpinShards');
  }

  const usedSet = new Set<string>();
  let maxSerial = Number(configSnap.exists() ? configSnap.data().lastSerialNumber || 0 : 0);
  let nextShardIdx = shardsSnap.size;
  for (const sDoc of shardsSnap.docs) {
    const matchIdx = /^shard_(\d+)$/.exec(sDoc.id);
    if (matchIdx) {
      const idx = Number.parseInt(matchIdx[1], 10);
      if (Number.isInteger(idx) && idx >= nextShardIdx) {
        nextShardIdx = idx + 1;
      }
    }
    const entries = Array.isArray(sDoc.data()?.entries) ? sDoc.data().entries : [];
    for (const raw of entries) {
      const decoded = decodeShardEntry(raw);
      if (!decoded) continue;
      usedSet.add(decoded.mpin);
      if (decoded.serialNumber > maxSerial) maxSerial = decoded.serialNumber;
    }
  }

  const batchId = `BATCH-${Date.now().toString(36).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const expiresAtIso =
    expiryDays && expiryDays > 0
      ? new Date(Date.now() + expiryDays * 86_400_000).toISOString()
      : '';
  const enforceLock = configSnap.exists() ? Boolean(configSnap.data().enforceDeviceLock) : false;

  const newCodes = generateUniqueAlphanumericMpins(safeCount, usedSet);
  const compactEntries: CompactMpinPoolEntry[] = newCodes.map((code, idx) => ({
    mpin: code,
    serialNumber: maxSerial + idx + 1,
    batchId,
    generatedAt: nowIso,
    expiresAt: expiresAtIso,
    deviceLocked: enforceLock,
  }));
  maxSerial += compactEntries.length;

  const newShards = buildMpinShards(compactEntries, nextShardIdx, MPIN_SHARD_SIZE);
  const bucketPatches = buildMpinBucketPatches(compactEntries);
  const bucketIds = Object.keys(bucketPatches);

  const totalUnits = newShards.length + bucketIds.length + 1;
  let completedUnits = 0;

  try {
    // 1. Write compact shards (max 40 shards per batch -> <= 2.5MB/commit)
    const SHARD_BATCH_SIZE = 40;
    for (let i = 0; i < newShards.length; i += SHARD_BATCH_SIZE) {
      const slice = newShards.slice(i, i + SHARD_BATCH_SIZE);
      const batch = writeBatch(db);
      for (const shard of slice) {
        batch.set(doc(db, 'mpinShards', shard.shardId), {
          shardId: shard.shardId,
          batchId: shard.batchId,
          entries: shard.entries,
          entryCount: shard.entryCount,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      completedUnits += slice.length;
      const doneEstimate = Math.min(
        safeCount,
        Math.round((completedUnits / totalUnits) * safeCount)
      );
      onProgress?.(doneEstimate, safeCount);
    }

    // 2. Merge SHA-256 hash tokens into deterministic 256 mpinBuckets (00..ff)
    const BUCKET_BATCH_SIZE = 64;
    for (let i = 0; i < bucketIds.length; i += BUCKET_BATCH_SIZE) {
      const sliceIds = bucketIds.slice(i, i + BUCKET_BATCH_SIZE);
      const batch = writeBatch(db);
      for (const bId of sliceIds) {
        batch.set(
          doc(db, 'mpinBuckets', bId),
          {
            bucketId: bId,
            tokens: bucketPatches[bId],
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
      if (i + BUCKET_BATCH_SIZE >= bucketIds.length) {
        batch.set(doc(db, 'adminConfig', 'global'), {
          enforceDeviceLock: enforceLock,
          lastBatchId: batchId,
          lastSerialNumber: maxSerial,
          lastGeneratedAt: nowIso,
          shardCount: nextShardIdx + newShards.length,
          totalPoolCount: usedSet.size,
          clearedAllAt: typeof configSnap.data()?.clearedAllAt === 'string' ? configSnap.data()?.clearedAllAt : '',
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      completedUnits += sliceIds.length;
      const doneEstimate = Math.min(
        safeCount,
        Math.round((completedUnits / totalUnits) * safeCount)
      );
      onProgress?.(doneEstimate, safeCount);
    }
    onProgress?.(safeCount, safeCount);
  } catch (err) {
    const quota = formatFirestoreQuotaMessage(err);
    if (quota) {
      throw new Error(quota);
    }
    handleFirestoreError(err, OperationType.WRITE, 'mpinShards');
  }

  return {
    batchId,
    generatedCount: compactEntries.length,
    durationMs: Math.round(performance.now() - startedAt),
    sampleMpins: newCodes.slice(0, 10),
  };
}

export async function adminUpdateMpinActionInFirestore(
  mpin: string,
  action:
    | 'activate'
    | 'block'
    | 'unblock'
    | 'expire'
    | 'reset-device'
    | 'reset-failures'
    | 'toggle-device-lock',
  fallbackRecord?: Partial<AdminMpinRecord> | null
): Promise<{ synced: boolean }> {
  await requireVerifiedAdminUser();
  const path = `mpinCodes/${mpin}`;
  const ref = doc(db, 'mpinCodes', mpin);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      // Lazy-create sparse override doc from shard metadata when Admin blocks/expires/toggles an unclaimed MPIN
      if (action === 'reset-device' || action === 'reset-failures') {
        return { synced: true };
      }
      const nextStatus: AdminMpinStatus =
        action === 'block'
          ? 'Blocked'
          : action === 'expire'
            ? 'Expired'
            : fallbackRecord?.status === 'Used'
              ? 'Used'
              : 'Active';
      const nextLocked =
        action === 'toggle-device-lock'
          ? !Boolean(fallbackRecord?.deviceLocked)
          : Boolean(fallbackRecord?.deviceLocked);

      await setDoc(ref, {
        mpin,
        serialNumber: Math.max(1, Number(fallbackRecord?.id || 1)),
        batchId: (fallbackRecord?.batchId || 'SHARD-BATCH').slice(0, 64),
        status: nextStatus,
        ownerUid: '',
        deviceId: '',
        deviceLocked: nextLocked,
        totalLoginCount: 0,
        failedAttempts: 0,
        generatedAt: serverTimestamp(),
        expiresAt: (fallbackRecord?.expiresAt || '').slice(0, 40),
        firstLoginAt: '',
        lastLoginAt: '',
        updatedAt: serverTimestamp(),
      });
      return { synced: true };
    }

    const data = snap.data();
    const hasOwner = typeof data.ownerUid === 'string' && data.ownerUid.length > 0;
    if (action === 'block') {
      await updateDoc(ref, { status: 'Blocked', updatedAt: serverTimestamp() });
    } else if (action === 'unblock' || action === 'activate') {
      await updateDoc(ref, {
        status: hasOwner ? 'Used' : 'Active',
        updatedAt: serverTimestamp(),
      });
    } else if (action === 'expire') {
      await updateDoc(ref, { status: 'Expired', updatedAt: serverTimestamp() });
    } else if (action === 'reset-device') {
      await updateDoc(ref, { deviceId: '', updatedAt: serverTimestamp() });
    } else if (action === 'reset-failures') {
      await updateDoc(ref, { failedAttempts: 0, updatedAt: serverTimestamp() });
    } else if (action === 'toggle-device-lock') {
      await updateDoc(ref, {
        deviceLocked: !Boolean(data.deviceLocked),
        updatedAt: serverTimestamp(),
      });
    }
    return { synced: true };
  } catch (err) {
    const quota = formatFirestoreQuotaMessage(err);
    if (quota) throw new Error(quota);
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function adminSyncServerMpinsToFirestore(params: {
  records: Array<{
    serialNumber?: number;
    id?: number;
    mpin: string;
    batchId: string;
    generatedAt?: string;
    expiresAt?: string | null;
    status: AdminMpinStatus;
    deviceLocked: boolean;
    totalLoginCount: number;
    failedAttempts: number;
    boundUserKey?: string | null;
  }>;
  existingCloudItems?: AdminMpinRecord[];
  enforceDeviceLock: boolean;
  lastBatchId?: string | null;
  lastSerialNumber?: number;
  lastGeneratedAt?: string | null;
  onProgress?: (committed: number, total: number) => void;
}): Promise<{ createdCount: number; updatedCount: number; skippedCount: number }> {
  await requireVerifiedAdminUser();
  const {
    records,
    existingCloudItems,
    enforceDeviceLock,
    lastBatchId = '',
    lastSerialNumber,
    lastGeneratedAt = '',
    onProgress,
  } = params;

  const existingByMpin = new Map<string, { status: AdminMpinStatus; deviceLocked: boolean; expiresAt: string; serialNumber: number }>();
  let nextShardIdx = 0;

  if (existingCloudItems) {
    for (const item of existingCloudItems) {
      existingByMpin.set(item.mpin, {
        status: item.status,
        deviceLocked: item.deviceLocked,
        expiresAt: item.expiresAt || '',
        serialNumber: item.id,
      });
    }
    try {
      const shardsSnap = await getDocs(collection(db, 'mpinShards'));
      for (const sDoc of shardsSnap.docs) {
        const matchIdx = /^shard_(\d+)$/.exec(sDoc.id);
        if (matchIdx) {
          const idx = Number.parseInt(matchIdx[1], 10);
          if (Number.isInteger(idx) && idx >= nextShardIdx) nextShardIdx = idx + 1;
        }
      }
    } catch {
      nextShardIdx = Math.ceil(existingCloudItems.length / MPIN_SHARD_SIZE);
    }
  } else {
    try {
      const shardsSnap = await getDocs(collection(db, 'mpinShards'));
      for (const sDoc of shardsSnap.docs) {
        const matchIdx = /^shard_(\d+)$/.exec(sDoc.id);
        if (matchIdx) {
          const idx = Number.parseInt(matchIdx[1], 10);
          if (Number.isInteger(idx) && idx >= nextShardIdx) nextShardIdx = idx + 1;
        }
        const entries = Array.isArray(sDoc.data()?.entries) ? sDoc.data().entries : [];
        for (const raw of entries) {
          const d = decodeShardEntry(raw);
          if (!d) continue;
          existingByMpin.set(d.mpin, {
            status: 'Active',
            deviceLocked: d.deviceLocked,
            expiresAt: d.expiresAt,
            serialNumber: d.serialNumber,
          });
        }
      }
    } catch (err) {
      const quota = formatFirestoreQuotaMessage(err);
      if (quota) throw new Error(quota);
      handleFirestoreError(err, OperationType.LIST, 'mpinShards');
    }
  }

  let maxSerial = Number(lastSerialNumber || 0);
  const newPoolEntries: CompactMpinPoolEntry[] = [];
  const sparseStatusOverrides: Array<{
    mpin: string;
    serialNumber: number;
    batchId: string;
    status: AdminMpinStatus;
    deviceLocked: boolean;
    expiresAt: string;
  }> = [];

  let skippedCount = 0;

  for (const rec of records) {
    if (!/^[A-Za-z0-9]{6}$/.test(rec.mpin)) {
      skippedCount += 1;
      continue;
    }
    const serial = Math.max(1, Math.floor(Number(rec.serialNumber ?? rec.id ?? 1)));
    if (serial > maxSerial) maxSerial = serial;

    const existing = existingByMpin.get(rec.mpin);
    const expiresAtStr = (rec.expiresAt || '').slice(0, 40);

    if (!existing) {
      if (rec.boundUserKey || rec.status === 'Used' || rec.totalLoginCount > 0) {
        skippedCount += 1;
        continue;
      }
      newPoolEntries.push({
        mpin: rec.mpin,
        serialNumber: serial,
        batchId: (rec.batchId || 'SYNC-BATCH').slice(0, 64),
        generatedAt: (rec.generatedAt || new Date().toISOString()).slice(0, 40),
        expiresAt: expiresAtStr,
        deviceLocked: Boolean(rec.deviceLocked),
      });
      if (rec.status === 'Blocked' || rec.status === 'Expired') {
        sparseStatusOverrides.push({
          mpin: rec.mpin,
          serialNumber: serial,
          batchId: (rec.batchId || 'SYNC-BATCH').slice(0, 64),
          status: rec.status,
          deviceLocked: Boolean(rec.deviceLocked),
          expiresAt: expiresAtStr,
        });
      }
    } else if (
      rec.status !== existing.status &&
      (rec.status === 'Blocked' || rec.status === 'Expired' || (existing.status !== 'Used' && rec.status === 'Active'))
    ) {
      sparseStatusOverrides.push({
        mpin: rec.mpin,
        serialNumber: serial,
        batchId: (rec.batchId || 'SYNC-BATCH').slice(0, 64),
        status: rec.status,
        deviceLocked: Boolean(rec.deviceLocked),
        expiresAt: expiresAtStr,
      });
    }
  }

  const newShards = buildMpinShards(newPoolEntries, nextShardIdx, MPIN_SHARD_SIZE);
  const bucketPatches = buildMpinBucketPatches(newPoolEntries);
  const bucketIds = Object.keys(bucketPatches);

  const configPayload = {
    enforceDeviceLock: Boolean(enforceDeviceLock),
    lastBatchId: (lastBatchId || '').slice(0, 64),
    lastSerialNumber: Math.max(0, Math.floor(maxSerial)),
    lastGeneratedAt: (lastGeneratedAt || new Date().toISOString()).slice(0, 40),
    shardCount: nextShardIdx + newShards.length,
    totalPoolCount: existingByMpin.size + newPoolEntries.length,
    updatedAt: serverTimestamp(),
  };

  try {
    const totalSteps = Math.max(1, newShards.length + bucketIds.length + sparseStatusOverrides.length);
    let doneSteps = 0;

    // 1. Write new shards (~100 writes max for 1L)
    const SHARD_BATCH_SIZE = 40;
    for (let i = 0; i < newShards.length; i += SHARD_BATCH_SIZE) {
      const slice = newShards.slice(i, i + SHARD_BATCH_SIZE);
      const batch = writeBatch(db);
      for (const s of slice) {
        batch.set(doc(db, 'mpinShards', s.shardId), {
          shardId: s.shardId,
          batchId: s.batchId,
          entries: s.entries,
          entryCount: s.entryCount,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      doneSteps += slice.length;
      onProgress?.(
        Math.round((doneSteps / totalSteps) * Math.max(1, newPoolEntries.length)),
        Math.max(1, newPoolEntries.length)
      );
    }

    // 2. Merge new hashes into 256 mpinBuckets
    const BUCKET_BATCH_SIZE = 64;
    for (let i = 0; i < bucketIds.length; i += BUCKET_BATCH_SIZE) {
      const sliceIds = bucketIds.slice(i, i + BUCKET_BATCH_SIZE);
      const batch = writeBatch(db);
      for (const bId of sliceIds) {
        batch.set(
          doc(db, 'mpinBuckets', bId),
          {
            bucketId: bId,
            tokens: bucketPatches[bId],
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
      await batch.commit();
      doneSteps += sliceIds.length;
      onProgress?.(
        Math.round((doneSteps / totalSteps) * Math.max(1, newPoolEntries.length)),
        Math.max(1, newPoolEntries.length)
      );
    }

    // 3. Apply any sparse explicit admin overrides
    for (const ov of sparseStatusOverrides) {
      await adminUpdateMpinActionInFirestore(
        ov.mpin,
        ov.status === 'Blocked' ? 'block' : ov.status === 'Expired' ? 'expire' : 'activate',
        {
          id: ov.serialNumber,
          batchId: ov.batchId,
          expiresAt: ov.expiresAt,
          deviceLocked: ov.deviceLocked,
        }
      );
    }

    await setDoc(doc(db, 'adminConfig', 'global'), configPayload, { merge: true });
    if (newPoolEntries.length > 0) {
      onProgress?.(newPoolEntries.length, newPoolEntries.length);
    }
  } catch (err) {
    const quota = formatFirestoreQuotaMessage(err);
    if (quota) throw new Error(quota);
    handleFirestoreError(err, OperationType.WRITE, 'mpinShards');
  }

  return {
    createdCount: newPoolEntries.length,
    updatedCount: sparseStatusOverrides.length,
    skippedCount,
  };
}

export async function adminClearMpinsInFirestore(
  scope: 'all' | 'used-blocked-expired'
): Promise<{ deletedCount: number }> {
  await requireVerifiedAdminUser();
  try {
    let deletedCount = 0;
    const nowIso = new Date().toISOString();

    if (scope === 'all') {
      const [shardsSnap, bucketsSnap, codesSnap, claimsSnap] = await Promise.all([
        getDocs(collection(db, 'mpinShards')),
        getDocs(collection(db, 'mpinBuckets')),
        getDocs(collection(db, 'mpinCodes')),
        getDocs(collection(db, 'mpinClaims')),
      ]);

      const refsToDelete = [
        ...shardsSnap.docs.map((d) => d.ref),
        ...bucketsSnap.docs.map((d) => d.ref),
        ...codesSnap.docs.map((d) => d.ref),
        ...claimsSnap.docs.map((d) => d.ref),
      ];

      for (const sDoc of shardsSnap.docs) {
        deletedCount += Number(sDoc.data()?.entryCount || 0);
      }
      if (deletedCount === 0) {
        deletedCount = codesSnap.size;
      }

      const CHUNK = 300;
      for (let i = 0; i < refsToDelete.length; i += CHUNK) {
        const slice = refsToDelete.slice(i, i + CHUNK);
        const batch = writeBatch(db);
        for (const r of slice) {
          batch.delete(r);
        }
        await batch.commit();
      }

      await setDoc(doc(db, 'adminConfig', 'global'), {
        enforceDeviceLock: false,
        lastBatchId: '',
        lastSerialNumber: 0,
        lastGeneratedAt: '',
        shardCount: 0,
        totalPoolCount: 0,
        clearedAllAt: nowIso,
        updatedAt: serverTimestamp(),
      });

      return { deletedCount };
    }

    // Scope: 'used-blocked-expired' -> delete matching mpinCodes + mpinClaims and prune from mpinShards
    const [codesSnap, shardsSnap] = await Promise.all([
      getDocs(query(collection(db, 'mpinCodes'), where('status', 'in', ['Used', 'Blocked', 'Expired']))),
      getDocs(collection(db, 'mpinShards')),
    ]);

    const deadPins = new Set<string>(codesSnap.docs.map((d) => d.id));
    deletedCount = deadPins.size;

    const CHUNK = 200;
    for (let i = 0; i < codesSnap.docs.length; i += CHUNK) {
      const slice = codesSnap.docs.slice(i, i + CHUNK);
      const batch = writeBatch(db);
      for (const mDoc of slice) {
        batch.delete(mDoc.ref);
        batch.delete(doc(db, 'mpinClaims', mDoc.id));
      }
      await batch.commit();
    }

    if (deadPins.size > 0 && !shardsSnap.empty) {
      const shardUpdates: Array<{ ref: typeof shardsSnap.docs[number]['ref']; batchId: string; entries: string[] }> = [];
      for (const sDoc of shardsSnap.docs) {
        const rawEntries = Array.isArray(sDoc.data()?.entries) ? sDoc.data().entries : [];
        const kept: string[] = [];
        let changed = false;
        for (const raw of rawEntries) {
          const decoded = decodeShardEntry(raw);
          if (decoded && deadPins.has(decoded.mpin)) {
            changed = true;
          } else if (typeof raw === 'string') {
            kept.push(raw);
          }
        }
        if (changed) {
          shardUpdates.push({
            ref: sDoc.ref,
            batchId: String(sDoc.data()?.batchId || 'BATCH'),
            entries: kept,
          });
        }
      }
      for (let i = 0; i < shardUpdates.length; i += 40) {
        const slice = shardUpdates.slice(i, i + 40);
        const batch = writeBatch(db);
        for (const item of slice) {
          batch.update(item.ref, {
            batchId: item.batchId,
            entries: item.entries,
            entryCount: item.entries.length,
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      }
    }

    return { deletedCount };
  } catch (err) {
    const quota = formatFirestoreQuotaMessage(err);
    if (quota) throw new Error(quota);
    handleFirestoreError(err, OperationType.DELETE, 'mpinShards');
  }
}

export async function adminToggleDeviceLockInFirestore(
  enforceDeviceLock: boolean
): Promise<void> {
  await requireVerifiedAdminUser();
  const path = 'adminConfig/global';
  const ref = doc(db, 'adminConfig', 'global');
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        enforceDeviceLock,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        enforceDeviceLock,
        lastBatchId: '',
        lastSerialNumber: 0,
        lastGeneratedAt: '',
        shardCount: 0,
        totalPoolCount: 0,
        clearedAllAt: '',
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    const quota = formatFirestoreQuotaMessage(err);
    if (quota) throw new Error(quota);
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function adminAdjustUserWalletInFirestore(params: {
  ownerUid: string;
  accountKey: string;
  mode: 'set' | 'add';
  amount: number;
  note?: string;
  nowIso?: string;
  txId?: string;
  targetBalance?: number;
}): Promise<{ previousBalance: number; newBalance: number; adminWalletUpdatedAt: string; txId: string }> {
  await requireVerifiedAdminUser();
  const safeUid = sanitizeFirestoreId(params.ownerUid);
  const safeAccountKey = sanitizeFirestoreId(params.accountKey);
  const path = `users/${safeUid}/accounts/${safeAccountKey}`;
  const ref = doc(db, 'users', safeUid, 'accounts', safeAccountKey);

  const amount = Number(params.amount);
  if (!Number.isFinite(amount)) {
    throw new Error('Valid numeric wallet amount is required.');
  }
  if (params.mode === 'set' && (amount < 0 || amount > 1_000_000)) {
    throw new Error('Wallet balance must be between ₹0 and ₹10,00,000.');
  }
  if (params.mode === 'add' && (amount <= 0 || amount > 1_000_000)) {
    throw new Error('Amount to add must be greater than ₹0 and at most ₹10,00,000.');
  }

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      throw new Error('User account document not found in Firebase Firestore.');
    }
    const data = snap.data();
    const existingProfile =
      data.profile && typeof data.profile === 'object'
        ? (data.profile as Record<string, unknown>)
        : {};
    const existingTx = Array.isArray(data.walletTransactions) ? data.walletTransactions : [];

    const prevRaw = Number(existingProfile.rWalletBalance ?? 5001);
    const previousBalance = Number.isFinite(prevRaw)
      ? Number(Math.max(0, prevRaw).toFixed(2))
      : 5001;
    const hasExplicitTarget =
      typeof params.targetBalance === 'number' &&
      Number.isFinite(params.targetBalance) &&
      params.targetBalance >= 0 &&
      params.targetBalance <= 1_000_000;
    const computedNext = hasExplicitTarget
      ? Number(params.targetBalance)
      : params.mode === 'set'
        ? amount
        : previousBalance + amount;
    const newBalance = Number(Math.max(0, Math.min(1_000_000, computedNext)).toFixed(2));
    const delta = Number((newBalance - previousBalance).toFixed(2));

    const resolvedIso =
      typeof params.nowIso === 'string' && !Number.isNaN(Date.parse(params.nowIso))
        ? params.nowIso
        : new Date().toISOString();
    const parsedEpoch = Date.parse(resolvedIso);
    const nowEpochMs = Number.isFinite(parsedEpoch) && parsedEpoch > 0 ? parsedEpoch : Date.now();
    const now = new Date(nowEpochMs);
    const dateLabel = now.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
    const timeLabel = now.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
    const noteClean = (params.note ?? '').trim().slice(0, 120);
    const resolvedTxId =
      typeof params.txId === 'string' && /^wt-adm-[A-Za-z0-9_-]{6,60}$/.test(params.txId.trim())
        ? params.txId.trim()
        : `wt-adm-${nowEpochMs}-${Math.random().toString(36).slice(2, 6)}`;
    const displayAmount = params.mode === 'add' ? amount : Math.abs(delta);

    const nextTxList =
      delta !== 0 || hasExplicitTarget
        ? sanitizeForFirestore(
            [
              {
                id: resolvedTxId,
                title:
                  noteClean ||
                  (params.mode === 'add' ? 'Admin R-Wallet Credit' : 'Admin Wallet Balance Update'),
                amount: Number(Math.abs(displayAmount).toFixed(2)),
                type: params.mode === 'add' ? 'credit' : delta >= 0 ? 'credit' : 'debit',
                date: dateLabel,
                refId: `ADM${Math.floor(1000000000 + Math.random() * 9000000000)}`,
                category: 'Admin Adjustment',
                timeLabel,
                remarks:
                  params.mode === 'add'
                    ? 'Credited by Admin'
                    : `Balance set to ₹${newBalance.toFixed(2)} by Admin`,
                isRefund: false,
              },
              ...existingTx.filter(
                (item) => !(item && typeof item === 'object' && (item as { id?: unknown }).id === resolvedTxId)
              ),
            ].slice(0, 300)
          )
        : sanitizeForFirestore(existingTx.slice(0, 300));

    const updatedProfile = sanitizeForFirestore({
      ...existingProfile,
      name: String(existingProfile.name ?? 'RailOne User').slice(0, 100),
      userId: String(existingProfile.userId ?? safeAccountKey).slice(0, 80),
      mobile: String(existingProfile.mobile ?? '').replace(/\D/g, '').slice(0, 15),
      rWalletBalance: newBalance,
      mpinSet: Boolean(
        existingProfile.mpinSet ?? (typeof data.mpin === 'string' && data.mpin.length === 6)
      ),
      isGuest: Boolean(existingProfile.isGuest ?? false),
      adminWalletUpdatedAt: resolvedIso,
    });

    await updateDoc(ref, {
      profile: updatedProfile,
      walletTransactions: nextTxList,
      updatedAt: serverTimestamp(),
    });

    return {
      previousBalance,
      newBalance,
      adminWalletUpdatedAt: resolvedIso,
      txId: resolvedTxId,
    };
  } catch (err) {
    const quota = formatFirestoreQuotaMessage(err);
    if (quota) throw new Error(quota);
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}
