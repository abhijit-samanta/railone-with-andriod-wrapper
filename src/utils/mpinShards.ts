// Pure, dependency-free utilities for sharded 1-Lakh MPIN storage,
// deterministic SHA-256 lookup buckets, and safe session-status evaluation.

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const TEXT_ENCODER = new TextEncoder();
const WORKSPACE_W = new Uint32Array(64);

/**
 * Standard FIPS 180-4 SHA-256 hex digest (lowercase 64 chars).
 * Synchronous so 1,00,000 MPINs can be hashed cleanly in ~300ms.
 */
export function sha256Hex(input: string): string {
  const bytes = TEXT_ENCODER.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      WORKSPACE_W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = WORKSPACE_W[i - 15];
      const w2 = WORKSPACE_W[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      WORKSPACE_W[i] = (WORKSPACE_W[i - 16] + s0 + WORKSPACE_W[i - 7] + s1) | 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + WORKSPACE_W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => (v >>> 0).toString(16).padStart(8, '0'))
    .join('');
}

export interface CompactMpinPoolEntry {
  mpin: string;
  serialNumber: number;
  batchId: string;
  generatedAt: string;
  expiresAt: string;
  deviceLocked: boolean;
}

export interface PackedMpinShard {
  shardId: string;
  batchId: string;
  entries: string[];
  entryCount: number;
}

export interface BucketMpinMeta {
  serialNumber: number;
  batchId: string;
  expiresAt: string;
  deviceLocked: boolean;
}

export const MPIN_SHARD_SIZE = 1000;

export function getMpinHashKey(mpin: string): string {
  return sha256Hex(mpin.trim()).slice(0, 20);
}

export function getMpinBucketId(mpin: string): string {
  return getMpinHashKey(mpin).slice(0, 2);
}

export function buildUserIdentityHash(userName: string, userMobile: string): string {
  const cleanName = userName.trim().replace(/\s+/g, ' ').toLowerCase();
  const cleanMobile = userMobile.replace(/\D/g, '').slice(0, 15);
  if (!cleanName || !/^\d{10}$/.test(cleanMobile)) {
    return '';
  }
  return sha256Hex(`${cleanName}|${cleanMobile}`);
}

function sanitizePipeField(raw: string, maxLen: number): string {
  return raw.replace(/\|/g, '_').trim().slice(0, maxLen);
}

export function encodeShardEntry(entry: CompactMpinPoolEntry): string {
  const cleanMpin = entry.mpin.trim();
  const serial = Math.max(1, Math.floor(entry.serialNumber));
  const batch = sanitizePipeField(entry.batchId || 'BATCH', 64) || 'BATCH';
  const gen = sanitizePipeField(entry.generatedAt || '', 40);
  const exp = sanitizePipeField(entry.expiresAt || '', 40);
  const lockFlag = entry.deviceLocked ? '1' : '0';
  return `${cleanMpin}|${serial}|${batch}|${gen}|${exp}|${lockFlag}`;
}

export function decodeShardEntry(raw: string): CompactMpinPoolEntry | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('|');
  if (parts.length < 6) return null;
  const mpin = parts[0]?.trim() || '';
  if (!/^[A-Za-z0-9]{6}$/.test(mpin)) return null;
  const serialNumber = Number.parseInt(parts[1] || '', 10);
  if (!Number.isInteger(serialNumber) || serialNumber < 1) return null;
  return {
    mpin,
    serialNumber,
    batchId: parts[2] || 'BATCH',
    generatedAt: parts[3] || '',
    expiresAt: parts[4] || '',
    deviceLocked: parts[5] === '1',
  };
}

export function buildMpinShards(
  entries: CompactMpinPoolEntry[],
  startingShardIndex = 0,
  chunkSize = MPIN_SHARD_SIZE
): PackedMpinShard[] {
  const safeChunk = Math.max(1, Math.min(MPIN_SHARD_SIZE, Math.floor(chunkSize)));
  const shards: PackedMpinShard[] = [];
  for (let i = 0; i < entries.length; i += safeChunk) {
    const slice = entries.slice(i, i + safeChunk);
    const shardNum = startingShardIndex + shards.length;
    const shardId = `shard_${String(shardNum).padStart(4, '0')}`;
    shards.push({
      shardId,
      batchId: sanitizePipeField(slice[0]?.batchId || 'BATCH', 64) || 'BATCH',
      entries: slice.map(encodeShardEntry),
      entryCount: slice.length,
    });
  }
  return shards;
}

export function encodeBucketTokenValue(meta: BucketMpinMeta): string {
  const serial = Math.max(1, Math.floor(meta.serialNumber));
  const batch = sanitizePipeField(meta.batchId || 'BATCH', 64) || 'BATCH';
  const exp = sanitizePipeField(meta.expiresAt || '', 40);
  const lockFlag = meta.deviceLocked ? '1' : '0';
  return `${serial}|${batch}|${exp}|${lockFlag}`;
}

export function decodeBucketTokenValue(raw: unknown): BucketMpinMeta | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('|');
  if (parts.length < 4) return null;
  const serialNumber = Number.parseInt(parts[0] || '', 10);
  if (!Number.isInteger(serialNumber) || serialNumber < 1) return null;
  return {
    serialNumber,
    batchId: parts[1] || 'BATCH',
    expiresAt: parts[2] || '',
    deviceLocked: parts[3] === '1',
  };
}

export function buildMpinBucketPatches(
  entries: CompactMpinPoolEntry[]
): Record<string, Record<string, string>> {
  const byBucket: Record<string, Record<string, string>> = {};
  for (const entry of entries) {
    const hashKey = getMpinHashKey(entry.mpin);
    const bucketId = hashKey.slice(0, 2);
    if (!byBucket[bucketId]) {
      byBucket[bucketId] = {};
    }
    byBucket[bucketId][hashKey] = encodeBucketTokenValue({
      serialNumber: entry.serialNumber,
      batchId: entry.batchId,
      expiresAt: entry.expiresAt,
      deviceLocked: entry.deviceLocked,
    });
  }
  return byBucket;
}

export function shouldForceLogoutFromStatusCheck(params: {
  serverStatus: 'Allowed' | 'Blocked' | 'Expired' | 'Missing' | 'Unavailable';
  cloudStatus: 'Active' | 'Used' | 'Blocked' | 'Expired' | 'Missing' | 'Skip';
  explicitlyClearedInCloud?: boolean;
}): 'allow' | 'logout-blocked' | 'logout-expired' | 'logout-cleared' {
  const { serverStatus, cloudStatus, explicitlyClearedInCloud = false } = params;

  if (cloudStatus === 'Blocked' || serverStatus === 'Blocked') {
    return 'logout-blocked';
  }
  if (cloudStatus === 'Expired' || serverStatus === 'Expired') {
    return 'logout-expired';
  }
  if (explicitlyClearedInCloud && cloudStatus === 'Missing' && serverStatus !== 'Allowed') {
    return 'logout-cleared';
  }
  // Never wipe a user's lifetime MPIN simply because ephemeral server SQLite restarted ('Missing')
  // or Firestore auth/quota returned 'Skip' / transient miss.
  return 'allow';
}
