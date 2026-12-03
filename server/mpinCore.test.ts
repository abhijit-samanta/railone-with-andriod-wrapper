import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MpinDatabase,
  ONE_LAKH,
  enforceUserSnapshotWalletPolicy,
  generateUniqueMpins,
  isMixedCaseAlphanumericMpin,
  signAuthToken,
  verifyAuthToken,
} from './mpinCore.ts';

test('generates 100,000 (1 lakh) guaranteed-unique mixed-case alphanumeric MPINs and persists all in SQLite', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(ONE_LAKH);
    assert.equal(batch.generatedCount, 100_000);
    assert.equal(batch.sampleMpins.length, 10);
    for (const pin of batch.sampleMpins) {
      assert.equal(isMixedCaseAlphanumericMpin(pin), true);
    }

    const stats = db.getStats();
    assert.equal(stats.totalGenerated, 100_000);
    assert.equal(stats.activeCount, 100_000);
    assert.equal(stats.usedCount, 0);
    assert.equal(stats.blockedCount, 0);
    assert.equal(stats.expiredCount, 0);

    const page1 = db.listMpins({ page: 1, limit: 50 });
    assert.equal(page1.total, 100_000);
    assert.equal(page1.items.length, 50);
    assert.equal(page1.totalPages, 2000);
    for (const item of page1.items) {
      assert.match(item.mpin, /^(?=.*\d)(?=.*[A-Z])(?=.*[a-z])[A-Za-z0-9]{6}$/);
    }
    assert.equal(page1.items[0].status, 'Active');
    assert.equal(page1.items[0].totalLoginCount, 0);
    assert.equal(page1.items[0].failedAttempts, 0);
  } finally {
    db.close();
  }
});

test('generateUniqueMpins respects existing set, produces zero duplicates, and mixes digits + upper + lower', () => {
  const existing = new Set(['Ab12Cd', 'xY90zQ', '999999']);
  const generated = generateUniqueMpins(5000, existing);
  assert.equal(generated.length, 5000);
  const uniqueCheck = new Set(generated);
  assert.equal(uniqueCheck.size, 5000);
  for (const code of generated) {
    assert.equal(isMixedCaseAlphanumericMpin(code), true);
  }
  for (const code of existing) {
    assert.equal(uniqueCheck.has(code), false);
  }
});

test('user MPIN verification tracks first/last login, count, device ID, Android/iOS, IP, and status', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(50, { nowIso: '2026-11-23T08:00:00.000Z' });
    const targetMpin = batch.sampleMpins[0];

    // 1. Invalid unknown MPIN
    const bad = db.verifyUserMpin({
      mpin: '000000',
      deviceId: 'DEV-AND-1111',
      deviceType: 'Android',
      loginIp: '203.0.113.10',
      nowIso: '2026-11-23T09:00:00.000Z',
    });
    // Only assert invalid if 000000 wasn't randomly in the 50-item batch
    if (!batch.sampleMpins.includes('000000') && db.getMpinDetail('000000').record === null) {
      assert.equal(bad.ok, false);
      assert.equal(bad.statusCode, 401);
    }

    // 2. First valid login (Android) -> Active becomes Used, firstLoginAt == lastLoginAt
    const first = db.verifyUserMpin({
      mpin: targetMpin,
      deviceId: 'DEV-AND-9988',
      deviceType: 'Android',
      loginIp: '198.51.100.42',
      nowIso: '2026-11-23T10:15:00.000Z',
    });
    assert.equal(first.ok, true);
    assert.equal(first.record?.status, 'Used');
    assert.equal(first.record?.firstLoginAt, '2026-11-23T10:15:00.000Z');
    assert.equal(first.record?.lastLoginAt, '2026-11-23T10:15:00.000Z');
    assert.equal(first.record?.totalLoginCount, 1);
    assert.equal(first.record?.deviceId, 'DEV-AND-9988');
    assert.equal(first.record?.deviceType, 'Android');
    assert.equal(first.record?.loginIp, '198.51.100.42');
    assert.equal(first.record?.failedAttempts, 0);

    // 3. Second valid login (iOS) -> preserves firstLoginAt, updates lastLoginAt and count=2
    const second = db.verifyUserMpin({
      mpin: targetMpin,
      deviceId: 'DEV-IOS-7766',
      deviceType: 'iOS',
      loginIp: '198.51.100.88',
      nowIso: '2026-11-23T12:30:00.000Z',
    });
    assert.equal(second.ok, true);
    assert.equal(second.record?.status, 'Used');
    assert.equal(second.record?.firstLoginAt, '2026-11-23T10:15:00.000Z');
    assert.equal(second.record?.lastLoginAt, '2026-11-23T12:30:00.000Z');
    assert.equal(second.record?.totalLoginCount, 2);
    assert.equal(second.record?.deviceType, 'iOS');
    assert.equal(second.record?.loginIp, '198.51.100.88');

    // 4. Admin blocks MPIN -> further login increments failedAttempts and denies access
    const blocked = db.updateMpinControl(targetMpin, 'block');
    assert.equal(blocked?.status, 'Blocked');

    const denied = db.verifyUserMpin({
      mpin: targetMpin,
      deviceId: 'DEV-IOS-7766',
      deviceType: 'iOS',
      loginIp: '198.51.100.88',
      nowIso: '2026-11-23T13:00:00.000Z',
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.record?.failedAttempts, 1);
    assert.equal(db.checkActiveMpinStatus(targetMpin).allowed, false);

    // 5. Expiry check transitions to Expired and rejects login
    const secondMpin = batch.sampleMpins[1];
    db.updateMpinControl(secondMpin, 'expire');
    const expiredRes = db.verifyUserMpin({
      mpin: secondMpin,
      deviceId: 'DEV-AND-1001',
      deviceType: 'Android',
      loginIp: '192.0.2.5',
    });
    assert.equal(expiredRes.ok, false);
    assert.equal(expiredRes.record?.status, 'Expired');
    assert.equal(expiredRes.record?.failedAttempts, 1);
  } finally {
    db.close();
  }
});

test('single-device lock rejects mismatched device and auto-blocks after 5 failed attempts', () => {
  const db = new MpinDatabase(':memory:');
  try {
    db.setEnforceDeviceLock(true);
    const batch = db.generateBatch(5);
    const pin = batch.sampleMpins[0];

    const first = db.verifyUserMpin({
      mpin: pin,
      deviceId: 'DEV-AND-PRIMARY',
      deviceType: 'Android',
      loginIp: '10.1.1.1',
    });
    assert.equal(first.ok, true);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const mismatch = db.verifyUserMpin({
        mpin: pin,
        deviceId: 'DEV-IOS-OTHER',
        deviceType: 'iOS',
        loginIp: '10.1.1.2',
      });
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.record?.failedAttempts, attempt);
      if (attempt < 5) {
        assert.equal(mismatch.record?.status, 'Used');
      } else {
        assert.equal(mismatch.record?.status, 'Blocked');
      }
    }
  } finally {
    db.close();
  }
});

test('first-run Admin MPIN claim, scrypt verification, env override, and HMAC tokens', () => {
  const db = new MpinDatabase(':memory:');
  try {
    assert.equal(db.getAdminAuthMode(''), 'setup-required');

    const claim1 = db.claimFirstRunAdminMpin('Ad9Km2', '');
    assert.equal(claim1.ok, true);
    assert.equal(db.getAdminAuthMode(''), 'claimed');

    // Second claim attempt is locked
    const claim2 = db.claimFirstRunAdminMpin('Zx12Yq', '');
    assert.equal(claim2.ok, false);

    assert.equal(db.verifyAdminPasscode('Ad9Km2', ''), true);
    assert.equal(db.verifyAdminPasscode('ad9km2', ''), false);
    assert.equal(db.verifyAdminPasscode('000000', ''), false);

    // Environment ADMIN_MPIN overrides claimed credential
    assert.equal(db.getAdminAuthMode('Rl7Xp4'), 'env');
    assert.equal(db.verifyAdminPasscode('Rl7Xp4', 'Rl7Xp4'), true);
    assert.equal(db.verifyAdminPasscode('Ad9Km2', 'Rl7Xp4'), false);

    // Token signing & verification
    const secret = 'test-signing-secret-32-bytes-minimum';
    const token = signAuthToken({ sub: 'admin', role: 'admin' }, secret, 60);
    const verified = verifyAuthToken(token, secret, 'admin');
    assert.equal(verified?.sub, 'admin');
    assert.equal(verifyAuthToken(token, secret, 'user'), null);
    assert.equal(verifyAuthToken(token, 'wrong-secret', 'admin'), null);
  } finally {
    db.close();
  }
});

test('clearMpins removes used/blocked/expired or all MPINs cleanly and supports fresh generation', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(5);
    const [usedPin, blockedPin, expiredPin, activePin1, activePin2] = batch.sampleMpins;

    db.verifyUserMpin({
      mpin: usedPin,
      deviceId: 'DEV-AND-01',
      deviceType: 'Android',
      loginIp: '10.0.0.1',
    });
    db.updateMpinControl(blockedPin, 'block');
    db.updateMpinControl(expiredPin, 'expire');

    let stats = db.getStats();
    assert.equal(stats.totalGenerated, 5);
    assert.equal(stats.activeCount, 2);
    assert.equal(stats.usedCount, 1);
    assert.equal(stats.blockedCount, 1);
    assert.equal(stats.expiredCount, 1);

    // Clear Used, Blocked & Expired only -> preserves the 2 Active MPINs
    const partial = db.clearMpins('used-blocked-expired');
    assert.equal(partial.deletedMpins, 3);
    assert.equal(partial.deletedLogs, 1);
    stats = db.getStats();
    assert.equal(stats.totalGenerated, 2);
    assert.equal(stats.activeCount, 2);
    assert.equal(stats.usedCount, 0);
    assert.equal(stats.blockedCount, 0);
    assert.equal(stats.expiredCount, 0);
    assert.equal(db.checkActiveMpinStatus(activePin1).allowed, true);
    assert.equal(db.checkActiveMpinStatus(activePin2).allowed, true);

    // Clear all remaining registered MPINs
    const full = db.clearMpins('all');
    assert.equal(full.deletedMpins, 2);
    stats = db.getStats();
    assert.equal(stats.totalGenerated, 0);
    assert.equal(stats.activeCount, 0);

    // Fresh generation afterward succeeds with mixed-case alphanumeric MPINs
    const fresh = db.generateBatch(10);
    assert.equal(fresh.generatedCount, 10);
    assert.equal(db.getStats().totalGenerated, 10);
    assert.equal(isMixedCaseAlphanumericMpin(fresh.sampleMpins[0]), true);
  } finally {
    db.close();
  }
});

test('MPIN links permanently with user name & mobile and rejects any other user', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(5);
    const pin = batch.sampleMpins[0];

    // User 1 claims the MPIN
    const user1 = db.verifyUserMpin({
      mpin: pin,
      userName: 'Priya Sharma',
      userMobile: '9812345678',
      userKey: 'user_9812345678',
      deviceId: 'DEV-AND-U1',
      deviceType: 'Android',
      loginIp: '10.0.1.1',
    });
    assert.equal(user1.ok, true);
    assert.equal(user1.record?.status, 'Used');
    assert.equal(user1.record?.boundUserName, 'Priya Sharma');
    assert.equal(user1.record?.boundUserMobile, '9812345678');

    // Another user (different phone & name) tries to use the same MPIN -> rejected (403)
    const user2 = db.verifyUserMpin({
      mpin: pin,
      userName: 'Rahul Das',
      userMobile: '9988776655',
      userKey: 'user_9988776655',
      deviceId: 'DEV-AND-U2',
      deviceType: 'Android',
      loginIp: '10.0.1.2',
    });
    assert.equal(user2.ok, false);
    assert.equal(user2.statusCode, 403);
    assert.match(user2.error ?? '', /linked to another user/i);
    assert.equal(user2.record?.boundUserName, 'Priya Sharma');
    assert.equal(user2.record?.status, 'Used');

    // Different user name using same mobile also rejected
    const imposter = db.verifyUserMpin({
      mpin: pin,
      userName: 'Another Name',
      userMobile: '9812345678',
      userKey: 'user_9812345678',
      deviceId: 'DEV-AND-U3',
      deviceType: 'Android',
      loginIp: '10.0.1.3',
    });
    assert.equal(imposter.ok, false);
    assert.equal(imposter.statusCode, 403);

    // Original user logs back in with same name & mobile -> succeeds
    const user1Again = db.verifyUserMpin({
      mpin: pin,
      userName: 'Priya Sharma',
      userMobile: '9812345678',
      userKey: 'user_9812345678',
      deviceId: 'DEV-AND-U1',
      deviceType: 'Android',
      loginIp: '10.0.1.1',
    });
    assert.equal(user1Again.ok, true);
    assert.equal(user1Again.record?.totalLoginCount, 2);

    // Returning user logs back in with ONLY their MPIN (fresh browser / pending_user) -> succeeds & returns bound identity
    const user1MpinOnly = db.verifyUserMpin({
      mpin: pin,
      userName: '',
      userMobile: '',
      userKey: 'pending_user',
      deviceId: 'DEV-AND-U1',
      deviceType: 'Android',
      loginIp: '10.0.1.1',
    });
    assert.equal(user1MpinOnly.ok, true);
    assert.equal(user1MpinOnly.record?.boundUserName, 'Priya Sharma');
    assert.equal(user1MpinOnly.record?.boundUserMobile, '9812345678');
    assert.equal(user1MpinOnly.record?.totalLoginCount, 3);
  } finally {
    db.close();
  }
});

test('listMpins supports serial-number-wise ascending pagination, #serial lookup, range filtering, and CSV Serial No.', () => {
  const db = new MpinDatabase(':memory:');
  try {
    db.generateBatch(25);

    const p1 = db.listMpins({ sortBy: 'id', sortDir: 'asc', page: 1, limit: 10 });
    assert.equal(p1.total, 25);
    assert.equal(p1.totalPages, 3);
    assert.deepEqual(
      p1.items.map((r) => r.id),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    );

    const p3 = db.listMpins({ sortBy: 'id', sortDir: 'asc', page: 3, limit: 10 });
    assert.deepEqual(
      p3.items.map((r) => r.id),
      [21, 22, 23, 24, 25]
    );

    const exactSerial = db.listMpins({ q: '#17', sortBy: 'id', sortDir: 'asc' });
    assert.equal(exactSerial.total, 1);
    assert.equal(exactSerial.items[0].id, 17);

    const ranged = db.listMpins({
      serialFrom: 12,
      serialTo: 15,
      sortBy: 'id',
      sortDir: 'asc',
    });
    assert.deepEqual(
      ranged.items.map((r) => r.id),
      [12, 13, 14, 15]
    );

    const csv = db.exportCsv();
    const firstLines = csv.split('\n').slice(0, 3);
    assert.equal(firstLines[0].startsWith('Serial No.,MPIN,'), true);
    assert.equal(firstLines[1].startsWith('1,'), true);
    assert.equal(firstLines[2].startsWith('2,'), true);
  } finally {
    db.close();
  }
});

test('saveUserSnapshot, getUserAccount, and resumeVerifiedUserSession persist user data across sessions securely', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(3);
    const pin = batch.sampleMpins[0];

    const login = db.verifyUserMpin({
      mpin: pin,
      userName: 'Ananya Roy',
      userMobile: '9876501234',
      userKey: 'user_9876501234',
      deviceId: 'DEV-AND-AR1',
      deviceType: 'Android',
      loginIp: '10.2.2.2',
    });
    assert.equal(login.ok, true);

    db.saveUserSnapshot({
      userKey: 'user_9876501234',
      userName: 'Ananya Roy',
      userMobile: '9876501234',
      mpin: pin,
      snapshot: {
        profile: { name: 'Ananya Roy', mobile: '9876501234', rWalletBalance: 4250 },
        bookings: [{ id: 'bk-1', title: 'HWH - SDAH' }],
      },
    });

    const loaded = db.getUserAccount('user_9876501234');
    assert.equal(loaded?.userName, 'Ananya Roy');
    assert.equal(loaded?.userMobile, '9876501234');
    assert.equal(loaded?.mpin, pin);
    assert.equal((loaded?.snapshot?.profile as { rWalletBalance?: number })?.rWalletBalance, 4250);

    // Resume succeeds without incrementing totalLoginCount
    const resumed = db.resumeVerifiedUserSession({
      mpin: pin,
      userKey: 'user_9876501234',
      userName: 'Ananya Roy',
      userMobile: '9876501234',
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.record?.totalLoginCount, 1);

    // Resume rejects mismatched user
    const wrongUser = db.resumeVerifiedUserSession({
      mpin: pin,
      userKey: 'user_9999999999',
      userName: 'Other User',
      userMobile: '9999999999',
    });
    assert.equal(wrongUser.ok, false);
    assert.equal(wrongUser.statusCode, 403);
  } finally {
    db.close();
  }
});

test('importCloudMpins restores Firestore MPINs and bound user login claims without overwriting local bindings', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const first = db.importCloudMpins([
      {
        mpin: 'Ab3Xy9',
        batchId: 'CLOUD-B1',
        status: 'Used',
        boundUserName: 'Abhijit Samanta',
        boundUserMobile: '9876543210',
        boundUserKey: 'user_9876543210',
        totalLoginCount: 2,
        deviceId: 'RO-AND-AABBCCDD',
        deviceType: 'Android',
      },
      {
        mpin: 'Cd4Mn2',
        batchId: 'CLOUD-B1',
        status: 'Active',
      },
    ]);
    assert.equal(first.importedCount, 2);

    const restored = db.getMpinDetail('Ab3Xy9').record;
    assert.equal(restored?.status, 'Used');
    assert.equal(restored?.boundUserName, 'Abhijit Samanta');
    assert.equal(restored?.boundUserMobile, '9876543210');
    assert.equal(restored?.totalLoginCount, 2);

    // Returning user can log back in using restored MPIN alone
    const relogin = db.verifyUserMpin({
      mpin: 'Ab3Xy9',
      deviceId: 'RO-AND-AABBCCDD',
      deviceType: 'Android',
      loginIp: '127.0.0.1',
    });
    assert.equal(relogin.ok, true);
    assert.equal(relogin.record?.boundUserName, 'Abhijit Samanta');
    assert.equal(relogin.record?.totalLoginCount, 3);
  } finally {
    db.close();
  }
});

test('listUserAccounts and getMpinDetail expose complete user history by MPIN and unique userKey', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(5);
    const pin = batch.sampleMpins[0];

    const login = db.verifyUserMpin({
      mpin: pin,
      userName: 'Suman Sen',
      userMobile: '9830011223',
      userKey: 'user_9830011223',
      deviceId: 'RO-AND-SUMAN1',
      deviceType: 'Android',
      loginIp: '10.9.9.1',
    });
    assert.equal(login.ok, true);

    db.ensureUserAccountInitialized({
      userKey: 'user_9830011223',
      userName: 'Suman Sen',
      userMobile: '9830011223',
      mpin: pin,
    });

    db.saveUserSnapshot({
      userKey: 'user_9830011223',
      userName: 'Suman Sen',
      userMobile: '9830011223',
      mpin: pin,
      snapshot: {
        profile: { name: 'Suman Sen', mobile: '9830011223', rWalletBalance: 4981 },
        bookings: [
          {
            id: 'bk-99',
            kind: 'unreserved',
            title: 'Sealdah - Dum Dum',
            fromCode: 'SDAH',
            toCode: 'DDJ',
            fare: 20,
            status: 'Confirmed',
            pnrOrUts: 'UTS991122',
            bookingDateLabel: 'Today',
          },
        ],
        walletTransactions: [
          {
            id: 'wt-99',
            title: 'Unreserved · SDAH - DDJ',
            amount: 20,
            type: 'debit',
            date: 'Today',
            refId: 'TX991122',
          },
        ],
        savedPassengers: [{ id: 'p1', name: 'Suman Sen' }],
        complaints: [],
        feedbacks: [],
      },
    });

    const detail = db.getMpinDetail(pin);
    assert.equal(detail.record?.mpin, pin);
    assert.equal(detail.userAccount?.userKey, 'user_9830011223');
    assert.equal(detail.userAccount?.mpin, pin);
    assert.equal(detail.userAccount?.rWalletBalance, 4981);
    assert.equal(detail.userAccount?.bookingsCount, 1);
    assert.equal(detail.userAccount?.walletTransactionsCount, 1);
    assert.equal(detail.userAccount?.recentBookings[0]?.pnrOrUts, 'UTS991122');

    const byPin = db.getUserAccountByMpin(pin);
    assert.equal(byPin?.userKey, 'user_9830011223');

    const listed = db.listUserAccounts({ q: pin });
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].userKey, 'user_9830011223');
    assert.equal(listed.items[0].bookingsCount, 1);
  } finally {
    db.close();
  }
});

test('adminAdjustUserWallet sets/adds wallet balance and blocks non-admin client inflation', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(3);
    const pin = batch.sampleMpins[0];

    const login = db.verifyUserMpin({
      mpin: pin,
      userName: 'Riya Chatterjee',
      userMobile: '9876509876',
      userKey: 'user_9876509876',
      deviceId: 'RO-AND-RIYA1',
      deviceType: 'Android',
      loginIp: '10.0.0.5',
    });
    assert.equal(login.ok, true);

    db.ensureUserAccountInitialized({
      userKey: 'user_9876509876',
      userName: 'Riya Chatterjee',
      userMobile: '9876509876',
      mpin: pin,
    });

    // 1. User spends ₹101 on a ticket (5001 -> 4900) - allowed
    db.saveUserSnapshot({
      userKey: 'user_9876509876',
      userName: 'Riya Chatterjee',
      userMobile: '9876509876',
      mpin: pin,
      snapshot: {
        profile: { name: 'Riya Chatterjee', mobile: '9876509876', rWalletBalance: 4900 },
        bookings: [{ id: 'bk-1', status: 'Confirmed', fare: 101 }],
        walletTransactions: [],
        savedPassengers: [],
        complaints: [],
        feedbacks: [],
      },
    });
    assert.equal(
      (db.getUserAccount('user_9876509876')?.snapshot?.profile as { rWalletBalance?: number })
        ?.rWalletBalance,
      4900
    );

    // 2. Malicious user tries to inflate wallet balance via saveUserSnapshot (4900 -> 99999) -> clamped back to 4900
    db.saveUserSnapshot({
      userKey: 'user_9876509876',
      userName: 'Riya Chatterjee',
      userMobile: '9876509876',
      mpin: pin,
      snapshot: {
        profile: { name: 'Riya Chatterjee', mobile: '9876509876', rWalletBalance: 99999 },
        bookings: [{ id: 'bk-1', status: 'Confirmed', fare: 101 }],
        walletTransactions: [],
        savedPassengers: [],
        complaints: [],
        feedbacks: [],
      },
    });
    assert.equal(
      (db.getUserAccount('user_9876509876')?.snapshot?.profile as { rWalletBalance?: number })
        ?.rWalletBalance,
      4900
    );

    // 3. Legitimate ticket cancellation refund (4900 -> 5001) - allowed
    db.saveUserSnapshot({
      userKey: 'user_9876509876',
      userName: 'Riya Chatterjee',
      userMobile: '9876509876',
      mpin: pin,
      snapshot: {
        profile: { name: 'Riya Chatterjee', mobile: '9876509876', rWalletBalance: 5001 },
        bookings: [{ id: 'bk-1', status: 'Cancelled', fare: 101, refundAmount: 101 }],
        walletTransactions: [],
        savedPassengers: [],
        complaints: [],
        feedbacks: [],
      },
    });
    assert.equal(
      (db.getUserAccount('user_9876509876')?.snapshot?.profile as { rWalletBalance?: number })
        ?.rWalletBalance,
      5001
    );

    // 4. Admin adds ₹2,500 -> balance becomes ₹7,501 and records Admin transaction
    const addRes = db.adminAdjustUserWallet({
      userKey: 'user_9876509876',
      mode: 'add',
      amount: 2500,
      note: 'Promotional Admin Credit',
    });
    assert.equal(addRes.ok, true);
    assert.equal(addRes.previousBalance, 5001);
    assert.equal(addRes.newBalance, 7501);
    assert.equal(addRes.userAccount?.rWalletBalance, 7501);
    assert.equal(addRes.userAccount?.recentWalletTransactions[0]?.title, 'Promotional Admin Credit');
    assert.equal(addRes.userAccount?.recentWalletTransactions[0]?.type, 'credit');

    // 5. Admin sets exact balance to ₹12,000 -> records Admin update
    const setRes = db.adminAdjustUserWallet({
      userKey: 'user_9876509876',
      mode: 'set',
      amount: 12000,
    });
    assert.equal(setRes.ok, true);
    assert.equal(setRes.previousBalance, 7501);
    assert.equal(setRes.newBalance, 12000);

    // 6. Invalid amount or missing user rejected cleanly
    const badAdd = db.adminAdjustUserWallet({
      userKey: 'user_9876509876',
      mode: 'add',
      amount: 0,
    });
    assert.equal(badAdd.ok, false);
    assert.equal(badAdd.statusCode, 400);

    const missingUser = db.adminAdjustUserWallet({
      userKey: 'non_existent_user',
      mode: 'set',
      amount: 1000,
    });
    assert.equal(missingUser.ok, false);
    assert.equal(missingUser.statusCode, 404);

    // 7. Pure helper sanity check on brand-new snapshot inflation
    const clampedNew = enforceUserSnapshotWalletPolicy(null, {
      profile: { name: 'Hack', rWalletBalance: 88888 },
    });
    assert.equal((clampedNew.profile as { rWalletBalance?: number }).rWalletBalance, 5001);
  } finally {
    db.close();
  }
});

test('saveUserSnapshot with baseWalletBalance preserves intervening Admin wallet updates and blocks inflation', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(3);
    const pin = batch.sampleMpins[0];

    const login = db.verifyUserMpin({
      mpin: pin,
      userName: 'Kabir Sen',
      userMobile: '9876501122',
      userKey: 'user_9876501122',
      deviceId: 'RO-AND-KABIR1',
      deviceType: 'Android',
      loginIp: '10.0.0.8',
    });
    assert.equal(login.ok, true);

    db.ensureUserAccountInitialized({
      userKey: 'user_9876501122',
      userName: 'Kabir Sen',
      userMobile: '9876501122',
      mpin: pin,
    });

    // Admin updates user wallet from default 5001 -> 10000 while user still had 5001 cached locally
    const adminRes = db.adminAdjustUserWallet({
      userKey: 'user_9876501122',
      mode: 'set',
      amount: 10000,
      note: 'Admin Bonus Credit',
    });
    assert.equal(adminRes.ok, true);
    assert.equal(adminRes.newBalance, 10000);

    // Case A: Stale client reloads and sends old cached balance 5001 with baseWalletBalance: 5001 (delta 0)
    // Server must preserve Admin's 10000 balance AND keep Admin Adjustment passbook transaction
    const staleSync = db.saveUserSnapshot({
      userKey: 'user_9876501122',
      userName: 'Kabir Sen',
      userMobile: '9876501122',
      mpin: pin,
      baseWalletBalance: 5001,
      snapshot: {
        profile: { name: 'Kabir Sen', mobile: '9876501122', rWalletBalance: 5001 },
        bookings: [],
        walletTransactions: [],
        savedPassengers: [],
        complaints: [],
        feedbacks: [],
      },
    });
    assert.equal(
      (staleSync.snapshot.profile as { rWalletBalance?: number })?.rWalletBalance,
      10000
    );
    assert.equal(
      Array.isArray(staleSync.snapshot.walletTransactions) &&
        staleSync.snapshot.walletTransactions.some(
          (tx) =>
            tx &&
            typeof tx === 'object' &&
            (tx as { category?: string }).category === 'Admin Adjustment'
        ),
      true
    );

    // Case B: User with stale baseWalletBalance: 5001 spends ₹100 (sends 4901) -> server applies -100 to 10000 = 9900
    const spendSync = db.saveUserSnapshot({
      userKey: 'user_9876501122',
      userName: 'Kabir Sen',
      userMobile: '9876501122',
      mpin: pin,
      baseWalletBalance: 5001,
      snapshot: {
        profile: { name: 'Kabir Sen', mobile: '9876501122', rWalletBalance: 4901 },
        bookings: [{ id: 'bk-spend-1', status: 'Confirmed', fare: 100 }],
        walletTransactions: [
          { id: 'wt-spend-1', title: 'Ticket Purchase', amount: 100, type: 'debit' },
        ],
        savedPassengers: [],
        complaints: [],
        feedbacks: [],
      },
    });
    assert.equal(
      (spendSync.snapshot.profile as { rWalletBalance?: number })?.rWalletBalance,
      9900
    );

    // Case C: Malicious client sends baseWalletBalance: 0 and rWalletBalance: 50000 -> delta clamped to 0 -> stays 9900
    const hackSync = db.saveUserSnapshot({
      userKey: 'user_9876501122',
      userName: 'Kabir Sen',
      userMobile: '9876501122',
      mpin: pin,
      baseWalletBalance: 0,
      snapshot: {
        profile: { name: 'Kabir Sen', mobile: '9876501122', rWalletBalance: 50000 },
        bookings: [{ id: 'bk-spend-1', status: 'Confirmed', fare: 100 }],
        walletTransactions: [],
        savedPassengers: [],
        complaints: [],
        feedbacks: [],
      },
    });
    assert.equal(
      (hackSync.snapshot.profile as { rWalletBalance?: number })?.rWalletBalance,
      9900
    );
  } finally {
    db.close();
  }
});

test('SQLite file persistence preserves MPINs, admin PIN, blocked states, logs, and user wallets across close and reopen', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'railone-mpin-persist-'));
  const dbFile = path.join(tmpDir, 'railone_mpin.db');
  try {
    const db1 = new MpinDatabase(dbFile);
    let activePin = '';
    let blockedPin = '';
    try {
      const claim = db1.claimFirstRunAdminMpin('Ad9Km2', '');
      assert.equal(claim.ok, true);
      const batch = db1.generateBatch(25, { nowIso: '2026-12-01T10:00:00.000Z' });
      assert.equal(batch.generatedCount, 25);
      activePin = batch.sampleMpins[0];
      blockedPin = batch.sampleMpins[1];

      const verifyRes = db1.verifyUserMpin({
        mpin: activePin,
        deviceId: 'DEV-AND-PERSIST-1',
        deviceType: 'Android',
        loginIp: '127.0.0.1',
        userName: 'Suman Das',
        userMobile: '9876500099',
        userKey: 'user_9876500099',
        nowIso: '2026-12-01T10:05:00.000Z',
      });
      assert.equal(verifyRes.ok, true);

      db1.ensureUserAccountInitialized({
        userKey: 'user_9876500099',
        userName: 'Suman Das',
        userMobile: '9876500099',
        mpin: activePin,
      });
      db1.adminAdjustUserWallet({
        userKey: 'user_9876500099',
        mpin: activePin,
        mode: 'set',
        amount: 8500,
      });
      db1.updateMpinControl(blockedPin, 'block');
    } finally {
      db1.close();
    }

    // Reopen fresh instance pointing at the same SQLite database file
    const db2 = new MpinDatabase(dbFile);
    try {
      assert.equal(db2.getAdminAuthMode(''), 'claimed');
      assert.equal(db2.verifyAdminPasscode('Ad9Km2', ''), true);

      const stats = db2.getStats();
      assert.equal(stats.totalGenerated, 25);
      assert.equal(stats.usedCount, 1);
      assert.equal(stats.blockedCount, 1);
      assert.equal(stats.activeCount, 23);

      const activeDetail = db2.getMpinDetail(activePin);
      assert.equal(activeDetail.record?.status, 'Used');
      assert.equal(activeDetail.record?.boundUserName, 'Suman Das');
      assert.equal(activeDetail.userAccount?.rWalletBalance, 8500);
      assert.equal(activeDetail.logs.length, 1);

      const blockedDetail = db2.getMpinDetail(blockedPin);
      assert.equal(blockedDetail.record?.status, 'Blocked');
    } finally {
      db2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('exportCompactPool exports all generated MPINs in serial order and clearMpins("all") records clearedAllAt timestamp', () => {
  const db = new MpinDatabase(':memory:');
  try {
    assert.equal(db.getClearedAllAt(), null);

    const batch = db.generateBatch(50, { nowIso: '2026-12-01T11:00:00.000Z' });
    const pin = batch.sampleMpins[0];
    db.verifyUserMpin({
      mpin: pin,
      userName: 'Test Traveller',
      userMobile: '9876543211',
      userKey: 'user_9876543211',
      deviceId: 'DEV-EXPORT-1',
      deviceType: 'Android',
      loginIp: '127.0.0.1',
    });

    const exported = db.exportCompactPool();
    assert.equal(exported.length, 50);
    assert.equal(exported[0].serialNumber, 1);
    assert.equal(exported[49].serialNumber, 50);
    assert.equal(exported[0].mpin, pin);
    assert.equal(exported[0].status, 'Used');
    assert.equal(exported[0].boundUserKey, 'user_9876543211');
    assert.equal(exported[1].status, 'Active');

    // Partial clear does not set clearedAllAt
    db.clearMpins('used-blocked-expired');
    assert.equal(db.getClearedAllAt(), null);

    // Full clear records an ISO timestamp
    db.clearMpins('all');
    const clearedAt = db.getClearedAllAt();
    assert.equal(typeof clearedAt, 'string');
    assert.equal(Number.isFinite(Date.parse(clearedAt ?? '')), true);
  } finally {
    db.close();
  }
});

test('adminAdjustUserWallet stamps adminWalletUpdatedAt and strips spoofed client timestamps', () => {
  const db = new MpinDatabase(':memory:');
  try {
    const batch = db.generateBatch(2);
    const pin = batch.sampleMpins[0];
    db.verifyUserMpin({
      mpin: pin,
      userName: 'test1',
      userMobile: '9988776655',
      userKey: 'user_9988776655',
      deviceId: 'DEV-WAL-1',
      deviceType: 'Android',
      loginIp: '127.0.0.1',
    });
    db.ensureUserAccountInitialized({
      userKey: 'user_9988776655',
      userName: 'test1',
      userMobile: '9988776655',
      mpin: pin,
    });

    // Non-admin client cannot forge adminWalletUpdatedAt
    const spoofed = db.saveUserSnapshot({
      userKey: 'user_9988776655',
      userName: 'test1',
      userMobile: '9988776655',
      mpin: pin,
      snapshot: {
        profile: {
          name: 'test1',
          mobile: '9988776655',
          rWalletBalance: 4962.2,
          adminWalletUpdatedAt: '2099-01-01T00:00:00.000Z',
        },
        bookings: [],
        walletTransactions: [],
        savedPassengers: [],
        complaints: [],
        feedbacks: [],
      },
    });
    assert.equal(
      (spoofed.snapshot.profile as { adminWalletUpdatedAt?: string }).adminWalletUpdatedAt,
      undefined
    );

    const adjIso = '2026-12-01T17:23:01.000Z';
    const adj = db.adminAdjustUserWallet({
      userKey: 'user_9988776655',
      mode: 'add',
      amount: 2100,
      nowIso: adjIso,
      txId: 'wt-adm-1796145781000-test',
    });
    assert.equal(adj.ok, true);
    assert.equal(adj.newBalance, 7062.2);
    assert.equal(adj.adminWalletUpdatedAt, adjIso);
    assert.equal(adj.txId, 'wt-adm-1796145781000-test');

    // Subsequent stale client save must preserve Admin balance AND Admin timestamp
    const afterClientSave = db.saveUserSnapshot({
      userKey: 'user_9988776655',
      userName: 'test1',
      userMobile: '9988776655',
      mpin: pin,
      baseWalletBalance: 4962.2,
      snapshot: {
        profile: {
          name: 'test1',
          mobile: '9988776655',
          rWalletBalance: 4962.2,
        },
        bookings: [],
        walletTransactions: [],
        savedPassengers: [],
        complaints: [],
        feedbacks: [],
      },
    });
    const prof = afterClientSave.snapshot.profile as {
      rWalletBalance?: number;
      adminWalletUpdatedAt?: string;
    };
    assert.equal(prof.rWalletBalance, 7062.2);
    assert.equal(prof.adminWalletUpdatedAt, adjIso);
  } finally {
    db.close();
  }
});




