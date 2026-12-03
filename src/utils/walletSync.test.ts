import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractAdminAdjustmentMeta,
  pickAuthoritativeRemoteWallet,
  shouldAcceptRemoteWalletSnapshot,
} from './walletSync';
import type { WalletTransaction } from '../types/rail';

function makeAdminTx(epochMs: number, amount = 2100, type: 'credit' | 'debit' = 'credit'): WalletTransaction {
  return {
    id: `wt-adm-${epochMs}-ab12`,
    title: 'Admin R-Wallet Credit',
    amount,
    type,
    date: '01 Dec 2026',
    refId: `ADM${epochMs}`,
    category: 'Admin Adjustment',
    timeLabel: '10:53 PM',
    remarks: 'Credited by Admin',
    isRefund: false,
  };
}

test('pickAuthoritativeRemoteWallet chooses Server over stale Cloud after Admin credit', () => {
  const adminTs = 1796194380000;
  const chosen = pickAuthoritativeRemoteWallet({
    server: {
      updatedAt: '2026-12-01T17:23:00.000Z',
      snapshot: {
        profile: { rWalletBalance: 7062.2, adminWalletUpdatedAt: '2026-12-01T17:23:00.000Z' },
        walletTransactions: [makeAdminTx(adminTs, 2100)],
      },
    },
    cloud: {
      updatedAt: '2026-12-01T17:22:10.000Z',
      snapshot: {
        profile: { rWalletBalance: 4962.2 },
        walletTransactions: [],
      },
    },
  });

  assert.equal(chosen?.source, 'server');
  assert.equal(chosen?.snapshot.profile?.rWalletBalance, 7062.2);
});

test('pickAuthoritativeRemoteWallet chooses Cloud over stale Server even when only wt-adm tx id exists', () => {
  const adminTs = 1796194395000;
  const chosen = pickAuthoritativeRemoteWallet({
    server: {
      updatedAt: '2026-12-01T17:25:00.000Z', // even if client persisted later with stale balance
      snapshot: {
        profile: { rWalletBalance: 4962.2 },
        walletTransactions: [],
      },
    },
    cloud: {
      updatedAt: '2026-12-01T17:23:15.000Z',
      snapshot: {
        profile: { rWalletBalance: 7062.2 },
        walletTransactions: [makeAdminTx(adminTs, 2100)],
      },
    },
  });

  assert.equal(chosen?.source, 'cloud');
  assert.equal(chosen?.snapshot.profile?.rWalletBalance, 7062.2);
});

test('shouldAcceptRemoteWalletSnapshot blocks stale 4962.20 overwrite after UI holds 7062.20', () => {
  const adminTs = 1796194380000;
  const currentSnapshot = {
    profile: { rWalletBalance: 7062.2, adminWalletUpdatedAt: '2026-12-01T17:23:00.000Z' },
    walletTransactions: [makeAdminTx(adminTs, 2100)],
  };

  // Clamped echo or stale Cloud doc missing Admin tx
  const staleCloud = {
    profile: { rWalletBalance: 4962.2 },
    walletTransactions: [],
  };

  const decision = shouldAcceptRemoteWalletSnapshot({
    currentSnapshot,
    remoteSnapshot: staleCloud,
    remoteUpdatedAt: '2026-12-01T17:23:05.000Z',
    lastAcceptedAdminEpochMs: adminTs,
    lastAcceptedRemoteUpdatedMs: adminTs,
  });

  assert.equal(decision.accept, false);
  assert.equal(decision.reason, 'stale-admin-adjustment');
});

test('shouldAcceptRemoteWalletSnapshot accepts legitimate Admin decrease (set mode) with newer timestamp', () => {
  const firstAdminTs = 1796194380000;
  const secondAdminTs = 1796194490000;

  const currentSnapshot = {
    profile: { rWalletBalance: 7062.2, adminWalletUpdatedAt: new Date(firstAdminTs).toISOString() },
    walletTransactions: [makeAdminTx(firstAdminTs, 2100, 'credit')],
  };

  const nextAdminReduce = {
    profile: { rWalletBalance: 1200, adminWalletUpdatedAt: new Date(secondAdminTs).toISOString() },
    walletTransactions: [
      makeAdminTx(secondAdminTs, 5862.2, 'debit'),
      makeAdminTx(firstAdminTs, 2100, 'credit'),
    ],
  };

  const decision = shouldAcceptRemoteWalletSnapshot({
    currentSnapshot,
    remoteSnapshot: nextAdminReduce,
    remoteUpdatedAt: new Date(secondAdminTs).toISOString(),
    lastAcceptedAdminEpochMs: firstAdminTs,
    lastAcceptedRemoteUpdatedMs: firstAdminTs,
  });

  assert.equal(decision.accept, true);
  assert.equal(decision.reason, 'newer-admin-adjustment');
  assert.equal(decision.nextAcceptedAdminEpochMs, secondAdminTs);
});

test('shouldAcceptRemoteWalletSnapshot prevents stale poll from clobbering pending local ticket spend', () => {
  const adminTs = 1796194380000;
  const localAfterBooking = {
    profile: { rWalletBalance: 6942.2, adminWalletUpdatedAt: new Date(adminTs).toISOString() },
    walletTransactions: [
      {
        id: 'wt-1796194400000',
        title: 'Ticket NDLS - CNB',
        amount: 120,
        type: 'debit' as const,
        date: 'Today',
        refId: 'TXN123',
      },
      makeAdminTx(adminTs, 2100),
    ],
  };

  const preBookingRemote = {
    profile: { rWalletBalance: 7062.2, adminWalletUpdatedAt: new Date(adminTs).toISOString() },
    walletTransactions: [makeAdminTx(adminTs, 2100)],
  };

  const decision = shouldAcceptRemoteWalletSnapshot({
    currentSnapshot: localAfterBooking,
    remoteSnapshot: preBookingRemote,
    remoteUpdatedAt: new Date(adminTs).toISOString(),
    hasPendingLocalSync: true,
    lastAcceptedAdminEpochMs: adminTs,
    lastAcceptedRemoteUpdatedMs: adminTs,
  });

  assert.equal(decision.accept, false);
  assert.equal(decision.reason, 'pending-local-sync');
});

test('extractAdminAdjustmentMeta extracts latest epoch from both profile and wt-adm ids', () => {
  const meta = extractAdminAdjustmentMeta({
    profile: { rWalletBalance: 7062.2, adminWalletUpdatedAt: '2026-12-01T17:24:00.000Z' },
    walletTransactions: [makeAdminTx(1796194380000, 2100)],
  });

  assert.equal(meta.hasAdminHistory, true);
  assert.deepEqual(meta.adminTxIds, ['wt-adm-1796194380000-ab12']);
  assert.ok(meta.latestAdminEpochMs >= Date.parse('2026-12-01T17:24:00.000Z'));
});

test('shouldAcceptRemoteWalletSnapshot rejects downgraded snapshot lacking explicit adminWalletUpdatedAt even if txId echoed', () => {
  const adminTs = 1796194380000;
  const currentSnapshot = {
    profile: { rWalletBalance: 7062.2, adminWalletUpdatedAt: new Date(adminTs).toISOString() },
    walletTransactions: [makeAdminTx(adminTs, 2100)],
  };

  const staleEchoWithSameTx = {
    profile: { rWalletBalance: 5001 },
    walletTransactions: [makeAdminTx(adminTs, 2100)],
  };

  const decision = shouldAcceptRemoteWalletSnapshot({
    currentSnapshot,
    remoteSnapshot: staleEchoWithSameTx,
    remoteUpdatedAt: new Date(adminTs + 5000).toISOString(),
    lastAcceptedAdminEpochMs: adminTs,
    lastAcceptedRemoteUpdatedMs: adminTs,
  });

  assert.equal(decision.accept, false);
  assert.equal(decision.reason, 'stale-admin-adjustment');
});

