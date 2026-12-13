/**
 * Sec-MS-GEC 令牌（v2 算法）。
 *
 * 这是微软 Edge 朗读服务的准入令牌。它不是一个标准哈希：
 * 服务端把 SHA-256 的轮常量、初始状态、消息调度表都做了定点改动，
 * 再用一个 64 位混流器把摘要重新折叠成 32 个十六进制字符。
 * 所以必须逐位复刻，不能用 crypto.subtle 代替。
 *
 * 输出格式：`<16 hex>-<64 hex>`，前段来自混流器，后段来自（被改过的）摘要。
 * 输入是 5 分钟对齐的 Windows FILETIME 加上固定 client token。
 *
 * 注意：这段算法会随微软更新而失效。失效时表现为 WebSocket 握手 403，
 * 而不是音频错误——排查时先看握手状态码。
 */

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';

const ROUND_K = [
  0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
  0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
  0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
  0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
  0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
  0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
  0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
  0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
];

const ADJ = 0xC9DC06A7;
const BLOCK_K = ROUND_K.slice(0, 14).concat([ADJ], ROUND_K.slice(15));
const INIT = [0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19];
const STATE0 = [0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A, 0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2];
const SCHED = [
  0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA, 0xA622EE8C, 0xD1DD9491,
  0xC0DD25A0, 0xF9E70AB6, 0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33, 0xD258B060, 0x72766564,
];
const S0ADJ = 0x059C0B80;
const S1ADJ = 0x000B92C0;
const COEFF = [
  [0xE82E91B1, 0xB32700D0], [0x44DE24C6, 0x88DFF51D], [0x3BEB65BC, 0x29514038], [0xC89C5933, 0xB328CBDF],
  [0x8D1EC211, 0xD405B4D5], [0x314EF5D5, 0x26E55F3C], [0xE92491B1, 0x607801C6], [0xF0A5B9D5, 0x82B2C1FB],
  [0x06064CF3, 0xFA51A3DA], [0xDA79FA60, 0x207CC464], [0xBED20560, 0x3C3C74F3], [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1], [0xCB49E3C6, 0xC5626167],
];
const FACTOR = 0x82893933;
const A0 = 0xF2F90B1A;
const A1 = 0x0B1A0000;

const rol16 = (v) => ((v << 16) | (v >>> 16)) >>> 0;
const im = (a, b) => Math.imul(a, b) >>> 0;
const rotr = (v, n) => ((v >>> n) | (v << (32 - n))) >>> 0;
const sg0 = (v) => ((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3)) >>> 0;
const sg1 = (v) => ((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10)) >>> 0;
const bswap = (v) => (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24)) >>> 0;

/**
 * @param {number[]} w
 * @param {number} from
 */
function expand(w, from) {
  for (let i = from; i < 64; i++) w.push((sg1(w[i - 2]) + w[i - 7] + sg0(w[i - 15]) + w[i - 16]) >>> 0);
}

/**
 * @param {number[]} st
 * @param {number[]} w
 * @param {number} first
 */
function rounds(st, w, first) {
  let [a, b, c, d, e, f, g, h] = st;
  const k = first === 14 ? BLOCK_K : ROUND_K;
  for (let i = first; i < 64; i++) {
    const t1 = (h + ((rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0) + ((g ^ (e & (f ^ g))) >>> 0) + k[i] + w[i]) >>> 0;
    const t2 = (((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0) + (((a & b) | (c & (a | b))) >>> 0)) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

/**
 * 用被改造过的轮常量处理前 7 个字节，得到初始状态。
 * @param {Uint8Array} d
 */
function shaInit(d) {
  const w = new Array(14).fill(0);
  w.push(((d[0] << 16) | (d[1] << 8) | d[2]) >>> 0);
  w.push(((d[3] << 24) | (d[4] << 16) | (d[5] << 8) | d[6]) >>> 0);
  for (let i = 16; i < 30; i++) {
    let v = SCHED[i - 16];
    if (i - 2 >= 14) v += (i === 16 ? (sg1(w[i - 2]) ^ S1ADJ) : sg1(w[i - 2]));
    if (i - 7 >= 14) v += w[i - 7];
    if (i - 15 >= 14) v += (i === 29 ? (sg0(w[i - 15]) ^ S0ADJ) : sg0(w[i - 15]));
    w.push(v >>> 0);
  }
  w.push((sg1(w[28]) + w[23] + sg0(w[15]) + w[14] + ADJ - ROUND_K[14]) >>> 0);
  expand(w, 31);
  const work = rounds(STATE0, w, 14);
  return INIT.map((x, i) => (x + work[i]) >>> 0);
}

/**
 * @param {Uint8Array} data
 */
function digest(data) {
  const len = 57 + data.length;
  const zc = (((55 - len) % 64) + 64) % 64;
  const total = data.length - 7 + 1 + zc + 8;
  const p = new Uint8Array(total);
  p.set(data.subarray(7), 0);
  p[data.length - 7] = 0x80;
  const bits = BigInt(len * 8);
  for (let i = 0; i < 8; i++) p[total - 1 - i] = Number((bits >> BigInt(8 * i)) & 0xffn);

  let st = shaInit(data.subarray(0, 7));
  for (let off = 0; off < total; off += 64) {
    const w = [];
    for (let j = 0; j < 16; j++) {
      const o = off + j * 4;
      w.push(((p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3]) >>> 0);
    }
    expand(w, 16);
    const work = rounds(st, w, 0);
    st = st.map((x, i) => (x + work[i]) >>> 0);
  }
  return st;
}

/**
 * 64 位混流器：把摘要折叠成两个 32 位字。
 * @param {Uint8Array} data
 * @param {number[]} st
 */
function cs64(data, st) {
  const ka = (bswap(st[0]) | 1) >>> 0;
  const kb = (bswap(st[1]) | 1) >>> 0;
  const factors = [im(ka, FACTOR), im(kb, FACTOR)];
  const terms = [];
  const offsets = [];
  COEFF.forEach((c, i) => {
    terms.push(im(c[0], factors[i % 2]));
    offsets.push(c[1] >>> 0);
  });

  const buf = new Uint8Array(1 + data.length);
  buf.set(data, 1);
  const words = [];
  for (let i = 0; i < Math.ceil(buf.length / 4); i++) {
    const o = i * 4;
    words.push(((buf[o] | 0) | ((buf[o + 1] | 0) << 8) | ((buf[o + 2] | 0) << 16) | ((buf[o + 3] | 0) << 24)) >>> 0);
  }
  if (words.length % 2) words.push(0);

  words.forEach((word, idx) => {
    let term = im(word, idx % 2 === 0 ? ka : kb);
    let off = im(rol16(word), idx % 2 === 0 ? 0xef0569fb : 0xc31713db);
    if (idx === 0) {
      term = (term + im(A0, factors[0])) >>> 0;
      off = (off + A1) >>> 0;
    }
    terms.push(term >>> 0);
    offsets.push(off >>> 0);
  });

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;

  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];

    let t = rol16((offsets[i] + x) >>> 0);
    let q = im(t, 0x76f50f34);
    swapAcc = (swapAcc + ((im(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;

    t = rol16((offsets[i + 1] + y) >>> 0);
    q = im(t, 0x1881ce3c);
    swapLast = (im(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (im(state, ka) + x) >>> 0;
    state = im(rol16(state), 0xcf98b111);
    state = im(rol16(state), 0x87085b9f);
    state = im(rol16(state), 0x12ceb96d);
    state = im(rol16(state), 0x257e1d83);
    acc = (acc + state) >>> 0;

    t = (im(state, kb) + y) >>> 0;
    t = im(rol16(t), 0xa27416f5);
    t = im(rol16(t), 0xd38396ff);
    state = im(rol16(im(rol16(t), 0x7c932b89)), 0xbfa49f69);
    acc = (acc + state) >>> 0;
  }

  return [swapLast ^ state, swapAcc ^ acc].map((v) => v >>> 0);
}

/** @param {number} v */
function hexLE(v) {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

/**
 * 生成 Sec-MS-GEC 令牌。
 * @param {number} [unixTs] 秒级时间戳，默认当前时间
 */
export function secMsGecV2(unixTs) {
  let t = (unixTs === undefined ? Date.now() / 1000 : unixTs) + 11644473600;
  t -= t % 300;
  const s = BigInt(Math.round(t * 1e7)).toString() + TOKEN;
  const data = new TextEncoder().encode(s);
  const st = digest(data);
  const c = cs64(data, st);
  return hexLE(c[0]) + hexLE(c[1]) + '-' + st.map((v) => v.toString(16).padStart(8, '0')).join('').toUpperCase();
}

export const TRUSTED_TOKEN = TOKEN;
