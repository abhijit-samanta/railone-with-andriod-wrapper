import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterCloudLogsForMpin,
  findMatchingUserSummaryForMpin,
  mapFirestoreAccountToAdminUserSummary,
  resolveAdminAuthGateLayout,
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
  assert.deepEqual(resolveAdminAuthGateLayout({ serverReachable: true }), {
    primaryMode: 'server-pin',
    showServerPinByDefault: true,
  });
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
