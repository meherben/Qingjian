/**
 * 朗读队列：把一章切成"一句一条"的待读清单。
 *
 * 为什么不在这里直接遍历 DOM 文本：偏移基准必须和 ChapterView.rangeAt 完全一致，
 * 否则高亮会错位。所以文本切片一律交给 readableSegments（它负责跳过脚注），
 * 这里只做"切句 + 拼偏移"。
 */

import { splitSentences } from '../../core/text.js';

/**
 * @param {import('../../render/chapter-view.js').ChapterView} cv
 * @param {{skipNotes?:boolean}} [opt]
 * @returns {Array<{block:number, start:number, end:number, text:string}>}
 */
export function buildQueue(cv, { skipNotes = true } = {}) {
  /** @type {Array<{block:number, start:number, end:number, text:string}>} */
  const queue = [];
  const blocks = cv.blocks;

  for (let i = 0; i < blocks.length; i++) {
    for (const seg of cv.readableSegments(i, skipNotes)) {
      if (!seg.text.trim()) continue;
      for (const s of splitSentences(seg.text)) {
        if (!s.text.trim()) continue;
        queue.push({
          block: i,
          start: seg.start + s.start,
          end: seg.start + s.end,
          text: s.text,
        });
      }
    }
  }
  return queue;
}

/**
 * 字符位置 → 队列下标。
 *
 * 三种落点都要能接住：
 *   - 落在某句中间 → 从这句开始
 *   - 落在两句之间的空白 → 从后一句开始
 *   - 落在被跳过的块（脚注）里 → 跳到下一个可读块的第一句
 *
 * @param {Array<{block:number, start:number, end:number}>} queue
 * @param {number} block
 * @param {number} offset
 */
export function indexAtOffset(queue, block, offset) {
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    if (item.block === block && offset < item.end) return i;
    if (item.block > block) return i;
  }
  return Math.max(0, queue.length - 1);
}

/**
 * 断点 → 队列下标。按可靠性从高到低试四种匹配：
 *   同块同偏移 → 同块文本前缀 → 全书文本前缀 → 同块就近
 * @param {Array<{block:number, start:number, end:number, text:string}>} queue
 * @param {{block?:number, start?:number, text?:string}} pos
 */
export function findResumeIndex(queue, pos) {
  if (!pos || typeof pos.block !== 'number') return -1;

  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    if (item.block === pos.block && Math.abs(item.start - (pos.start || 0)) <= 2) return i;
  }

  const head = (pos.text || '').slice(0, 12);
  if (head) {
    for (let i = 0; i < queue.length; i++) {
      if (queue[i].block === pos.block && queue[i].text.startsWith(head)) return i;
    }
    for (let i = 0; i < queue.length; i++) {
      if (queue[i].text.startsWith(head)) return i;
    }
  }

  return indexAtOffset(queue, pos.block, pos.start || 0);
}

/**
 * 段落跳转的目标下标。
 *
 * 队列是一句一条，但每条都记着所属块号，所以"段落边界"就是块号变化的位置，
 * 不需要另建索引。往前时先退回本段第一句再跨段，
 * 这样在长段中间按"上一段"不会直接跳到上一段的开头、把本段前半截漏掉。
 *
 * @param {Array<{block:number}>} queue
 * @param {number} cursor 当前句下标
 * @param {number} delta +1 下一段，-1 上一段
 * @returns {number} 目标下标；-1 表示已经是本章第一段 / 最后一段
 */
export function blockTarget(queue, cursor, delta) {
  if (queue.length === 0) return -1;
  const from = Math.min(queue.length - 1, Math.max(0, cursor));
  const block = queue[from].block;

  if (delta > 0) {
    for (let i = from + 1; i < queue.length; i++) {
      if (queue[i].block !== block) return i;
    }
    return -1;
  }

  let head = from;
  while (head > 0 && queue[head - 1].block === block) head--;
  // 已经在第一段中间：退回本段开头比"什么都别做"更有用
  if (head === 0) return from > 0 ? 0 : -1;

  const prev = queue[head - 1].block;
  let target = head - 1;
  while (target > 0 && queue[target - 1].block === prev) target--;
  return target;
}
