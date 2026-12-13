/**
 * ZIP 读取器，只依赖浏览器原生的 DecompressionStream。
 *
 * 覆盖 EPUB 用到的全部情况：
 *   - method 0 (stored)  → 直接切片，绝不能进 DecompressionStream
 *   - method 8 (deflate) → DecompressionStream('deflate-raw')
 *
 * 不支持 zip64。EPUB 规范上限 2 GB，实际书籍远小于此，
 * 遇到 zip64 时明确抛错而不是静默读出错数据。
 */

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

/**
 * 从尾部往前找 EOCD 签名。注释最长 65535 字节，所以最多回扫 65557。
 * @param {DataView} dv
 * @param {number} len
 */
function findEocd(dv, len) {
  const start = Math.max(0, len - 65557);
  for (let p = len - 22; p >= start; p--) {
    if (dv.getUint32(p, true) === SIG_EOCD) return p;
  }
  return -1;
}

/**
 * @param {ArrayBuffer|Uint8Array} input
 */
export async function openZip(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  // 整块传入时不要复制：一本 50 MB 的书复制一次就是白白多占 50 MB
  const buf = (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const dv = new DataView(buf);

  const eocd = findEocd(dv, bytes.length);
  if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到中央目录）');

  const count = dv.getUint16(eocd + 10, true);
  const cdOffset = dv.getUint32(eocd + 16, true);

  /** @type {Map<string, {name:string, method:number, compSize:number, size:number, localOffset:number}>} */
  const entries = new Map();

  let p = cdOffset;
  for (let k = 0; k < count; k++) {
    if (p + 46 > bytes.length) break;
    if (dv.getUint32(p, true) !== SIG_CEN) break;

    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);

    const name = new TextDecoder('utf-8').decode(bytes.subarray(p + 46, p + 46 + nameLen));

    if (compSize === 0xffffffff || size === 0xffffffff) {
      throw new Error('该 EPUB 使用了 zip64 格式，暂不支持：' + name);
    }

    entries.set(name, { name, method, compSize, size, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  if (entries.size === 0) throw new Error('zip 中央目录为空');

  /**
   * 读取一个条目的原始字节（已解压）。
   * @param {string} name
   * @returns {Promise<Uint8Array>}
   */
  async function read(name) {
    const e = entries.get(name);
    if (!e) throw new Error('zip 内不存在：' + name);

    const lh = e.localOffset;
    if (dv.getUint32(lh, true) !== SIG_LOC) throw new Error('本地文件头损坏：' + name);
    const nameLen = dv.getUint16(lh + 26, true);
    const extraLen = dv.getUint16(lh + 28, true);
    const dataStart = lh + 30 + nameLen + extraLen;
    const raw = bytes.subarray(dataStart, dataStart + e.compSize);

    if (e.method === 0) return raw.slice();

    if (e.method === 8) {
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    throw new Error(`不支持的压缩方式 ${e.method}：${name}`);
  }

  /**
   * 读取并解码为文本。
   * @param {string} name
   */
  async function readText(name) {
    const data = await read(name);
    return new TextDecoder('utf-8').decode(data);
  }

  return {
    entries,
    names: () => Array.from(entries.keys()),
    has: (name) => entries.has(name),
    read,
    readText,
  };
}
