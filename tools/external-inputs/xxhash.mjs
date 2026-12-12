// XXH32 and XXH3-128 (xxHash v0.8.x, seed = 0) for Inno Setup 6.4.2-xxhash installers: XXH32 checks the offset table and the 4096-byte block chunks, and XXH3-128
// (stored as two little-endian 64-bit words: low64 then high64) checks each extracted file against its file location record.
const PRIME32_1 = 2654435761;
const PRIME32_2 = 2246822519;
const PRIME32_3 = 3266489917;
const PRIME32_4 = 668265263;
const PRIME32_5 = 374761393;

const rotl32 = (x, r) => ((x << r) | (x >>> (32 - r))) >>> 0;
const bswap32 = (x) => (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | ((x >>> 24) & 0xff)) >>> 0;

/** 32-bit XXH32 digest (unsigned 32-bit integer) */
export function xxh32(buf, seed = 0) {
  let h32;
  let p = 0;
  const len = buf.length;
  if (len >= 16) {
    let v1 = (seed + PRIME32_1 + PRIME32_2) >>> 0;
    let v2 = (seed + PRIME32_2) >>> 0;
    let v3 = seed >>> 0;
    let v4 = (seed - PRIME32_1) >>> 0;
    const limit = len - 16;
    while (p <= limit) {
      v1 = Math.imul(rotl32((v1 + Math.imul(buf.readUInt32LE(p), PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;
      v2 = Math.imul(rotl32((v2 + Math.imul(buf.readUInt32LE(p + 4), PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;
      v3 = Math.imul(rotl32((v3 + Math.imul(buf.readUInt32LE(p + 8), PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;
      v4 = Math.imul(rotl32((v4 + Math.imul(buf.readUInt32LE(p + 12), PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;
      p += 16;
    }
    h32 = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
  } else {
    h32 = (seed + PRIME32_5) >>> 0;
  }
  h32 = (h32 + len) >>> 0;
  while (p + 4 <= len) {
    h32 = Math.imul(rotl32((h32 + Math.imul(buf.readUInt32LE(p), PRIME32_3)) >>> 0, 17), PRIME32_4) >>> 0;
    p += 4;
  }
  while (p < len) {
    h32 = Math.imul(rotl32((h32 + Math.imul(buf[p], PRIME32_5)) >>> 0, 11), PRIME32_1) >>> 0;
    p++;
  }
  h32 ^= h32 >>> 15;
  h32 = Math.imul(h32, PRIME32_2) >>> 0;
  h32 ^= h32 >>> 13;
  h32 = Math.imul(h32, PRIME32_3) >>> 0;
  h32 ^= h32 >>> 16;
  return h32 >>> 0;
}

const SECRET = Buffer.from([
  0xb8, 0xfe, 0x6c, 0x39, 0x23, 0xa4, 0x4b, 0xbe, 0x7c, 0x01, 0x81, 0x2c, 0xf7, 0x21, 0xad, 0x1c,
  0xde, 0xd4, 0x6d, 0xe9, 0x83, 0x90, 0x97, 0xdb, 0x72, 0x40, 0xa4, 0xa4, 0xb7, 0xb3, 0x67, 0x1f,
  0xcb, 0x79, 0xe6, 0x4e, 0xcc, 0xc0, 0xe5, 0x78, 0x82, 0x5a, 0xd0, 0x7d, 0xcc, 0xff, 0x72, 0x21,
  0xb8, 0x08, 0x46, 0x74, 0xf7, 0x43, 0x24, 0x8e, 0xe0, 0x35, 0x90, 0xe6, 0x81, 0x3a, 0x26, 0x4c,
  0x3c, 0x28, 0x52, 0xbb, 0x91, 0xc3, 0x00, 0xcb, 0x88, 0xd0, 0x65, 0x8b, 0x1b, 0x53, 0x2e, 0xa3,
  0x71, 0x64, 0x48, 0x97, 0xa2, 0x0d, 0xf9, 0x4e, 0x38, 0x19, 0xef, 0x46, 0xa9, 0xde, 0xac, 0xd8,
  0xa8, 0xfa, 0x76, 0x3f, 0xe3, 0x9c, 0x34, 0x3f, 0xf9, 0xdc, 0xbb, 0xc7, 0xc7, 0x0b, 0x4f, 0x1d,
  0x8a, 0x51, 0xe0, 0x4b, 0xcd, 0xb4, 0x59, 0x31, 0xc8, 0x9f, 0x7e, 0xc9, 0xd9, 0x78, 0x73, 0x64,
  0xea, 0xc5, 0xac, 0x83, 0x34, 0xd3, 0xeb, 0xc3, 0xc5, 0x81, 0xa0, 0xff, 0xfa, 0x13, 0x63, 0xeb,
  0x17, 0x0d, 0xdd, 0x51, 0xb7, 0xf0, 0xda, 0x49, 0xd3, 0x16, 0x55, 0x26, 0x29, 0xd4, 0x68, 0x9e,
  0x2b, 0x16, 0xbe, 0x58, 0x7d, 0x47, 0xa1, 0xfc, 0x8f, 0xf8, 0xb8, 0xd1, 0x7a, 0xd0, 0x31, 0xce,
  0x45, 0xcb, 0x3a, 0x8f, 0x95, 0x16, 0x04, 0x28, 0xaf, 0xd7, 0xfb, 0xca, 0xbb, 0x4b, 0x40, 0x7e,
]);

const M64 = (1n << 64n) - 1n;
const M32 = (1n << 32n) - 1n;
const P32_1 = 0x9e3779b1n;
const P32_2 = 0x85ebca77n;
const P32_3 = 0xc2b2ae3dn;
const P64_1 = 0x9e3779b185ebca87n;
const P64_2 = 0xc2b2ae3d27d4eb4fn;
const P64_3 = 0x165667b19e3779f9n;
const P64_4 = 0x85ebca77c2b2ae63n;
const P64_5 = 0x27d4eb2f165667c5n;
const P_MX1 = 0x165667919e3779f9n;
const P_MX2 = 0x9fb21c651e98df25n;

const u64 = (x) => x & M64;
const bswap64 = (x) => {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64LE(x, 0);
  return b.readBigUInt64BE(0);
};
const avx64 = (h) => {
  h ^= h >> 33n;
  h = u64(h * P64_2);
  h ^= h >> 29n;
  h = u64(h * P64_3);
  return h ^ (h >> 32n);
};
const avx = (h) => {
  h ^= h >> 37n;
  h = u64(h * P_MX1);
  return h ^ (h >> 32n);
};
const mul128 = (a, b) => {
  const p = a * b;
  return [p & M64, (p >> 64n) & M64];
};
const mul128Fold = (a, b) => {
  const [lo, hi] = mul128(a, b);
  return lo ^ hi;
};
const mix16B = (b, off, sOff) => mul128Fold(b.readBigUInt64LE(off) ^ SECRET.readBigUInt64LE(sOff), b.readBigUInt64LE(off + 8) ^ SECRET.readBigUInt64LE(sOff + 8));
const mix32B = (acc, b, o1, o2, sOff) => {
  let [lo, hi] = acc;
  lo = u64(lo + mix16B(b, o1, sOff));
  lo ^= u64(b.readBigUInt64LE(o2) + b.readBigUInt64LE(o2 + 8));
  hi = u64(hi + mix16B(b, o2, sOff + 16));
  hi ^= u64(b.readBigUInt64LE(o1) + b.readBigUInt64LE(o1 + 8));
  return [lo, hi];
};

/** 128-bit XXH3 digest (seed = 0), as { lo, hi } 64-bit unsigned BigInts */
export function xxh3_128(buf) {
  const len = buf.length;
  if (len === 0) {
    return {
      lo: avx64(SECRET.readBigUInt64LE(64) ^ SECRET.readBigUInt64LE(72)),
      hi: avx64(SECRET.readBigUInt64LE(80) ^ SECRET.readBigUInt64LE(88)),
    };
  }
  if (len <= 3) {
    const combL = ((buf[0] << 16) | (buf[len >> 1] << 24) | buf[len - 1] | (len << 8)) >>> 0;
    const combH = rotl32(bswap32(combL), 13);
    const bfL = BigInt((SECRET.readUInt32LE(0) ^ SECRET.readUInt32LE(4)) >>> 0);
    const bfH = BigInt((SECRET.readUInt32LE(8) ^ SECRET.readUInt32LE(12)) >>> 0);
    return { lo: avx64(BigInt(combL) ^ bfL), hi: avx64(BigInt(combH) ^ bfH) };
  }
  if (len <= 8) {
    const inL = BigInt(buf.readUInt32LE(0));
    const inH = BigInt(buf.readUInt32LE(len - 4));
    const bf = SECRET.readBigUInt64LE(16) ^ SECRET.readBigUInt64LE(24);
    let [mLo, mHi] = mul128((inL + (inH << 32n)) ^ bf, u64(P64_1 + BigInt(len << 2)));
    mHi = u64(mHi + (mLo << 1n));
    mLo ^= mHi >> 3n;
    mLo ^= mLo >> 35n;
    mLo = u64(mLo * P_MX2);
    mLo ^= mLo >> 28n;
    return { lo: mLo, hi: avx(mHi) };
  }
  if (len <= 16) {
    const bfL = SECRET.readBigUInt64LE(32) ^ SECRET.readBigUInt64LE(40);
    const bfH = SECRET.readBigUInt64LE(48) ^ SECRET.readBigUInt64LE(56);
    const inL = buf.readBigUInt64LE(0);
    const inH = buf.readBigUInt64LE(len - 8);
    let [mLo, mHi] = mul128(inL ^ inH ^ bfL, P64_1);
    mLo = u64(mLo + (BigInt(len - 1) << 54n));
    const tH = inH ^ bfH;
    mHi = u64(mHi + tH + u64((tH & M32) * (P32_2 - 1n)));
    mLo ^= bswap64(mHi);
    let [hLo, hHi] = mul128(mLo, P64_2);
    hHi = u64(hHi + u64(mHi * P64_2));
    return { lo: avx(hLo), hi: avx(hHi) };
  }
  if (len <= 128) {
    let acc = [u64(BigInt(len) * P64_1), 0n];
    if (len > 32) {
      if (len > 64) {
        if (len > 96) acc = mix32B(acc, buf, 48, len - 64, 96);
        acc = mix32B(acc, buf, 32, len - 48, 64);
      }
      acc = mix32B(acc, buf, 16, len - 32, 32);
    }
    acc = mix32B(acc, buf, 0, len - 16, 0);
    return {
      lo: avx(u64(acc[0] + acc[1])),
      hi: u64(0n - avx(u64(u64(acc[0] * P64_1) + u64(acc[1] * P64_4) + u64(BigInt(len) * P64_2)))),
    };
  }
  if (len <= 240) {
    let acc = [u64(BigInt(len) * P64_1), 0n];
    const nb = Math.floor(len / 32);
    for (let i = 0; i < 4; i++) acc = mix32B(acc, buf, 32 * i, 32 * i + 16, 32 * i);
    acc[0] = avx(acc[0]);
    acc[1] = avx(acc[1]);
    for (let i = 4; i < nb; i++) acc = mix32B(acc, buf, 32 * i, 32 * i + 16, 3 + 32 * (i - 4));
    acc = mix32B(acc, buf, len - 16, len - 32, 103);
    return {
      lo: avx(u64(acc[0] + acc[1])),
      hi: u64(0n - avx(u64(u64(acc[0] * P64_1) + u64(acc[1] * P64_4) + u64(BigInt(len) * P64_2)))),
    };
  }
  const acc = [P32_3, P64_1, P64_2, P64_3, P64_4, P32_2, P64_5, P32_1];
  const accum512 = (inOff, sOff) => {
    for (let i = 0; i < 8; i++) {
      const dv = buf.readBigUInt64LE(inOff + i * 8);
      const kv = dv ^ SECRET.readBigUInt64LE(sOff + i * 8);
      acc[i ^ 1] = u64(acc[i ^ 1] + dv);
      acc[i] = u64(acc[i] + u64((kv & M32) * (kv >> 32n)));
    }
  };
  const scramble = (sOff) => {
    for (let i = 0; i < 8; i++) {
      acc[i] ^= acc[i] >> 47n;
      acc[i] ^= SECRET.readBigUInt64LE(sOff + i * 8);
      acc[i] = u64(acc[i] * P32_1);
    }
  };
  const nbBlocks = Math.floor((len - 1) / 1024);
  for (let n = 0; n < nbBlocks; n++) {
    for (let s = 0; s < 16; s++) accum512(n * 1024 + s * 64, s * 8);
    scramble(128);
  }
  const nbStripes = Math.floor((len - 1 - 1024 * nbBlocks) / 64);
  for (let s = 0; s < nbStripes; s++) accum512(nbBlocks * 1024 + s * 64, s * 8);
  accum512(len - 64, 121);
  const merge = (sOff, start) => {
    let r = start;
    for (let i = 0; i < 4; i++) {
      r = u64(r + mul128Fold(acc[2 * i] ^ SECRET.readBigUInt64LE(sOff + 16 * i), acc[2 * i + 1] ^ SECRET.readBigUInt64LE(sOff + 16 * i + 8)));
    }
    return avx(r);
  };
  return {
    lo: merge(11, u64(BigInt(len) * P64_1)),
    hi: merge(117, u64(~u64(BigInt(len) * P64_2))),
  };
}

/** 128-bit XXH3 digest encoded as 16 bytes in little-endian (low64 then high64) hex, matching XXH128_hash_t in memory on x86 */
export function xxh3_128Hex(buf) {
  const { lo, hi } = xxh3_128(buf);
  const out = Buffer.allocUnsafe(16);
  out.writeBigUInt64LE(lo, 0);
  out.writeBigUInt64LE(hi, 8);
  return out.toString('hex');
}
