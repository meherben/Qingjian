/**
 * 文本工具：规范化、分句、摘要、哈希。
 *
 * 分句服务于朗读和标注——两者都需要"一句话"这个粒度，
 * 而 EPUB 原文的标点极不规范，所以这里做的是启发式切分而非严格语法分析。
 */

/** 零宽字符与各种空白统一 */
const ZERO_WIDTH = /[\u200b-\u200f\u202a-\u202e\ufeff]/g;

/**
 * 规范化文本，用于哈希和搜索匹配。不改动原文，只产出比较用的副本。
 * @param {string} s
 */
export function normalize(s) {
  return s
    .replace(ZERO_WIDTH, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * FNV-1a 32 位哈希，base36 输出。用于锚点校验。
 * 不是密码学哈希，只需要"同一段文字得到同一个值"。
 * @param {string} s
 */
export function hashText(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** 句末标点。中日文标点后不加空格，英文标点后要跟空白才算句末 */
const SENTENCE_END = /([。！？…]|[.!?](?=\s|$))["'”’）)]*/g;

/**
 * 把一段文本切成句子。
 * 超长句（无标点的整段）按逗号二次切分，再不行按字数硬切，
 * 否则朗读会因为一句话太长而长时间无反馈。
 * @param {string} text
 * @param {number} [maxLen]
 * @returns {Array<{text:string, start:number, end:number}>}
 */
export function splitSentences(text, maxLen = 180) {
  /** @type {Array<{text:string, start:number, end:number}>} */
  const out = [];
  let cursor = 0;

  SENTENCE_END.lastIndex = 0;
  let m;
  while ((m = SENTENCE_END.exec(text)) !== null) {
    const end = m.index + m[0].length;
    pushRange(text, cursor, end, maxLen, out);
    cursor = end;
  }
  if (cursor < text.length) pushRange(text, cursor, text.length, maxLen, out);

  return out.filter((s) => s.text.trim().length > 0);
}

/**
 * @param {string} text
 * @param {number} from
 * @param {number} to
 * @param {number} maxLen
 * @param {Array<{text:string,start:number,end:number}>} out
 */
function pushRange(text, from, to, maxLen, out) {
  let start = from;
  while (to - start > maxLen) {
    // 在窗口内找最后一个逗号类停顿点
    let cut = -1;
    for (let i = start + maxLen; i > start + maxLen * 0.5; i--) {
      if ('，,；;：:、'.includes(text[i])) { cut = i + 1; break; }
    }
    if (cut < 0) cut = start + maxLen;
    const chunk = text.slice(start, cut);
    if (chunk.trim()) out.push({ text: chunk, start, end: cut });
    start = cut;
  }
  if (to > start) {
    const chunk = text.slice(start, to);
    if (chunk.trim()) out.push({ text: chunk, start, end: to });
  }
}

/**
 * 生成目录用的短标题。
 * @param {string} s
 * @param {number} [max]
 */
export function ellipsize(s, max = 40) {
  const t = normalize(s);
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}
