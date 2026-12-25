/**
 * 离线播放的朗读队列：把导出的章节时间戳（每句带 block/start/end 与 startMs/endMs）
 * 转成和在线朗读同形的队列条目，供控制条、高亮、断点续读复用。
 *
 * 坐标一致时直接使用导出的 block/start/end；不一致（改过"跳过脚注"选项或换过书源）
 * 时退化到按文本对齐，仍找不到正文对应位置的句子只播不标（unaligned），不丢音频。
 */

import { buildQueue } from '../queue.js';

/**
 * @param {string[]} blocks 当前章节各块纯文本（ChapterView.blockTexts()）
 * @param {{block:number,start:number,end:number,text:string}} ts
 */
function coordsValid(blocks, ts) {
  const text = blocks[ts.block];
  if (typeof text !== 'string') return false;
  if (ts.start < 0 || ts.end > text.length || ts.end <= ts.start) return false;
  const piece = text.slice(ts.start, ts.end);
  return piece === ts.text || piece.trim() === String(ts.text).trim();
}

/**
 * @param {any} cv ChapterView
 * @param {{sentences:Array<any>}} timestamps 导出的章节时间戳
 * @param {{skipNotes?:boolean}} [opt]
 * @returns {Array<{block:number,start:number,end:number,text:string,startMs:number,endMs:number,unaligned?:boolean}>}
 */
export function buildOfflineQueue(cv, timestamps, { skipNotes = true } = {}) {
  const sentences = Array.isArray(timestamps && timestamps.sentences) ? timestamps.sentences : [];
  if (!sentences.length) return [];
  const blocks = cv.blockTexts();
  /** 只有出现坐标对不上的句子时才构建在线队列 */
  let live = null;

  const items = [];
  for (const ts of sentences) {
    const base = {
      block: ts.block,
      start: ts.start,
      end: ts.end,
      text: ts.text,
      startMs: Number(ts.startMs) || 0,
      endMs: Number(ts.endMs) || 0,
    };
    if (coordsValid(blocks, ts)) {
      items.push(base);
      continue;
    }

    // 1) 和实时队列对齐（同块同偏移 / 同文本）
    if (!live) live = buildQueue(cv, { skipNotes });
    let hit = live.find((it) => it.block === ts.block && it.start === ts.start && it.end === ts.end);
    if (!hit) hit = live.find((it) => it.block === ts.block && it.text === ts.text);
    if (!hit) hit = live.find((it) => it.text === ts.text);
    // 2) 直接在块文本里找这句话
    if (!hit && ts.text) {
      const idx = blocks.findIndex((b) => typeof b === 'string' && b.includes(ts.text));
      if (idx >= 0) {
        const start = blocks[idx].indexOf(ts.text);
        hit = { block: idx, start, end: start + ts.text.length, text: ts.text };
      }
    }
    if (hit) {
      items.push({
        block: hit.block,
        start: hit.start,
        end: hit.end,
        text: ts.text,
        startMs: base.startMs,
        endMs: base.endMs,
      });
    } else {
      // 3) 实在对不上：保留时间戳条目不标高亮，音频照常连续
      items.push({ ...base, unaligned: true });
    }
  }
  items.sort((a, b) => a.startMs - b.startMs);
  return items;
}