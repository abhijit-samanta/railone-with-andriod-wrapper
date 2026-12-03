import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildMpinBucketPatches,
  buildMpinShards,
  buildUserIdentityHash,
  decodeBucketTokenValue,
  decodeShardEntry,
  encodeBucketTokenValue,
  encodeShardEntry,
  getMpinBucketId,
  getMpinHashKey,
  MPIN_SHARD_SIZE,
  sha256Hex,
  shouldForceLogoutFromStatusCheck,
} from './mpinShards';

test('sha256Hex matches Node native crypto sha256 exactly across sample MPINs', () => {
  const inputs = ['', 'Ab3Xy9', '98Zz0a', 'Priya Sharma|9812345678', 'RailOne-1L-Test'];
  for (const input of inputs) {
    const expected = crypto.createHash('sha256').update(input, 'utf8').digest('hex');
    assert.equal(sha256Hex(input), expected);
  }
});

test('1,00,000 MPINs pack cleanly into <=100 shards and <=256 hash buckets without collisions or quota bloat', () => {
  const total = 100_000;
  const entries = Array.from({ length: total }, (_, idx) => {
    const serial = idx + 1;
    const code = `A${serial.toString(36).toUpperCase().padStart(5, '0')}`;
    return {
      mpin: code,
      serialNumber: serial,
      batchId: 'BATCH-1LAKH',
      generatedAt: '2026-12-01T10:00:00.000Z',
      expiresAt: '',
      deviceLocked: true,
    };
  });

  const shards = buildMpinShards(entries, 0, MPIN_SHARD_SIZE);
  assert.equal(shards.length, 100);
  assert.equal(shards[0].shardId, 'shard_0000');
  assert.equal(shards[0].entryCount, 1000);
  assert.equal(shards[99].shardId, 'shard_0099');
  assert.equal(shards[99].entryCount, 1000);

  const decodedFirst = decodeShardEntry(shards[0].entries[0]);
  const decodedLast = decodeShardEntry(shards[99].entries[999]);
  assert.equal(decodedFirst?.mpin, entries[0].mpin);
  assert.equal(decodedFirst?.serialNumber, 1);
  assert.equal(decodedFirst?.deviceLocked, true);
  assert.equal(decodedLast?.mpin, entries[99_999].mpin);
  assert.equal(decodedLast?.serialNumber, 100_000);

  const buckets = buildMpinBucketPatches(entries);
  const bucketIds = Object.keys(buckets);
  assert.ok(bucketIds.length <= 256);
  assert.ok(bucketIds.length >= 250);

  let hashCount = 0;
  for (const id of bucketIds) {
    assert.match(id, /^[0-9a-f]{2}$/);
    hashCount += Object.keys(buckets[id]).length;
  }
  assert.equal(hashCount, total);

  // Verify O(1) lookup for serial #99,999
  const targetPin = entries[99_998].mpin;
  const bucketId = getMpinBucketId(targetPin);
  const hashKey = getMpinHashKey(targetPin);
  const rawToken = buckets[bucketId]?.[hashKey];
  assert.ok(rawToken);
  const decodedMeta = decodeBucketTokenValue(rawToken);
  assert.equal(decodedMeta?.serialNumber, 99_999);
  assert.equal(decodedMeta?.batchId, 'BATCH-1LAKH');
  assert.equal(decodedMeta?.deviceLocked, true);
});

test('shard & bucket codecs round-trip cleanly and sanitize stray pipe delimiters', () => {
  const encoded = encodeShardEntry({
    mpin: 'Xy9Km2',
    serialNumber: 42,
    batchId: 'B|1',
    generatedAt: '2026-12-01T10:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    deviceLocked: false,
  });
  const decoded = decodeShardEntry(encoded);
  assert.deepEqual(decoded, {
    mpin: 'Xy9Km2',
    serialNumber: 42,
    batchId: 'B_1',
    generatedAt: '2026-12-01T10:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    deviceLocked: false,
  });

  const tok = encodeBucketTokenValue({
    serialNumber: 42,
    batchId: 'B_1',
    expiresAt: '',
    deviceLocked: false,
  });
  assert.equal(tok, '42|B_1||0');
  assert.deepEqual(decodeBucketTokenValue(tok), {
    serialNumber: 42,
    batchId: 'B_1',
    expiresAt: '',
    deviceLocked: false,
  });
});

test('buildUserIdentityHash normalizes whitespace/case and rejects incomplete identity', () => {
  assert.equal(buildUserIdentityHash('', '9812345678'), '');
  assert.equal(buildUserIdentityHash('Priya', '12345'), '');
  const h1 = buildUserIdentityHash('  Priya   Sharma ', '9812345678');
  const h2 = buildUserIdentityHash('priya sharma', '+91 9812345678'.slice(-10));
  assert.equal(h1.length, 64);
  assert.equal(h1, h2);
});

test('shouldForceLogoutFromStatusCheck never wipes active lifetime users on ephemeral server restarts', () => {
  // Server restarted empty ('Missing') while cloud auth failed/skipped ('Skip') -> MUST NOT logout or wipe MPIN
  assert.equal(
    shouldForceLogoutFromStatusCheck({
      serverStatus: 'Missing',
      cloudStatus: 'Skip',
    }),
    'allow'
  );

  // Server restarted empty ('Missing') and cloud shard hasn't been touched ('Missing') without explicit Admin clear -> stay logged in
  assert.equal(
    shouldForceLogoutFromStatusCheck({
      serverStatus: 'Missing',
      cloudStatus: 'Missing',
      explicitlyClearedInCloud: false,
    }),
    'allow'
  );

  // Explicit Admin Clear All + confirmed missing -> logout cleanly
  assert.equal(
    shouldForceLogoutFromStatusCheck({
      serverStatus: 'Missing',
      cloudStatus: 'Missing',
      explicitlyClearedInCloud: true,
    }),
    'logout-cleared'
  );

  // Blocked or Expired always enforces lockout
  assert.equal(
    shouldForceLogoutFromStatusCheck({
      serverStatus: 'Allowed',
      cloudStatus: 'Blocked',
    }),
    'logout-blocked'
  );
  assert.equal(
    shouldForceLogoutFromStatusCheck({
      serverStatus: 'Expired',
      cloudStatus: 'Skip',
    }),
    'logout-expired'
  );
});
