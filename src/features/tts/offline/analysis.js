/**
 * 离线音频的响度分析与跳句起播点精修。
 * 纯函数，不依赖 DOM / WebAudio，方便在 Node 里做单元测试。
 */

/**
 * 计算语音响度统计与回放增益：只做温和归一，保证峰值不超过 0.95。
 * @param {Float32Array} data 单声道 PCM
 * @param {number} sampleRate
 * @returns {{rms:number, peak:number, gain:number}}
 */
export function analyzeSamples(data, sampleRate) {
  const len = data ? data.length : 0;
  if (!len) return { rms: 0, peak: 0, gain: 1 };
  const step = Math.max(1, Math.floor((sampleRate || 24000) / 8000));
  let sumsq = 0;
  let count = 0;
  let peak = 0;
  for (let i = 0; i < len; i += step) {
    const v = data[i];
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
    if (a > 0.008) { sumsq += v * v; count++; }
  }
  const rms = count ? Math.sqrt(sumsq / count) : 0;
  let gain = 1;
  const TARGET_RMS = 0.12;
  if (rms > 0.001) gain = TARGET_RMS / rms;
  if (gain > 2.5) gain = 2.5;
  if (gain < 0.5) gain = 0.5;
  if (peak > 0.0001) {
    const maxByPeak = 0.95 / peak;
    if (gain > maxByPeak) gain = maxByPeak;
  }
  if (gain < 0.25) gain = 0.25;
  return {
    rms: Math.round(rms * 10000) / 10000,
    peak: Math.round(peak * 10000) / 10000,
    gain: Math.round(gain * 1000) / 1000,
  };
}

/**
 * 在每句 startMs 前后 ±60ms 找能量最低的 12ms 窗口，作为实际起播点。
 * 返回的时间仍是章节时间戳坐标（未乘 scale），只用于起播/跳句，不改高亮时间。
 * @param {Float32Array} data 单声道 PCM
 * @param {number} sampleRate
 * @param {Array<{startMs:number}>} sentences
 * @param {number} scale 解码音频实际时长 / 声明时长
 * @returns {number[]}
 */
export function refineSeekStarts(data, sampleRate, sentences, scale = 1) {
  const list = Array.isArray(sentences) ? sentences : [];
  const out = new Array(list.length);
  if (!data || !data.length) {
    for (let i = 0; i < list.length; i++) out[i] = Math.max(0, Number(list[i] && list[i].startMs) || 0);
    return out;
  }
  const sr = sampleRate || 24000;
  const sc = scale > 0 ? scale : 1;
  const hop = Math.max(1, Math.round(sr * 0.005));
  const win = Math.max(hop, Math.round(sr * 0.012));
  const energyAt = (pos) => {
    const end = Math.min(data.length, pos + win);
    let sum = 0;
    for (let i = pos; i < end; i++) {
      const v = data[i];
      sum += v < 0 ? -v : v;
    }
    return end > pos ? sum / (end - pos) : 0;
  };
  let prev = 0;
  for (let i = 0; i < list.length; i++) {
    const orig = Math.max(0, Number(list[i] && list[i].startMs) || 0);
    let chosen = orig;
    const center = Math.round((orig / 1000 * sc) * sr);
    if (center > 0 && data.length > win) {
      const targetE = energyAt(center);
      if (targetE > 0) {
        const from = Math.max(0, center - hop * 12);
        const to = Math.min(data.length - win, center + hop * 12);
        let best = -1;
        let bestE = Infinity;
        for (let p = from; p <= to; p += hop) {
          const e = energyAt(p);
          if (e < bestE) { bestE = e; best = p; }
        }
        if (best >= 0 && bestE <= targetE * 0.65) {
          chosen = Math.round((best / sr) / sc * 1000);
        }
      }
    }
    const val = Math.max(prev, chosen);
    out[i] = val;
    prev = val;
  }
  return out;
}