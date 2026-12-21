/** 云语音提供方共用的小工具。 */

export function uuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().replace(/-/g, '');
  }
  return String(Date.now()) + String(Math.random()).slice(2);
}

/**
 * base64 -> Uint8Array
 * @param {string} b64
 * @returns {Uint8Array}
 */
export function base64ToBytes(b64) {
  const bin = atob(String(b64 || '').replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * base64 -> Blob
 * @param {string} b64
 * @param {string} type
 * @returns {Blob}
 */
export function base64ToBlob(b64, type = 'audio/mpeg') {
  return new Blob([base64ToBytes(b64)], { type });
}

/**
 * 把字节数组转成小写十六进制字符串。
 * @param {ArrayBuffer|Uint8Array} buf
 */
export function bytesToHex(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}
