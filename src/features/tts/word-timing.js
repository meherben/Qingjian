/**
 * 词级时间轴工具：
 *   导出时把语音服务返回的词边界映射为句子文本偏移；
 *   导入/播放时校验词时间戳，缺失时按分词与字符数估算；
 *   播放时按当前毫秒查找正在读的词。
 * 全部为纯函数，不依赖 DOM / IndexedDB，便于单测和跨模块复用。
 */

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
let segmenter = null;

/** 拉丁词/数字串，或单个汉字（无 Intl.Segmenter 时的兜底） */
const FALLBACK_WORD_RE = /[A-Za-z0-9]+(?:[’'\-][A-Za-z0-9]+)*|[\u3400-\u9fff\uf900-\ufaff]/g;

function rawWordSegments(text) {
  const out = [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      if (!segmenter) segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
      for (const seg of segmenter.segment(text)) {
        if (!seg || !seg.isWordLike) continue;
        const t = String(seg.segment || '');
        if (!t) continue;
        out.push({ offset: Number(seg.index) || 0, length: t.length, text: t });
      }
      if (out.length) return out;
    } catch { /* 退化到正则分词 */ }
  }
  FALLBACK_WORD_RE.lastIndex = 0;
  let m;
  while ((m = FALLBACK_WORD_RE.exec(text))) {
    out.push({ offset: m.index, length: m[0].length, text: m[0] });
  }
  return out;
}

/** 估算时长权重：汉字 1，英文字母 0.4，数字 0.55，其他符号 0.2 */
export function spokenWeight(text) {
  let weight = 0;
  for (const ch of String(text || '')) {
    if (CJK_RE.test(ch)) weight += 1;
    else if (/[A-Za-z]/.test(ch)) weight += 0.4;
    else if (/[0-9]/.test(ch)) weight += 0.55;
    else if (/\S/.test(ch)) weight += 0.2;
  }
  return Math.max(0.5, weight);
}

/**
 * 校验并归一化词时间戳。
 * 输入时间可与句子同坐标（章节毫秒），偏移相对 sentence.text；
 * 缺 offset/length 时按 text 顺序兜底查找。
 * @param {any[]} rawWords
 * @param {{startMs:number,endMs:number,text:string}} sentence
 * @returns {Array<{startMs:number,endMs:number,text:string,offset:number,length:number}>}
 */
export function normalizeWords(rawWords, sentence) {
  const src = String(sentence && sentence.text != null ? sentence.text : '');
  const rawStart = Number(sentence && sentence.startMs);
  const rawEnd = Number(sentence && sentence.endMs);
  const sStart = Number.isFinite(rawStart) ? Math.max(0, Math.round(rawStart)) : 0;
  const sEnd = Number.isFinite(rawEnd) ? Math.max(sStart + 1, Math.round(rawEnd)) : Number.MAX_SAFE_INTEGER;
  if (!src || !Array.isArray(rawWords) || !rawWords.length) return [];

  const temp = [];
  let searchFrom = 0;
  for (const w of rawWords) {
    if (!w) continue;
    let a = Number(w.startMs);
    let b = Number(w.endMs);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    a = Math.max(sStart, Math.round(a));
    b = Math.min(sEnd, Math.round(b));
    if (b <= a) continue;

    let text = String(w.text == null ? '' : w.text);
    let offset = Number(w.offset);
    let length = Number(w.length);
    let ok = Number.isInteger(offset) && Number.isInteger(length)
      && offset >= 0 && length > 0 && offset + length <= src.length
      && (!text || src.slice(offset, offset + length) === text);
    if (!ok && text) {
      let at = src.indexOf(text, searchFrom);
      if (at < 0) at = src.indexOf(text);
      if (at < 0) continue;
      offset = at;
      length = text.length;
      ok = true;
    }
    if (!ok) continue;
    if (!text) text = src.slice(offset, offset + length);
    searchFrom = offset + length;
    temp.push({ startMs: a, endMs: b, text, offset, length });
  }
  if (!temp.length) return [];

  temp.sort((x, y) => (x.startMs - y.startMs) || (x.offset - y.offset));
  const out = [];
  let prevEnd = sStart;
  for (const w of temp) {
    const a = Math.max(w.startMs, prevEnd);
    if (w.endMs <= a) continue;
    const e = Math.min(sEnd, w.endMs);
    out.push({ startMs: a, endMs: e, text: w.text, offset: w.offset, length: w.length });
    prevEnd = e;
  }
  return out;
}

/**
 * 把提供方词边界（Edge 的 {t,d,text}，毫秒相对单句音频起点）映射为句子内词时间戳。
 * @param {Array<{t:number,d?:number,text:string}>} boundaries
 * @param {string} text
 * @param {number} durationMs 单句音频时长
 */
export function wordsFromBoundaries(boundaries, text, durationMs) {
  const src = String(text == null ? '' : text);
  if (!src || !Array.isArray(boundaries) || !boundaries.length) return [];
  const totalRaw = Number(durationMs);
  const total = Number.isFinite(totalRaw) && totalRaw > 0 ? Math.round(totalRaw) : 0;
  const list = boundaries
    .filter((b) => b && b.text && Number.isFinite(Number(b.t)))
    .map((b) => ({
      t: Number(b.t),
      d: Number.isFinite(Number(b.d)) ? Math.max(0, Number(b.d)) : 0,
      text: String(b.text),
    }))
    .sort((x, y) => x.t - y.t);

  const out = [];
  let searchFrom = 0;
  for (const b of list) {
    const wt = b.text;
    if (!wt.trim()) continue;
    let at = src.indexOf(wt, searchFrom);
    if (at < 0) at = src.indexOf(wt);
    if (at < 0) continue;
    searchFrom = at + wt.length;

    const a = Math.max(0, Math.round(b.t));
    let end = Math.round(b.t + b.d);
    if (total > 0) {
      if (a >= total) continue;
      end = Math.min(total, end);
    }
    if (end <= a) end = a + 1;
    if (total > 0 && end > total) end = total;
    if (end <= a) continue;
    out.push({ startMs: a, endMs: end, text: wt, offset: at, length: wt.length });
  }
  if (!out.length) return [];
  const endAll = total > 0 ? total : Math.max(...out.map((w) => w.endMs));
  return normalizeWords(out, { startMs: 0, endMs: endAll, text: src });
}

/** 估算兜底时把中文词进一步拆成单字，与英文/数字按词保留的节奏一致（也避免词典分词忽长忽短） */
function refineEstimateSegments(segs) {
  const out = [];
  for (const seg of segs) {
    const t = String(seg.text || '');
    if (!CJK_RE.test(t)) { out.push(seg); continue; }
    let i = 0;
    while (i < t.length) {
      if (CJK_RE.test(t[i])) {
        out.push({ offset: seg.offset + i, length: 1, text: t[i] });
        i++;
      } else {
        let j = i + 1;
        while (j < t.length && !CJK_RE.test(t[j])) j++;
        out.push({ offset: seg.offset + i, length: j - i, text: t.slice(i, j) });
        i = j;
      }
    }
  }
    return out;
}
/**
 * 无词时间戳时按中文单字、英文/数字词与口播权重估算词时间轴。
 * @param {string} text
 * @param {number} startMs
 * @param {number} endMs
 */
export function estimateWords(text, startMs, endMs) {
  const src = String(text == null ? '' : text);
  const a0 = Number(startMs);
  const b0 = Number(endMs);
  if (!src || !Number.isFinite(a0) || !Number.isFinite(b0)) return [];
  const a = Math.max(0, Math.round(a0));
  const b = Math.max(a + 1, Math.round(b0));
  const segs = refineEstimateSegments(rawWordSegments(src));
  if (!segs.length) return [];
  const weights = segs.map((s) => spokenWeight(s.text));
  const total = weights.reduce((n, w) => n + w, 0) || 1;
  const dur = b - a;
  const words = [];
  let cum = 0;
  for (let i = 0; i < segs.length; i++) {
    const ws = a + Math.round((dur * cum) / total);
    cum += weights[i];
    const we = i === segs.length - 1 ? b : a + Math.round((dur * cum) / total);
    const s = Math.min(b - 1, Math.max(a, ws));
    const e = Math.max(s + 1, Math.min(b, we));
    words.push({
      startMs: s,
      endMs: e,
      text: segs[i].text,
      offset: segs[i].offset,
      length: segs[i].length,
    });
  }
  return normalizeWords(words, { startMs: a, endMs: b, text: src });
}

/**
 * 当前毫秒命中的词序号；早于第一个词返回 -1。
 * 返回最后一个已经开始的词（词间短暂停顿时不闪烁清空）。
 * @param {Array<{startMs:number,endMs:number}>} words
 * @param {number} ms
 */
export function wordIndexAt(words, ms) {
  if (!Array.isArray(words) || !words.length) return -1;
  const t = Number(ms);
  if (!Number.isFinite(t)) return -1;
  let lo = 0;
  let hi = words.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((Number(words[mid].startMs) || 0) <= t) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}
