/**
 * 极简 ZIP 打包器（store / 不压缩）。
 * 音频本身已是压缩格式，直接存储无需 deflate，打包更快且耗时稳定。
 */

const encoder = new TextEncoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

/** @param {Uint8Array} bytes */
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** @param {Blob|Uint8Array|ArrayBuffer|string} data */
function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return encoder.encode(data);
  throw new Error('ZIP 条目数据类型不支持');
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function normalizeEntryName(raw) {
  const name = String(raw || '').replace(/\\/g, '/');
  if (!name || name.startsWith('/') || name.includes('../')) {
    throw new Error('ZIP 文件名非法：' + name);
  }
  return name;
}

/**
 * @param {Array<{name:string, data: Blob|Uint8Array|ArrayBuffer|string}>} entries
 * @returns {Promise<Blob>}
 */
export async function zipStore(entries) {
  const parts = [];
  const central = [];
  const { time, day } = dosDateTime();
  let offset = 0;

  for (const entry of entries) {
    const name = normalizeEntryName(entry && entry.name);
    const nameBytes = encoder.encode(name);
    const data = entry.data;
    const isBlob = typeof Blob !== 'undefined' && data instanceof Blob;
    const rawBytes = isBlob ? null : toBytes(data);
    const size = isBlob ? data.size : rawBytes.byteLength;
    const crcBytes = isBlob ? new Uint8Array(await data.arrayBuffer()) : rawBytes;
    const crc = crc32(crcBytes);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, time, true);
    lv.setUint16(12, day, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    parts.push(local, isBlob ? data : rawBytes);
    central.push({ nameBytes, crc, size, offset, time, day });
    offset += local.byteLength + size;
  }

  const centralStart = offset;
  for (const rec of central) {
    const header = new Uint8Array(46 + rec.nameBytes.length);
    const v = new DataView(header.buffer);
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(6, 20, true);
    v.setUint16(8, 0x0800, true);
    v.setUint16(10, 0, true);
    v.setUint16(12, rec.time, true);
    v.setUint16(14, rec.day, true);
    v.setUint32(16, rec.crc, true);
    v.setUint32(20, rec.size, true);
    v.setUint32(24, rec.size, true);
    v.setUint16(28, rec.nameBytes.length, true);
    v.setUint16(30, 0, true);
    v.setUint16(32, 0, true);
    v.setUint16(34, 0, true);
    v.setUint16(36, 0, true);
    v.setUint32(38, 0, true);
    v.setUint32(42, rec.offset, true);
    header.set(rec.nameBytes, 46);
    parts.push(header);
    offset += header.byteLength;
  }
  const centralSize = offset - centralStart;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralStart, true);
  ev.setUint16(20, 0, true);
  parts.push(eocd);

  return new Blob(parts, { type: 'application/zip' });
}