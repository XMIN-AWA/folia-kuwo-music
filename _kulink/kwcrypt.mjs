// 酷我 t0.d 变体 DES —— 从 APK classes2.dex 逆向，Python 版 kwcrypt.py 的 JS 翻译。
// 只用 Uint8Array / TextEncoder / atob / btoa，不依赖 Node 的 Buffer，client.mjs 里可以直接 import。
const T_D = [57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7,56,48,40,32,24,16,8,0,58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6];
const T_E = [31,0,1,2,3,4,-1,-1,3,4,5,6,7,8,-1,-1,7,8,9,10,11,12,-1,-1,11,12,13,14,15,16,-1,-1,15,16,17,18,19,20,-1,-1,19,20,21,22,23,24,-1,-1,23,24,25,26,27,28,-1,-1,27,28,29,30,31,30,-1,-1];
const T_G = [15,6,19,20,28,11,27,16,0,14,22,25,4,17,30,9,1,7,23,13,31,26,2,8,18,12,29,5,21,10,3,24];
const T_H = [39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25,32,0,40,8,48,16,56,24];
const T_I = [56,48,40,32,24,16,8,0,57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35,62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,60,52,44,36,28,20,12,4,27,19,11,3];
const T_J = [13,16,10,23,0,4,-1,-1,2,27,14,5,20,9,-1,-1,22,18,11,3,25,7,-1,-1,15,6,26,19,12,1,-1,-1,40,51,30,36,46,54,-1,-1,29,39,50,44,32,47,-1,-1,43,48,38,55,33,52,-1,-1,45,41,49,35,28,31,-1,-1];
const T_K = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
const T_L = [0,1048577,3145731];
const SBOX = [
  [14,4,3,15,2,13,5,3,13,14,6,9,11,2,0,5,4,1,10,12,15,6,9,10,1,8,12,7,8,11,7,0,0,15,10,5,14,4,9,10,7,8,12,3,13,1,3,6,15,12,6,11,2,9,5,0,4,2,11,14,1,7,8,13],
  [15,0,9,5,6,10,12,9,8,7,2,12,3,13,5,2,1,14,7,8,11,4,0,3,14,11,13,6,4,1,10,15,3,13,12,11,15,3,6,0,4,10,1,7,8,4,11,14,13,8,0,6,2,15,9,5,7,1,10,12,14,2,5,9],
  [10,13,1,11,6,8,11,5,9,4,12,2,15,3,2,14,0,6,13,1,3,15,4,10,14,9,7,12,5,0,8,7,13,1,2,4,3,6,12,11,0,13,5,14,6,8,15,2,7,10,8,15,4,9,11,5,9,0,14,3,10,7,1,12],
  [7,10,1,15,0,12,11,5,14,9,8,3,9,7,4,8,13,6,2,1,6,11,12,2,3,0,5,14,10,13,15,4,13,3,4,9,6,10,1,12,11,0,2,5,0,13,14,2,8,15,7,4,15,1,10,7,5,6,12,11,3,8,9,14],
  [2,4,8,15,7,10,13,6,4,1,3,12,11,7,14,0,12,2,5,9,10,13,0,3,1,11,15,5,6,8,9,14,14,11,5,6,4,1,3,10,2,12,15,0,13,2,8,5,11,8,0,15,7,14,9,4,12,7,10,9,1,13,6,3],
  [12,9,0,7,9,2,14,1,10,15,3,4,6,12,5,11,1,14,13,0,2,8,7,13,15,5,4,10,8,3,11,6,10,4,6,11,7,9,0,6,4,2,13,1,9,15,3,8,15,3,1,14,12,5,11,0,2,12,14,7,5,10,8,13],
  [4,1,3,10,15,12,5,0,2,11,9,6,8,7,6,9,11,4,12,15,0,3,10,5,14,13,7,8,13,14,1,2,13,6,14,9,4,1,2,14,11,13,5,0,1,10,8,3,0,11,3,5,9,4,15,2,7,8,12,15,10,7,6,12],
  [13,7,10,0,6,9,5,15,8,4,3,10,11,14,12,5,2,11,9,6,15,12,0,3,4,1,14,13,1,2,7,8,1,2,12,15,10,4,0,3,13,14,6,9,7,8,9,6,15,1,5,12,3,10,14,5,8,7,11,0,4,13,2,11]
];
const M32 = 0xFFFFFFFFn;
const M64 = (1n << 64n) - 1n;
const TE = new TextEncoder();
const KEY_PLAY = TE.encode('ylzsxkwm');
const KEY_LOGIN = TE.encode('kwks&@69');

const perm = (P, n, x) => {
  let r = 0n;
  for (let i = 0; i < n; i++) {
    const p = P[i];
    if (p >= 0 && ((x >> BigInt(p)) & 1n) === 1n) r |= (1n << BigInt(i));
  }
  return r & M64;
};

const keySched = (key, direction) => {
  let w = 0n;
  for (let i = 0; i < 8; i++) w |= BigInt(key[i] & 0xff) << BigInt(i * 8);
  const K = [];
  w = perm(T_I, 56, w);
  for (let r = 0; r < 16; r++) {
    const sh = T_K[r];
    const mask = BigInt(T_L[sh]);
    w = (((w & ~mask) & M64) >> BigInt(sh)) | (((w & mask) << BigInt(28 - sh)) & M64);
    K.push(perm(T_J, 64, w));
  }
  if (direction === 1) K.reverse();
  return K;
};

const block = (K, x) => {
  x = perm(T_D, 64, x);
  let L = x & M32;
  let R = (x >> 32n) & M32;
  for (let r = 0; r < 16; r++) {
    const e = perm(T_E, 64, R) ^ K[r];
    let s = 0n;
    for (let j = 7; j >= 0; j--) {
      const idx = Number((e >> BigInt(j * 8)) & 0xffn);
      s = (s << 4n) | BigInt(SBOX[j][idx]);
    }
    const p = perm(T_G, 32, s & M32);
    const nL = R;
    const nR = (p ^ L) & M32;
    L = nL; R = nR;
  }
  const t = L; L = R; R = t;
  x = ((R << 32n) | L) & M64;
  return perm(T_H, 64, x);
};

const le = (buf, off) => {
  let v = 0n;
  for (let i = 0; i < 8; i++) v |= BigInt(buf[off + i] & 0xff) << BigInt(i * 8);
  return v & M64;
};

const unle = (v) => {
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) out[i] = Number((v >> BigInt(i * 8)) & 0xffn);
  return out;
};

const concat = (chunks, total) => {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
};

function encrypt(data, key, signed = true) {
  const K = keySched(key, 0);
  const full = Math.floor(data.length / 8);
  const out = [];
  for (let i = 0; i < full; i++) out.push(unle(block(K, le(data, i * 8))));
  const rest = data.subarray(full * 8);
  let tl = 0n;
  for (let i = 0; i < rest.length; i++) {
    const b = rest[i];
    const v = signed ? (b < 128 ? b : b - 256) : (b & 0xff);
    tl |= BigInt(v & 0xff) << BigInt(i * 8);
    tl &= M64;
  }
  out.push(unle(block(K, tl & M64)));
  return concat(out, out.length * 8);
}

function decrypt(data, key) {
  const K = keySched(key, 1);
  const out = [];
  const n = Math.floor(data.length / 8);
  for (let i = 0; i < n; i++) out.push(unle(block(K, le(data, i * 8))));
  return concat(out, out.length * 8);
}

/** 字节 → base64（分块拼，避免 apply 参数过多）。 */
const b64encode = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(s);
};

/** base64 → 字节。 */
const b64decode = (text) => {
  const s = atob(String(text).replace(/\s+/g, ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

/** 车机版播放参数 → 请求用的 q。 */
const qPlay = (plain, key = KEY_PLAY) => b64encode(encrypt(TE.encode(plain), key));
/** 登录类参数 → 请求用的 q（key 不同，且尾部无符号扩展）。 */
const qLogin = (plain, key = KEY_LOGIN) => b64encode(encrypt(TE.encode(plain), key, false));
/** 解开一个 q（调试用）。 */
const unq = (q, key = KEY_PLAY) => decrypt(b64decode(q), key);

export { qPlay, qLogin, unq, encrypt, decrypt, b64encode, b64decode, KEY_PLAY, KEY_LOGIN };
