/**
 * 离线播放的朗读队列：把导出的章节时间戳（每句带 block/start/end 与 startMs/endMs，
 * 以及可选的词时间戳 words）转成和在线朗读同形的队列条目，供控制条、高亮、断点续读复用。
 *
 * 坐标一致时直接使用导出的 block/start/end；不一致（改过"跳过脚注"选项或换过书源）
 * 时退化到按文本对齐，仍找不到正文对应位置的句子只播不标（unaligned），不丢音频。
 *
 * 词时间戳优先使用导出包里的 words（精确）；旧包或没有词边界的导出包，
 * 在队列构建时按分词与字符权重估算（wordSource='estimated'，可在设置里关闭高亮）。
 */

import { buildQueue } from '../queue.js';
import { normalizeWords, estimateWords } from '../word-timing.js';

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
 * @param {{skipNotes?:boolean, estimateWords?:boolean}} [opt]
 * @returns {Array<{block:number,start:number,end:number,text:string,startMs:number,endMs:number,words:Array<any>,wordSource:'provider'|'estimated'|'none',unaligned?:boolean}>}
 */
export function buildOfflineQueue(cv, timestamps, { skipNotes = true, estimateWords: allowEstimate = true } = {}) {
  const sentences = Array.isArray(timestamps && timestamps.sentences) ? timestamps.sentences : [];
  if (!sentences.length) return [];
  const blocks = cv.blockTexts();
  /** 只有出现坐标对不上的句子时才构建在线队列 */
  let live = null;

  const items = [];
  for (const ts of sentences) {
    const text = String(ts.text == null ? '' : ts.text);
    const startMs = Number(ts.startMs) || 0;
    const endMs = Number(ts.endMs) || 0;
    const base = {
      block: ts.block,
      start: ts.start,
      end: ts.end,
      text,
      startMs,
      endMs,
    };

    // 词时间戳：优先用导出包里的精确词边界，缺失时按句子时长估算
    let words = normalizeWords(ts.words, { startMs, endMs, text });
    let wordSource = words.length ? 'provider' : 'none';
    if (!words.length && allowEstimate && text) {
      const est = estimateWords(text, startMs, endMs);
      if (est.length) {
        words = est;
        wordSource = 'estimated';
      }
    }

    if (coordsValid(blocks, ts)) {
      let start = base.start;
      let end = base.end;
      const piece = blocks[ts.block].slice(base.start, base.end);
      if (piece !== text) {
        // 仅首尾空白不同也会通过 coordsValid：把句子起点挪到真实文本处，
        // 保证词偏移相对 item.start 仍然准确。
        const shift = piece.indexOf(text);
        if (shift >= 0) {
          start = base.start + shift;
          end = start + text.length;
        }
      }
      items.push({ ...base, start, end, words, wordSource });
      continue;
    }

    // 1) 和实时队列对齐（同块同偏移 / 同文本）
    if (!live) live = buildQueue(cv, { skipNotes });
    let hit = live.find((it) => it.block === ts.block && it.start === ts.start && it.end === ts.end);
    if (!hit) hit = live.find((it) => it.block === ts.block && it.text === text);
    if (!hit) hit = live.find((it) => it.text === text);
    // 2) 直接在块文本里找这句话
    if (!hit && text) {
      const idx = blocks.findIndex((b) => typeof b === 'string' && b.includes(text));
      if (idx >= 0) {
        const start = blocks[idx].indexOf(text);
        hit = { block: idx, start, end: start + text.length, text };
      }
    }
    if (hit) {
      items.push({
        block: hit.block,
        start: hit.start,
        end: hit.end,
        text,
        startMs,
        endMs,
        words,
        wordSource,
      });
    } else {
      // 3) 实在对不上：保留时间戳条目不标高亮，音频照常连续
      items.push({ ...base, words, wordSource, unaligned: true });
    }
  }
  items.sort((a, b) => a.startMs - b.startMs);
  return items;
}
