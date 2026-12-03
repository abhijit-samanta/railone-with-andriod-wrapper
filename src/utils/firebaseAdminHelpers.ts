import type {
  AdminAuditLog,
  AdminMpinRecord,
  AdminUserHistorySummary,
} from '../components/AdminPanelView';

export interface RawFirestoreUserAccountInput {
  uid: string;
  email: string;
  displayName: string;
  accountKey: string;
  mpin: string;
  profile?: Record<string, unknown> | null;
  bookings?: unknown[];
  savedPassengers?: unknown[];
  walletTransactions?: unknown[];
  complaints?: unknown[];
  feedbacks?: unknown[];
  updatedAt: string;
}

export function mapFirestoreAccountToAdminUserSummary(
  input: RawFirestoreUserAccountInput
): AdminUserHistorySummary & { uid: string; email: string; displayName: string } {
  const profile = input.profile ?? {};
  const bookings = Array.isArray(input.bookings) ? input.bookings : [];
  const savedPassengers = Array.isArray(input.savedPassengers) ? input.savedPassengers : [];
  const walletTransactions = Array.isArray(input.walletTransactions)
    ? input.walletTransactions
    : [];
  const complaints = Array.isArray(input.complaints) ? input.complaints : [];
  const feedbacks = Array.isArray(input.feedbacks) ? input.feedbacks : [];

  return {
    uid: input.uid,
    email: input.email,
    displayName: input.displayName,
    userKey: input.accountKey,
    userName: String(profile.name || input.displayName || 'RailOne User'),
    userMobile: String(profile.mobile || ''),
    mpin: input.mpin ? input.mpin : null,
    rWalletBalance: Number(profile.rWalletBalance || 0),
    bookingsCount: bookings.length,
    walletTransactionsCount: walletTransactions.length,
    passengersCount: savedPassengers.length,
    complaintsCount: complaints.length,
    feedbacksCount: feedbacks.length,
    recentBookings: bookings.slice(0, 15).map((raw, idx) => {
      const b = (raw ?? {}) as Record<string, unknown>;
      return {
        id: String(b.id || `bk_${idx}`),
        kind: String(b.kind || 'reserved'),
        title: String(b.title || b.trainName || 'Train Ticket'),
        fromCode: String(b.fromCode || ''),
        toCode: String(b.toCode || ''),
        fare: Number(b.fare || 0),
        status: String(b.status || 'Confirmed'),
        pnrOrUts: String(b.pnr || b.utsNumber || ''),
        dateLabel: String(b.bookingDateLabel || b.date || ''),
      };
    }),
    recentWalletTransactions: walletTransactions.slice(0, 15).map((raw, idx) => {
      const tx = (raw ?? {}) as Record<string, unknown>;
      return {
        id: String(tx.id || `tx_${idx}`),
        title: String(tx.title || 'Wallet Transaction'),
        amount: Number(tx.amount || 0),
        type: String(tx.type || 'debit'),
        date: String(tx.date || ''),
        refId: String(tx.refId || ''),
      };
    }),
    recentComplaints: complaints.slice(0, 10).map((raw, idx) => {
      const c = (raw ?? {}) as Record<string, unknown>;
      return {
        id: String(c.id || `cmp_${idx}`),
        category: String(c.category || 'General'),
        status: String(c.status || 'Open'),
        createdAt: String(c.createdAt || ''),
      };
    }),
    updatedAt: input.updatedAt,
  };
}

export function findMatchingUserSummaryForMpin(
  mpin: string,
  record: AdminMpinRecord | undefined,
  users: AdminUserHistorySummary[]
): AdminUserHistorySummary | null {
  const byMpin = users.find((u) => u.mpin === mpin);
  if (byMpin) return byMpin;
  if (record?.boundUserKey) {
    const byKey = users.find((u) => u.userKey === record.boundUserKey);
    if (byKey) return byKey;
  }
  return null;
}

export interface AdminAuthGateLayout {
  primaryMode: 'firebase-cloud' | 'server-pin';
  showServerPinByDefault: boolean;
}

export function resolveAdminAuthGateLayout(input: {
  serverReachable: boolean | null;
  isWebAdminBuild?: boolean;
  firebaseSignedInAdmin?: boolean;
}): AdminAuthGateLayout {
  if (input.serverReachable === false || input.isWebAdminBuild || input.firebaseSignedInAdmin) {
    return {
      primaryMode: 'firebase-cloud',
      showServerPinByDefault: false,
    };
  }
  return {
    primaryMode: 'server-pin',
    showServerPinByDefault: true,
  };
}

function extractSummaryAdminEpochMs(user: AdminUserHistorySummary): number {
  let maxMs = 0;
  for (const tx of user.recentWalletTransactions ?? []) {
    const match = /^wt-adm-(\d{10,16})(?:-|$)/.exec(String(tx?.id ?? '').trim());
    if (!match) continue;
    const ms = Number(match[1]);
    if (Number.isFinite(ms) && ms > maxMs) {
      maxMs = ms;
    }
  }
  return maxMs;
}

function pickPreferredSummary<T extends AdminUserHistorySummary & { uid?: string }>(
  existing: T,
  incoming: T
): { preferred: T; fallback: T } {
  const existingAdminMs = extractSummaryAdminEpochMs(existing);
  const incomingAdminMs = extractSummaryAdminEpochMs(incoming);
  if (existingAdminMs !== incomingAdminMs) {
    return incomingAdminMs > existingAdminMs
      ? { preferred: incoming, fallback: existing }
      : { preferred: existing, fallback: incoming };
  }
  const existingTs = Date.parse(existing.updatedAt || '') || 0;
  const incomingTs = Date.parse(incoming.updatedAt || '') || 0;
  return incomingTs >= existingTs
    ? { preferred: incoming, fallback: existing }
    : { preferred: existing, fallback: incoming };
}

export function mergeAdminUserSummaries<T extends AdminUserHistorySummary & { uid?: string }>(
  serverUsers: T[],
  cloudUsers: T[]
): T[] {
  const byKey = new Map<string, T>();
  const keyToMpin = new Map<string, string>();

  const upsert = (user: T) => {
    const cleanKey = (user.userKey || '').trim().toLowerCase();
    const mpin = (user.mpin || '').trim();
    const matchedKeyByMpin = mpin ? keyToMpin.get(mpin) : undefined;
    let targetKey = byKey.has(cleanKey)
      ? cleanKey
      : matchedKeyByMpin && byKey.has(matchedKeyByMpin)
        ? matchedKeyByMpin
        : cleanKey;

    const existing = byKey.get(targetKey);
    if (!existing) {
      byKey.set(targetKey, user);
      if (mpin) keyToMpin.set(mpin, targetKey);
      return;
    }

    const { preferred, fallback } = pickPreferredSummary(existing, user);
    const canonicalUserKey =
      existing.userKey && !existing.userKey.startsWith('mpin_')
        ? existing.userKey
        : user.userKey && !user.userKey.startsWith('mpin_')
          ? user.userKey
          : preferred.userKey || existing.userKey || user.userKey;
    const nextMapKey = canonicalUserKey.trim().toLowerCase();
    if (nextMapKey && nextMapKey !== targetKey && !byKey.has(nextMapKey)) {
      byKey.delete(targetKey);
      targetKey = nextMapKey;
    }

    byKey.set(targetKey, {
      ...fallback,
      ...preferred,
      userKey: canonicalUserKey,
      uid: preferred.uid || fallback.uid,
      mpin: preferred.mpin || fallback.mpin,
      userName: preferred.userName || fallback.userName,
      userMobile: preferred.userMobile || fallback.userMobile,
    });
    if (mpin) keyToMpin.set(mpin, targetKey);
  };

  for (const su of serverUsers) {
    upsert(su);
  }
  for (const cu of cloudUsers) {
    upsert(cu);
  }

  return Array.from(byKey.values()).sort((a, b) =>
    (b.updatedAt || '').localeCompare(a.updatedAt || '')
  );
}

export function filterCloudLogsForMpin(
  mpin: string,
  logs: AdminAuditLog[]
): AdminAuditLog[] {
  return logs.filter((l) => l.mpin === mpin);
}

export interface FirebaseAuthUserLike {
  uid?: string | null;
  email?: string | null;
  emailVerified?: boolean | null;
  isAnonymous?: boolean | null;
}

export function isVerifiedGoogleAuthUser(
  user: FirebaseAuthUserLike | null | undefined
): boolean {
  if (!user) return false;
  if (typeof user.uid !== 'string' || user.uid.trim().length === 0) return false;
  if (user.isAnonymous === true) return false;
  if (user.emailVerified !== true) return false;
  return true;
}

export function canRunAdminFirestoreQuery(params: {
  liveAuthUser: FirebaseAuthUserLike | null | undefined;
  stateUser?: FirebaseAuthUserLike | null | undefined;
  isFirebaseAdmin: boolean;
}): boolean {
  if (!params.isFirebaseAdmin) return false;
  if (!isVerifiedGoogleAuthUser(params.liveAuthUser)) return false;
  if (params.stateUser && params.stateUser.uid !== params.liveAuthUser?.uid) {
    return false;
  }
  return true;
}

export function isSafeUserFirestoreSession(params: {
  liveAuthUser: FirebaseAuthUserLike | null | undefined;
  stateUser?: FirebaseAuthUserLike | null | undefined;
}): boolean {
  const liveUid = params.liveAuthUser?.uid;
  if (typeof liveUid !== 'string' || liveUid.trim().length === 0) return false;
  if (params.stateUser && params.stateUser.uid !== liveUid) return false;
  return true;
}

export function shouldAutoFetchCloudSnapshot(params: {
  forceRefresh?: boolean;
  hasLoadedOnce: boolean;
}): boolean {
  if (params.forceRefresh) return true;
  return !params.hasLoadedOnce;
}
