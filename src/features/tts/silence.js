/**
 * 不可朗读文本（纯标点、符号、装饰线等）的静音占位音频。
 * Edge-TTS / 腾讯云 / 阿里云对这类没有可朗读字形的文本会返回空音频，
 * 与其当作失败跳过，不如统一生成一段短静音，保证句子不缺、时间戳不断。
 * 内嵌帧由 ffmpeg 的 anullsrc + libmp3lame 生成，分别是 24kHz 与 16kHz 单声道 48kbps。
 */

const FRAMES = {
  24000: {
    ms: 24,
    b64: '//NkxHwAAANIAAAAAFVVVVVVVVVMQU1FMy4xMDEgKGJldGEgMylVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV',
    bytes: null,
  },
  16000: {
    ms: 36,
    b64: '//NoxDQAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVMQU1FMy4xMDEgKGJldGEgMylVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV',
    bytes: null,
  },
};

function decodeBase64(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const out = new Uint8Array(Buffer.from(b64, 'base64'));
  return out;
}

function frameBytes(sampleRate) {
  const spec = FRAMES[sampleRate] || FRAMES[24000];
  if (!spec.bytes) spec.bytes = decodeBase64(spec.b64);
  return spec.bytes;
}

/**
 * 文本是否包含任何可朗读字符（字母、数字、CJK 等）。
 * 只有标点、符号、空白时返回 false。
 * @param {string} text
 * @returns {boolean}
 */
export function isSpeakableText(text) {
  return /[\p{L}\p{N}]/u.test(String(text == null ? '' : text));
}

/**
 * 按不可朗读文本的长度估算静音时长，落在 180ms ~ 720ms 之间。
 * @param {string} text
 * @returns {number} 毫秒
 */
export function estimateSilenceMs(text) {
  const len = [...String(text == null ? '' : text)].length;
  return Math.max(180, Math.min(720, 180 + len * 60));
}

/**
 * 生成一段纯静音 MP3，采样率与对应服务商输出保持一致。
 * @param {number} durationMs 目标时长（毫秒），至少一帧
 * @param {24000|16000} [sampleRate] 24kHz 用于 Edge，16kHz 用于腾讯云/阿里云
 * @returns {Blob}
 */
export function silentMp3(durationMs, sampleRate = 24000) {
  const spec = FRAMES[sampleRate] || FRAMES[24000];
  const actualRate = spec.ms === 36 ? 16000 : 24000;
  const frame = frameBytes(actualRate);
  const frames = Math.max(1, Math.round(Math.max(1, Number(durationMs) || spec.ms) / spec.ms));
  const out = new Uint8Array(frame.length * frames);
  for (let i = 0; i < frames; i++) out.set(frame, i * frame.length);
  return new Blob([out], { type: 'audio/mpeg' });
}

export default { isSpeakableText, estimateSilenceMs, silentMp3 };