/**
 * MP3 工具：剥离 ID3 标签、顺序拼接分句 MP3、解析 MPEG Layer III 帧时长。
 * Edge / 腾讯云 / 阿里云返回的都是 MP3，整章只需把各句的 MP3 帧按顺序拼起来。
 */

/**
 * 去掉开头的 ID3v2 标签和结尾的 ID3v1 标签。
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function stripId3(bytes) {
  let start = 0;
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const size = ((bytes[6] & 0x7f) << 21)
      | ((bytes[7] & 0x7f) << 14)
      | ((bytes[8] & 0x7f) << 7)
      | (bytes[9] & 0x7f);
    const footer = (bytes[5] & 0x10) ? 10 : 0;
    start = Math.min(bytes.length, 10 + size + footer);
  }
  let end = bytes.length;
  if (
    end - start >= 128
    && bytes[end - 128] === 0x54
    && bytes[end - 127] === 0x41
    && bytes[end - 126] === 0x47
  ) {
    end -= 128;
  }
  return start === 0 && end === bytes.length ? bytes : bytes.subarray(start, end);
}

/**
 * 顺序拼接多句 MP3 为一个 Blob。
 * @param {Blob[]} blobs
 * @returns {Promise<Blob>}
 */
export async function concatMp3(blobs) {
  const parts = [];
  for (const blob of blobs) {
    if (!blob || !blob.size) continue;
    const clean = stripId3(new Uint8Array(await blob.arrayBuffer()));
    if (clean.length) parts.push(clean);
  }
  return new Blob(parts, { type: 'audio/mpeg' });
}

const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES = {
  3: [44100, 48000, 32000, 0], // MPEG1
  2: [22050, 24000, 16000, 0], // MPEG2
  0: [11025, 12000, 8000, 0],  // MPEG2.5
};

/**
 * 扫描有效 MPEG Layer III 帧并累加时长（秒）；识别不到帧时返回 0。
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function mp3DurationSeconds(bytes) {
  const data = stripId3(bytes);
  const len = data.length;
  let offset = 0;
  let seconds = 0;
  let frames = 0;

  while (offset + 4 <= len) {
    if (data[offset] !== 0xff || (data[offset + 1] & 0xe0) !== 0xe0) {
      offset++;
      continue;
    }
    const b1 = data[offset + 1];
    const b2 = data[offset + 2];
    const verBits = (b1 >> 3) & 3;
    const layer = (b1 >> 1) & 3;
    if (verBits === 1 || layer !== 1) { offset++; continue; }

    const ver = verBits === 3 ? 1 : verBits;
    const bitrateIdx = (b2 >> 4) & 15;
    const srIdx = (b2 >> 2) & 3;
    const padding = (b2 >> 1) & 1;
    if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) { offset++; continue; }

    const bitrate = (ver === 1 ? BITRATES_V1_L3 : BITRATES_V2_L3)[bitrateIdx];
    const sr = SAMPLE_RATES[ver === 1 ? 3 : ver][srIdx];
    if (!bitrate || !sr) { offset++; continue; }

    const frameLen = Math.floor((ver === 1 ? 144 : 72) * bitrate * 1000 / sr) + padding;
    if (frameLen < 24 || offset + frameLen > len) { offset++; continue; }

    seconds += (ver === 1 ? 1152 : 576) / sr;
    frames++;
    offset += frameLen;
  }
  return frames ? seconds : 0;
}

/**
 * 取一句音频的时长（毫秒）；MP3 帧扫描失败时退回浏览器解码。
 * @param {Blob} blob
 * @returns {Promise<number>}
 */
export async function mp3DurationMs(blob) {
  if (!blob || !blob.size) throw new Error('音频为空，无法计算时长');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let seconds = mp3DurationSeconds(bytes);

  if (!(seconds > 0)) {
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (Ctor) {
      const ac = new Ctor();
      try {
        const buffer = await ac.decodeAudioData(bytes.buffer.slice(0));
        seconds = buffer.duration || 0;
      } finally {
        try { ac.close(); } catch { /* noop */ }
      }
    }
  }
  if (!(seconds > 0)) throw new Error('无法识别音频时长');
  return Math.max(1, Math.round(seconds * 1000));
}