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
}): AdminAuthGateLayout {
  if (input.serverReachable === false || input.isWebAdminBuild) {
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

export function filterCloudLogsForMpin(
  mpin: string,
  logs: AdminAuditLog[]
): AdminAuditLog[] {
  return logs.filter((l) => l.mpin === mpin);
}
