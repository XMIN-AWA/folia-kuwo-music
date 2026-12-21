'use strict';
// 酷我「至臻母带」（mflac）解密 —— main 端用（CommonJS / Buffer）。
// 链路完全来自 libekey_decrypt.so（StreamCencrypt）与 libkwplayer.so 逆向后复刻：
//   ekey → 变体 DES → stage2 → 链式 TEA 解密 → key → 512-S 盒 RC4 变体流解密 → FLAC
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const kw = require('./kwcrypt.cjs');

const CAR_UA = 'Dalvik/2.1.0 (Linux; U; Android 8; feiyuos Build/xinshidai)';
const BLOCK = 5120;
const FIRST = 0x80;

const readBE32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const writeBE32 = (b, o, v) => {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
};

/** simple_make_key(0x6a, 8)：|tan(seed + i*0.1)| * 100 */
function simpleMakeKey(seed, n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.floor(Math.abs(Math.tan(seed + i * 0.1)) * 100) & 0xff;
  return out;
}

/** 16 轮 TEA 解密（大端字序，初始 sum = 0xE3779B90，delta = 0x9E3779B9） */
function teaDecBe(block, key16) {
  const k0 = readBE32(key16, 0), k1 = readBE32(key16, 4), k2 = readBE32(key16, 8), k3 = readBE32(key16, 12);
  let v0 = readBE32(block, 0), v1 = readBE32(block, 4);
  let s = 0xE3779B90;
  for (let i = 0; i < 16; i++) {
    v1 = (v1 - ((((v0 << 4) + k2) ^ (v0 + s) ^ ((v0 >>> 5) + k3)) >>> 0)) >>> 0;
    v0 = (v0 - ((((v1 << 4) + k0) ^ (v1 + s) ^ ((v1 >>> 5) + k1)) >>> 0)) >>> 0;
    s = (s - 0x9E3779B9) >>> 0;
  }
  const out = new Uint8Array(8);
  writeBE32(out, 0, v0);
  writeBE32(out, 4, v1);
  return out;
}

/** oi_symmetry_decrypt2：8 字节一块的链式 TEA 解密 + 去 salt 头尾 */
function oiDecrypt2(src, key16) {
  const n = src.length;
  if ((n & 7) !== 0 || n <= 0xf) return null;
  let blk = teaDecBe(src.subarray(0, 8), key16);
  const salt = blk[0] & 7;
  const outlen = n - 1 - salt - 9;
  if (outlen < 0) return null;
  const out = new Uint8Array(outlen);
  let outPos = 0;
  let prev = new Uint8Array(8);
  let cur = 0;
  let srcp = 8;
  let idx = 1 + salt;
  let cnt = 1;
  const blockStep = () => {
    prev = src.subarray(cur, cur + 8);
    cur = srcp;
    const nb = new Uint8Array(8);
    for (let j = 0; j < 8; j++) nb[j] = blk[j] ^ src[srcp + j];
    blk = teaDecBe(nb, key16);
    srcp += 8;
    idx = 0;
  };
  while (cnt <= 2) {
    if (idx > 7) {
      if (idx !== 8) continue;
      blockStep();
    } else {
      idx++;
      cnt++;
    }
  }
  let remaining = outlen;
  while (remaining > 0) {
    if (idx > 7) {
      if (idx === 8) blockStep();
      continue;
    }
    out[outPos++] = blk[idx] ^ prev[idx];
    idx++;
    remaining--;
  }
  cnt = 1;
  while (cnt <= 7) {
    if (idx > 7) {
      if (idx === 8) blockStep();
      continue;
    }
    if (blk[idx] !== prev[idx]) return null;
    idx++;
    cnt++;
  }
  return out;
}

/** ekey(972 字符) → { key: 解密密钥(通常 512 字节), aid: 16 字符 android_id } */
function deriveKey(ekey) {
  const text = String(ekey || '').replace(/\s+/g, '');
  if (!text) throw new Error('没有 ekey');
  const raw = Buffer.from(text, 'base64');
  const dec = kw.decrypt(raw, kw.KEY_PLAY);
  const txt = dec.toString('latin1');
  if (txt.length < 16) throw new Error('ekey 太短');
  const aid = txt.slice(0, 16);
  const rest = txt.slice(16, 16 + 704);
  const stage2 = Buffer.from(rest, 'base64');
  if (stage2.length < 16) throw new Error('ekey 派生失败');
  const prefix = stage2.subarray(0, 8);
  const smk = simpleMakeKey(0x6a, 8);
  const key16 = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    key16[i * 2] = smk[i];
    key16[i * 2 + 1] = prefix[i];
  }
  const body = oiDecrypt2(stage2.subarray(8), key16);
  if (!body) throw new Error('ekey 解密失败');
  const key = new Uint8Array(8 + body.length);
  key.set(prefix, 0);
  key.set(body, 8);
  return { key, aid };
}

/** 32 位累乘哈希（GetHashBase）：乘积为 0 或回绕变小就停 */
function hashbase(key) {
  let v = 1;
  for (const c of key) {
    if (c === 0) continue;
    const p = (v * c) >>> 0;
    if (p === 0 || p <= v) break;
    v = p;
  }
  return v;
}

/** InitRC4KSA：S 盒大小 = keylen（不是 256），S[i] = i & 0xFF */
function ksaInit(key) {
  const n = key.length;
  const s = new Uint8Array(n);
  for (let i = 0; i < n; i++) s[i] = i & 0xff;
  let j = 0;
  for (let i = 0; i < n; i++) {
    j = (j + s[i] + key[i % n]) % n;
    const t = s[i];
    s[i] = s[j];
    s[j] = t;
  }
  return s;
}

/** EncFirstSegment：offset < 0x80 的前 128 字节异或（结果写回 buf） */
function firstSegment(buf, offset, key, v) {
  const n = key.length;
  for (let i = 0; i < buf.length; i++) {
    const dv = (offset + i + 1) * key[(offset + i) % n];
    const idx = Math.floor((v / dv) * 100.0) % n;
    buf[i] = buf[i] ^ key[idx];
  }
}

/** ProcessByRC4 的单块解密（原地）：S 从初始态快进然后按 offset 处理 */
function subCb08(buf, offset, key, v, s0) {
  const n = key.length;
  const block = Math.floor(offset / BLOCK);
  const idx = block & 0x1ff;
  if (n <= idx) return;
  const ratio = v / ((block + 1) * key[idx]);
  const m = Math.floor(ratio * 100.0) & 0x1ff;
  const cnt = m + (offset % BLOCK);
  const s = s0.slice();
  let i = 0, j = 0;
  for (let k = 0; k < cnt; k++) {
    i = (i + 1) % n;
    j = (j + s[i]) % n;
    const t = s[i];
    s[i] = s[j];
    s[j] = t;
  }
  for (let k = 0; k < buf.length; k++) {
    i = (i + 1) % n;
    j = (j + s[i]) % n;
    const t = s[i];
    s[i] = s[j];
    s[j] = t;
    buf[k] = buf[k] ^ s[(s[i] + s[j]) % n];
  }
}

/**
 * 原地解密一段数据：data 的起始偏移是 baseOffset。
 * 内部处理 0x80 头部与 5120 边界，可任意切片。
 */
function decryptSegments(buf, baseOffset, key, v, s0) {
  let pos = 0;
  let off = baseOffset;
  const total = buf.length;
  while (pos < total) {
    const left = total - pos;
    let take;
    if (off < FIRST) take = Math.min(FIRST - off, left);
    else {
      const r = off % BLOCK;
      take = r !== 0 ? Math.min(BLOCK - r, left) : Math.min(BLOCK, left);
    }
    const seg = buf.subarray(pos, pos + take);
    if (off < FIRST) firstSegment(seg, off, key, v);
    else subCb08(seg, off, key, v, s0);
    pos += take;
    off += take;
  }
}

/** 对一段整缓冲区解密（返回新 Buffer，不修改入参） */
function decryptBuffer(data, key, baseOffset = 0) {
  const out = Buffer.from(data);
  decryptSegments(out, baseOffset, key, hashbase(key), ksaInit(key));
  return out;
}

/** 流式解密文件：srcPath → dstPath，内存占用恒定（约 1MB） */
async function decryptFile(srcPath, dstPath, key) {
  const v = hashbase(key);
  const s0 = ksaInit(key);
  const CHUNK = 1 << 20;
  const fhIn = await fsp.open(srcPath, 'r');
  let fhOut;
  try {
    const size = (await fhIn.stat()).size;
    fhOut = await fsp.open(dstPath, 'w');
    let off = 0;
    while (off < size) {
      const take = Math.min(CHUNK, size - off);
      const buf = Buffer.allocUnsafe(take);
      const { bytesRead } = await fhIn.read(buf, 0, take, off);
      if (bytesRead !== take) throw new Error('读取 mflac 失败');
      decryptSegments(buf, off, key, v, s0);
      await fhOut.write(buf);
      off += take;
    }
    await fhOut.close();
    fhOut = null;
    return size;
  } finally {
    await fhIn.close().catch(() => {});
    if (fhOut) await fhOut.close().catch(() => {});
  }
}

/** 用 api.net.fetch 把远程文件流式写入本地（若拿不到流则退回 arrayBuffer） */
async function downloadToFile(fetchFn, url, dest) {
  const res = await fetchFn(url, { headers: { 'User-Agent': CAR_UA } });
  if (!res || !res.ok) throw new Error('下载失败：HTTP ' + (res && res.status));
  let written = 0;
  const fh = await fsp.open(dest, 'w');
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          await fh.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          written += value.byteLength;
        }
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      await fh.write(buf);
      written = buf.length;
    }
  } finally {
    await fh.close().catch(() => {});
  }
  return written;
}

/** 检查解密结果是不是 FLAC 文件 */
async function verifyFlac(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const b = Buffer.alloc(4);
    await fh.read(b, 0, 4, 0);
    if (b.toString('latin1') !== 'fLaC') throw new Error('解密结果不是 FLAC');
  } finally {
    await fh.close().catch(() => {});
  }
}

module.exports = {
  deriveKey,
  hashbase,
  ksaInit,
  decryptBuffer,
  decryptFile,
  downloadToFile,
  verifyFlac,
  simpleMakeKey,
  teaDecBe,
  oiDecrypt2
};