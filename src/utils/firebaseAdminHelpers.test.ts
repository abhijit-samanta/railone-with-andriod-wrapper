import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canRunAdminFirestoreQuery,
  filterCloudLogsForMpin,
  findMatchingUserSummaryForMpin,
  isSafeUserFirestoreSession,
  isVerifiedGoogleAuthUser,
  mapFirestoreAccountToAdminUserSummary,
  mergeAdminUserSummaries,
  resolveAdminAuthGateLayout,
  shouldAutoFetchCloudSnapshot,
} from './firebaseAdminHelpers';

test('mapFirestoreAccountToAdminUserSummary extracts full booking, wallet, and complaint history', () => {
  const summary = mapFirestoreAccountToAdminUserSummary({
    uid: 'uid_abc123',
    email: 'passenger@example.com',
    displayName: 'Amit Kumar',
    accountKey: 'user_9876543210',
    mpin: 'Ab9Km2',
    profile: {
      name: 'Amit Kumar',
      mobile: '9876543210',
      rWalletBalance: 4520,
    },
    bookings: [
      {
        id: 'bk-1',
        kind: 'unreserved',
        title: 'UTS Unreserved',
        fromCode: 'HWH',
        toCode: 'SDAH',
        fare: 15,
        status: 'Confirmed',
        utsNumber: 'UTS901234',
        bookingDateLabel: 'Today',
      },
    ],
    savedPassengers: [{ id: 'p1' }, { id: 'p2' }],
    walletTransactions: [
      {
        id: 'wt-1',
        title: 'UTS Unreserved · HWH - SDAH',
        amount: 15,
        type: 'debit',
        date: 'Today',
        refId: 'TXN001',
      },
    ],
    complaints: [
      {
        id: 'cmp-1',
        category: 'Cleanliness',
        status: 'Open',
        createdAt: '2026-11-30T10:00:00Z',
      },
    ],
    feedbacks: [{ id: 'fb-1' }],
    updatedAt: '2026-11-30T11:00:00Z',
  });

  assert.equal(summary.userKey, 'user_9876543210');
  assert.equal(summary.mpin, 'Ab9Km2');
  assert.equal(summary.rWalletBalance, 4520);
  assert.equal(summary.bookingsCount, 1);
  assert.equal(summary.walletTransactionsCount, 1);
  assert.equal(summary.passengersCount, 2);
  assert.equal(summary.complaintsCount, 1);
  assert.equal(summary.feedbacksCount, 1);
  assert.equal(summary.recentBookings[0]?.pnrOrUts, 'UTS901234');
  assert.equal(summary.recentWalletTransactions[0]?.refId, 'TXN001');
  assert.equal(summary.recentComplaints[0]?.category, 'Cleanliness');
});

test('findMatchingUserSummaryForMpin resolves by MPIN or boundUserKey', () => {
  const userA = mapFirestoreAccountToAdminUserSummary({
    uid: 'u1',
    email: 'a@test.com',
    displayName: 'User A',
    accountKey: 'user_1111111111',
    mpin: 'Xy12Za',
    updatedAt: '2026-11-30T00:00:00Z',
  });
  const userB = mapFirestoreAccountToAdminUserSummary({
    uid: 'u2',
    email: 'b@test.com',
    displayName: 'User B',
    accountKey: 'user_2222222222',
    mpin: '',
    updatedAt: '2026-11-30T00:00:00Z',
  });

  assert.equal(
    findMatchingUserSummaryForMpin('Xy12Za', undefined, [userA, userB])?.userKey,
    'user_1111111111'
  );

  assert.equal(
    findMatchingUserSummaryForMpin(
      'Pq34Rs',
      {
        id: 2,
        mpin: 'Pq34Rs',
        batchId: 'B1',
        generatedAt: '',
        expiresAt: null,
        firstLoginAt: null,
        lastLoginAt: null,
        totalLoginCount: 1,
        deviceId: 'dev2',
        deviceType: 'Android',
        loginIp: null,
        status: 'Used',
        failedAttempts: 0,
        deviceLocked: true,
        boundUserName: 'User B',
        boundUserMobile: '2222222222',
        boundUserKey: 'user_2222222222',
      },
      [userA, userB]
    )?.userKey,
    'user_2222222222'
  );
});

test('resolveAdminAuthGateLayout prioritizes Firebase Cloud Admin when hosted statically', () => {
  assert.deepEqual(resolveAdminAuthGateLayout({ serverReachable: false }), {
    primaryMode: 'firebase-cloud',
    showServerPinByDefault: false,
  });
  assert.deepEqual(
    resolveAdminAuthGateLayout({ serverReachable: true, isWebAdminBuild: true }),
    {
      primaryMode: 'firebase-cloud',
      showServerPinByDefault: false,
    }
  );
  assert.deepEqual(
    resolveAdminAuthGateLayout({ serverReachable: true, firebaseSignedInAdmin: true }),
    {
      primaryMode: 'firebase-cloud',
      showServerPinByDefault: false,
    }
  );
  assert.deepEqual(resolveAdminAuthGateLayout({ serverReachable: true }), {
    primaryMode: 'server-pin',
    showServerPinByDefault: true,
  });
});

test('mergeAdminUserSummaries combines server and Firebase APK users while preserving uid', () => {
  const serverUser = mapFirestoreAccountToAdminUserSummary({
    uid: '',
    email: '',
    displayName: 'Rohan Roy',
    accountKey: 'user_9111111111',
    mpin: 'Ab12Cd',
    profile: { name: 'Rohan Roy', mobile: '9111111111', rWalletBalance: 5001 },
    updatedAt: '2026-12-01T08:00:00Z',
  });
  const cloudMatchedUser = mapFirestoreAccountToAdminUserSummary({
    uid: 'anon_uid_1',
    email: '',
    displayName: 'Rohan Roy',
    accountKey: 'user_9111111111',
    mpin: 'Ab12Cd',
    profile: { name: 'Rohan Roy', mobile: '9111111111', rWalletBalance: 7500 },
    updatedAt: '2026-12-01T09:00:00Z',
  });
  const cloudOnlyApkUser = mapFirestoreAccountToAdminUserSummary({
    uid: 'anon_uid_2',
    email: '',
    displayName: 'Neha Sen',
    accountKey: 'user_9222222222',
    mpin: 'Xy98Za',
    profile: { name: 'Neha Sen', mobile: '9222222222', rWalletBalance: 5001 },
    updatedAt: '2026-12-01T10:00:00Z',
  });

  const merged = mergeAdminUserSummaries([serverUser], [cloudMatchedUser, cloudOnlyApkUser]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].userName, 'Neha Sen');
  assert.equal(merged[0].uid, 'anon_uid_2');
  assert.equal(merged[1].userName, 'Rohan Roy');
  assert.equal(merged[1].rWalletBalance, 7500);
  assert.equal(merged[1].uid, 'anon_uid_1');
});

test('filterCloudLogsForMpin returns matching logs only', () => {
  const logs = [
    {
      id: 1,
      mpin: 'Ab12Cd',
      outcome: 'Success' as const,
      reason: 'OK',
      deviceId: 'd1',
      deviceType: 'Android' as const,
      loginIp: null,
      attemptedAt: '2026-11-30T10:00:00Z',
    },
    {
      id: 2,
      mpin: 'Other1',
      outcome: 'Failed' as const,
      reason: 'Mismatch',
      deviceId: 'd2',
      deviceType: 'Android' as const,
      loginIp: null,
      attemptedAt: '2026-11-30T10:01:00Z',
    },
  ];
  assert.equal(filterCloudLogsForMpin('Ab12Cd', logs).length, 1);
});

test('mergeAdminUserSummaries prioritizes newer wt-adm Admin adjustment over stale balance with newer updatedAt', () => {
  const serverWithAdminCredit = mapFirestoreAccountToAdminUserSummary({
    uid: '',
    email: '',
    displayName: 'test1',
    accountKey: 'test1',
    mpin: 'Mpin01',
    profile: { name: 'test1', mobile: '9988776655', rWalletBalance: 7062.2 },
    walletTransactions: [
      {
        id: 'wt-adm-1796194380000-aa11',
        title: 'Admin R-Wallet Credit',
        amount: 2100,
        type: 'credit',
        date: 'Today',
        refId: 'ADM1',
      },
    ],
    updatedAt: '2026-12-01T17:23:00.000Z',
  });
  const staleCloudWithLaterPing = mapFirestoreAccountToAdminUserSummary({
    uid: 'uid_anon_1',
    email: '',
    displayName: 'test1',
    accountKey: 'test1',
    mpin: 'Mpin01',
    profile: { name: 'test1', mobile: '9988776655', rWalletBalance: 4962.2 },
    walletTransactions: [],
    updatedAt: '2026-12-01T17:24:00.000Z',
  });

  const merged = mergeAdminUserSummaries([serverWithAdminCredit], [staleCloudWithLaterPing]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].rWalletBalance, 7062.2);
  assert.equal(merged[0].uid, 'uid_anon_1');
});

test('canRunAdminFirestoreQuery blocks stale React state when live auth.currentUser is null or anonymous', () => {
  const verifiedAdmin = {
    uid: 'google_admin_1',
    email: 'indsamantaabhijit3691@gmail.com',
    emailVerified: true,
    isAnonymous: false,
  };
  const anonUser = {
    uid: 'anon_user_1',
    email: null,
    emailVerified: false,
    isAnonymous: true,
  };

  assert.equal(isVerifiedGoogleAuthUser(null), false);
  assert.equal(isVerifiedGoogleAuthUser(anonUser), false);
  assert.equal(isVerifiedGoogleAuthUser({ ...verifiedAdmin, emailVerified: false }), false);
  assert.equal(isVerifiedGoogleAuthUser(verifiedAdmin), true);

  // Stale React state still has verifiedAdmin + isFirebaseAdmin=true, while live auth.currentUser signed out (null)
  assert.equal(
    canRunAdminFirestoreQuery({
      liveAuthUser: null,
      stateUser: verifiedAdmin,
      isFirebaseAdmin: true,
    }),
    false
  );

  // Live auth switched to anonymous user while React state hasn't re-rendered yet
  assert.equal(
    canRunAdminFirestoreQuery({
      liveAuthUser: anonUser,
      stateUser: verifiedAdmin,
      isFirebaseAdmin: true,
    }),
    false
  );

  // Admin role flag false even with verified Google user
  assert.equal(
    canRunAdminFirestoreQuery({
      liveAuthUser: verifiedAdmin,
      stateUser: verifiedAdmin,
      isFirebaseAdmin: false,
    }),
    false
  );

  // Genuine verified Google Admin session
  assert.equal(
    canRunAdminFirestoreQuery({
      liveAuthUser: verifiedAdmin,
      stateUser: verifiedAdmin,
      isFirebaseAdmin: true,
    }),
    true
  );
});

test('isSafeUserFirestoreSession requires matching non-empty live auth.currentUser UID', () => {
  assert.equal(
    isSafeUserFirestoreSession({ liveAuthUser: null, stateUser: { uid: 'u1' } }),
    false
  );
  assert.equal(
    isSafeUserFirestoreSession({ liveAuthUser: { uid: 'u2' }, stateUser: { uid: 'u1' } }),
    false
  );
  assert.equal(
    isSafeUserFirestoreSession({ liveAuthUser: { uid: 'u1' }, stateUser: { uid: 'u1' } }),
    true
  );
});

test('mergeAdminUserSummaries deduplicates multiple Firestore UIDs sharing the same userKey', () => {
  const olderSession = mapFirestoreAccountToAdminUserSummary({
    uid: 'anon_uid_old',
    email: '',
    displayName: 'Passenger 1',
    accountKey: 'user_9876543210',
    mpin: 'Ab12Cd',
    profile: { name: 'Passenger 1', mobile: '9876543210', rWalletBalance: 5001 },
    updatedAt: '2026-12-01T08:00:00Z',
  });
  const newerSession = mapFirestoreAccountToAdminUserSummary({
    uid: 'anon_uid_new',
    email: '',
    displayName: 'Passenger 1',
    accountKey: 'user_9876543210',
    mpin: 'Ab12Cd',
    profile: { name: 'Passenger 1', mobile: '9876543210', rWalletBalance: 6501 },
    updatedAt: '2026-12-01T12:00:00Z',
  });
  const secondUserOld = mapFirestoreAccountToAdminUserSummary({
    uid: 'anon_uid_2a',
    email: '',
    displayName: 'Passenger 2',
    accountKey: 'user_2589561274',
    mpin: 'Xy34Zw',
    profile: { name: 'Passenger 2', mobile: '2589561274', rWalletBalance: 5001 },
    updatedAt: '2026-12-01T09:00:00Z',
  });
  const secondUserNew = mapFirestoreAccountToAdminUserSummary({
    uid: 'anon_uid_2b',
    email: '',
    displayName: 'Passenger 2',
    accountKey: 'user_2589561274',
    mpin: 'Xy34Zw',
    profile: { name: 'Passenger 2', mobile: '2589561274', rWalletBalance: 4800 },
    updatedAt: '2026-12-01T11:00:00Z',
  });

  const merged = mergeAdminUserSummaries(
    [],
    [olderSession, newerSession, secondUserOld, secondUserNew]
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((u) => u.userKey),
    ['user_9876543210', 'user_2589561274']
  );
  assert.equal(merged[0].rWalletBalance, 6501);
  assert.equal(merged[1].rWalletBalance, 4800);
});

test('shouldAutoFetchCloudSnapshot prevents infinite refetch loops once initial cloud snapshot completes', () => {
  assert.equal(shouldAutoFetchCloudSnapshot({ hasLoadedOnce: false }), true);
  assert.equal(shouldAutoFetchCloudSnapshot({ hasLoadedOnce: true }), false);
  assert.equal(shouldAutoFetchCloudSnapshot({ hasLoadedOnce: true, forceRefresh: true }), true);
});
