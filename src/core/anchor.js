/**
 * 锚点：把"读到哪儿了"编码成能跨字号、跨主题、跨版本存活的坐标。
 *
 * 为什么不用 CFI：EPUB CFI 依赖原文档的节点路径，一旦清洗脚本改动了 DOM 结构
 * （去掉 <script>、合并空白、解包 <div>），CFI 就全部失效。
 * 这里用 (章节, 块序号, 块内字符偏移, 块文本哈希) 四元组：
 *   - 章节和块序号定位到粗粒度
 *   - 字符偏移定位到细粒度
 *   - 文本哈希用来校验，不匹配就做邻近模糊匹配
 * 代价是极端情况（整章重排）会漂移到附近段落，收益是绝大多数情况下稳定。
 */

import { normalize, hashText } from './text.js';

/**
 * @typedef {{c:number, b:number, o:number, h:string, p:number}} Anchor
 * c 章节序号 / b 块序号 / o 块内字符偏移 / h 块文本哈希 / p 全章百分比（0-1，兜底用）
 */

/**
 * @param {number} chapterIndex
 * @param {number} blockIndex
 * @param {number} offset
 * @param {string} blockText
 * @param {number} percent
 * @returns {Anchor}
 */
export function makeAnchor(chapterIndex, blockIndex, offset, blockText, percent) {
  return {
    c: chapterIndex,
    b: blockIndex,
    o: Math.max(0, offset | 0),
    h: hashText(normalize(blockText).slice(0, 64)),
    p: Math.min(1, Math.max(0, percent || 0)),
  };
}

/**
 * 在给定块文本数组里还原锚点。
 * @param {Anchor} anchor
 * @param {string[]} blocks 每块的纯文本
 * @returns {{block:number, offset:number, exact:boolean}}
 */
export function resolveAnchor(anchor, blocks) {
  if (!blocks.length) return { block: 0, offset: 0, exact: false };

  const clamp = (i) => Math.min(blocks.length - 1, Math.max(0, i));
  const b = clamp(anchor.b);

  // 1. 原位命中
  if (hashText(normalize(blocks[b]).slice(0, 64)) === anchor.h) {
    return { block: b, offset: Math.min(anchor.o, blocks[b].length), exact: true };
  }

  // 2. 邻近块命中（章节前部插入了广告页、版权页之类会导致整体位移）
  for (let d = 1; d <= 3; d++) {
    for (const i of [b - d, b + d]) {
      if (i < 0 || i >= blocks.length) continue;
      if (hashText(normalize(blocks[i]).slice(0, 64)) === anchor.h) {
        return { block: i, offset: Math.min(anchor.o, blocks[i].length), exact: true };
      }
    }
  }

  // 3. 全章按前缀相似度找最像的块
  const target = normalize(blocks[b]).slice(0, 24);
  if (target) {
    let best = -1;
    let bestScore = 0;
    blocks.forEach((t, i) => {
      const s = commonPrefix(normalize(t), target);
      if (s > bestScore) { bestScore = s; best = i; }
    });
    if (best >= 0 && bestScore >= 8) {
      return { block: best, offset: Math.min(anchor.o, blocks[best].length), exact: false };
    }
  }

  // 4. 全部失败：按百分比落到最接近的块
  const guess = clamp(Math.round(anchor.p * (blocks.length - 1)));
  return { block: guess, offset: 0, exact: false };
}

/**
 * @param {string} a
 * @param {string} b
 */
function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length, 32);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}
