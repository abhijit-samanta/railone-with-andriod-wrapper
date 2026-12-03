import type { UserProfile, WalletTransaction } from '../types/rail';
import type { UserDataSnapshot } from './railLogic';

export type WalletSnapshotLike = Omit<Partial<UserDataSnapshot>, 'profile'> & {
  profile?: Partial<UserProfile> | null;
  walletTransactions?: WalletTransaction[] | null;
};

export interface AdminAdjustmentMeta {
  latestAdminEpochMs: number;
  adminTxIds: string[];
  hasAdminHistory: boolean;
}

export interface RemoteWalletCandidate {
  source: 'server' | 'cloud';
  snapshot: WalletSnapshotLike;
  updatedAt?: string | null;
}

export function parseIsoEpochMs(value: unknown): number {
  if (typeof value !== 'string' || !value.trim()) return 0;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function parseAdminTxIdEpochMs(id: unknown): number {
  if (typeof id !== 'string') return 0;
  const match = /^wt-adm-(\d{10,16})(?:-|$)/.exec(id.trim());
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function extractAdminAdjustmentMeta(
  snapshot: WalletSnapshotLike | null | undefined
): AdminAdjustmentMeta {
  if (!snapshot) {
    return { latestAdminEpochMs: 0, adminTxIds: [], hasAdminHistory: false };
  }

  let latestAdminEpochMs = parseIsoEpochMs(snapshot.profile?.adminWalletUpdatedAt);
  const seenIds = new Set<string>();
  const txList = Array.isArray(snapshot.walletTransactions) ? snapshot.walletTransactions : [];

  for (const tx of txList) {
    if (!tx || typeof tx !== 'object') continue;
    const id = typeof tx.id === 'string' ? tx.id.trim() : '';
    const isAdminCategory = tx.category === 'Admin Adjustment' || id.startsWith('wt-adm-');
    if (!isAdminCategory) continue;
    if (id) seenIds.add(id);
    const idEpoch = parseAdminTxIdEpochMs(id);
    if (idEpoch > latestAdminEpochMs) {
      latestAdminEpochMs = idEpoch;
    }
  }

  return {
    latestAdminEpochMs,
    adminTxIds: Array.from(seenIds),
    hasAdminHistory: latestAdminEpochMs > 0 || seenIds.size > 0,
  };
}

function roundBalance(raw: unknown): number | null {
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Number(Math.max(0, num).toFixed(2));
}

function hasAnyUnseenId(candidateIds: string[], baselineIds: string[]): boolean {
  if (candidateIds.length === 0) return false;
  const baseline = new Set(baselineIds);
  return candidateIds.some((id) => !baseline.has(id));
}

/**
 * Chooses the authoritative remote wallet snapshot when both Express server
 * and Firebase Cloud Firestore snapshots are fetched concurrently.
 */
export function pickAuthoritativeRemoteWallet(params: {
  server?: { snapshot?: WalletSnapshotLike | null; updatedAt?: string | null } | null;
  cloud?: { snapshot?: WalletSnapshotLike | null; updatedAt?: string | null } | null;
}): RemoteWalletCandidate | null {
  const serverBal = roundBalance(params.server?.snapshot?.profile?.rWalletBalance);
  const cloudBal = roundBalance(params.cloud?.snapshot?.profile?.rWalletBalance);

  const serverValid =
    params.server?.snapshot && serverBal !== null
      ? {
          source: 'server' as const,
          snapshot: params.server.snapshot,
          updatedAt: params.server.updatedAt ?? null,
        }
      : null;

  const cloudValid =
    params.cloud?.snapshot && cloudBal !== null
      ? {
          source: 'cloud' as const,
          snapshot: params.cloud.snapshot,
          updatedAt: params.cloud.updatedAt ?? null,
        }
      : null;

  if (!serverValid && !cloudValid) return null;
  if (serverValid && !cloudValid) return serverValid;
  if (!serverValid && cloudValid) return cloudValid;

  const s = serverValid!;
  const c = cloudValid!;

  const sMeta = extractAdminAdjustmentMeta(s.snapshot);
  const cMeta = extractAdminAdjustmentMeta(c.snapshot);

  // 1. Strictly newer Admin adjustment timestamp always wins.
  if (sMeta.latestAdminEpochMs !== cMeta.latestAdminEpochMs) {
    return sMeta.latestAdminEpochMs > cMeta.latestAdminEpochMs ? s : c;
  }

  // 2. If one source carries an explicit profile.adminWalletUpdatedAt and the other does not:
  const sExplicit = parseIsoEpochMs(s.snapshot.profile?.adminWalletUpdatedAt);
  const cExplicit = parseIsoEpochMs(c.snapshot.profile?.adminWalletUpdatedAt);
  if (sExplicit !== cExplicit) {
    return sExplicit > cExplicit ? s : c;
  }

  // 3. If one source contains Admin Adjustment transaction IDs missing from the other:
  const sHasExtraAdminTx = hasAnyUnseenId(sMeta.adminTxIds, cMeta.adminTxIds);
  const cHasExtraAdminTx = hasAnyUnseenId(cMeta.adminTxIds, sMeta.adminTxIds);
  if (sHasExtraAdminTx && !cHasExtraAdminTx) return s;
  if (cHasExtraAdminTx && !sHasExtraAdminTx) return c;
  if (sMeta.adminTxIds.length !== cMeta.adminTxIds.length) {
    return sMeta.adminTxIds.length > cMeta.adminTxIds.length ? s : c;
  }

  // 4. Compare overall account updatedAt timestamps when Admin metadata matches.
  const sUpdatedMs = parseIsoEpochMs(s.updatedAt);
  const cUpdatedMs = parseIsoEpochMs(c.updatedAt);
  if (sUpdatedMs !== cUpdatedMs) {
    return sUpdatedMs > cUpdatedMs ? s : c;
  }

  // 5. Tie-breaker: prefer server when timestamps are identical/unavailable.
  return s;
}

export interface RemoteAcceptInput {
  currentSnapshot: WalletSnapshotLike;
  remoteSnapshot: WalletSnapshotLike;
  remoteUpdatedAt?: string | null;
  lastAcceptedAdminEpochMs?: number;
  lastAcceptedRemoteUpdatedMs?: number;
  hasPendingLocalSync?: boolean;
}

export interface RemoteAcceptDecision {
  accept: boolean;
  reason:
    | 'invalid-remote'
    | 'newer-admin-adjustment'
    | 'stale-admin-adjustment'
    | 'pending-local-sync'
    | 'stale-remote-timestamp'
    | 'accepted';
  nextAcceptedAdminEpochMs: number;
  nextAcceptedRemoteUpdatedMs: number;
}

/**
 * Guards client state & UI against stale server/cloud echoes or clamped auto-save
 * responses reverting a newer Admin R-Wallet adjustment or an in-flight local spend.
 */
export function shouldAcceptRemoteWalletSnapshot(
  input: RemoteAcceptInput
): RemoteAcceptDecision {
  const currentAcceptedAdminMs = input.lastAcceptedAdminEpochMs ?? 0;
  const currentAcceptedRemoteMs = input.lastAcceptedRemoteUpdatedMs ?? 0;

  const remoteBal = roundBalance(input.remoteSnapshot?.profile?.rWalletBalance);
  if (remoteBal === null) {
    return {
      accept: false,
      reason: 'invalid-remote',
      nextAcceptedAdminEpochMs: currentAcceptedAdminMs,
      nextAcceptedRemoteUpdatedMs: currentAcceptedRemoteMs,
    };
  }

  const currentBal = roundBalance(input.currentSnapshot?.profile?.rWalletBalance);
  const currentMeta = extractAdminAdjustmentMeta(input.currentSnapshot);
  const remoteMeta = extractAdminAdjustmentMeta(input.remoteSnapshot);

  const effectiveCurrentAdminMs = Math.max(currentMeta.latestAdminEpochMs, currentAcceptedAdminMs);
  const remoteHasUnseenAdminTx = hasAnyUnseenId(remoteMeta.adminTxIds, currentMeta.adminTxIds);
  const currentHasUnseenAdminTx = hasAnyUnseenId(currentMeta.adminTxIds, remoteMeta.adminTxIds);
  const currentExplicitAdminMs = parseIsoEpochMs(input.currentSnapshot?.profile?.adminWalletUpdatedAt);
  const remoteExplicitAdminMs = parseIsoEpochMs(input.remoteSnapshot?.profile?.adminWalletUpdatedAt);
  const remoteUpdatedMs = parseIsoEpochMs(input.remoteUpdatedAt);

  // 1. Remote has a newer Admin adjustment -> always accept (handles both credits & admin set/decreases).
  if (
    remoteMeta.latestAdminEpochMs > effectiveCurrentAdminMs ||
    (remoteHasUnseenAdminTx && remoteMeta.latestAdminEpochMs >= effectiveCurrentAdminMs)
  ) {
    return {
      accept: true,
      reason: 'newer-admin-adjustment',
      nextAcceptedAdminEpochMs: Math.max(effectiveCurrentAdminMs, remoteMeta.latestAdminEpochMs),
      nextAcceptedRemoteUpdatedMs: Math.max(currentAcceptedRemoteMs, remoteUpdatedMs),
    };
  }

  // 2. Local/current state has a newer Admin adjustment (or authoritative explicit timestamp) missing from remote -> NEVER overwrite.
  if (
    effectiveCurrentAdminMs > remoteMeta.latestAdminEpochMs ||
    (currentHasUnseenAdminTx && !remoteHasUnseenAdminTx) ||
    (currentExplicitAdminMs > remoteExplicitAdminMs &&
      (currentBal === null || Math.abs(currentBal - remoteBal) > 0.001))
  ) {
    return {
      accept: false,
      reason: 'stale-admin-adjustment',
      nextAcceptedAdminEpochMs: effectiveCurrentAdminMs,
      nextAcceptedRemoteUpdatedMs: currentAcceptedRemoteMs,
    };
  }

  // 3. Same Admin adjustment level: protect in-flight local booking/cancellation edits from stale echoes.
  if (input.hasPendingLocalSync) {
    const balanceDiffers = currentBal === null || Math.abs(currentBal - remoteBal) > 0.001;
    if (balanceDiffers) {
      return {
        accept: false,
        reason: 'pending-local-sync',
        nextAcceptedAdminEpochMs: effectiveCurrentAdminMs,
        nextAcceptedRemoteUpdatedMs: currentAcceptedRemoteMs,
      };
    }
  }

  // 4. Reject strictly older remote snapshot timestamps when balances differ.
  if (
    remoteUpdatedMs > 0 &&
    currentAcceptedRemoteMs > 0 &&
    remoteUpdatedMs < currentAcceptedRemoteMs &&
    (currentBal === null || Math.abs(currentBal - remoteBal) > 0.001)
  ) {
    return {
      accept: false,
      reason: 'stale-remote-timestamp',
      nextAcceptedAdminEpochMs: effectiveCurrentAdminMs,
      nextAcceptedRemoteUpdatedMs: currentAcceptedRemoteMs,
    };
  }

  return {
    accept: true,
    reason: 'accepted',
    nextAcceptedAdminEpochMs: Math.max(effectiveCurrentAdminMs, remoteMeta.latestAdminEpochMs),
    nextAcceptedRemoteUpdatedMs: Math.max(currentAcceptedRemoteMs, remoteUpdatedMs),
  };
}
