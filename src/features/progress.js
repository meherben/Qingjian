/**
 * 阅读进度。
 *
 * 存两种坐标：章内百分比（廉价、总能恢复）和文本锚点（精确、抗排版变化）。
 * 恢复时优先用锚点，锚点失效退百分比，两者都失效至少还能回到正确章节。
 */

import { Disposable } from './registry.js';
import { makeAnchor, resolveAnchor } from '../core/anchor.js';
import { get, put } from '../platform/db.js';

/**
 * 取当前阅读位置。优先用 caretRangeFromPoint 拿精确字符位置，
 * 拿不到就退回"视口顶部所在块 + 块内按高度比例估算"。
 * @param {any} ctx
 */
function capture(ctx) {
  const chapterIndex = ctx.view.currentIndex();
  const ratio = ctx.view.ratioInCurrent();
  const cv = ctx.view.chapterView(chapterIndex);

  if (!cv) return { chapterIndex, ratio, anchor: null };

  const scrollerRect = ctx.view.scroller.getBoundingClientRect();
  const probeX = scrollerRect.left + Math.min(120, scrollerRect.width / 2);
  const probeY = scrollerRect.top + 12;

  try {
    const caret = document.caretRangeFromPoint(probeX, probeY);
    if (caret && caret.startContainer) {
      const hit = cv.locate(caret.startContainer, caret.startOffset);
      if (hit) {
        const text = cv.blocks[hit.block] ? cv.blocks[hit.block].textContent || '' : '';
        return { chapterIndex, ratio, anchor: makeAnchor(chapterIndex, hit.block, hit.offset, text, ratio) };
      }
    }
  } catch { /* 穿透 Shadow DOM 失败，走估算路径 */ }

  const blocks = cv.blocks;
  let b = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].getBoundingClientRect().bottom > probeY) { b = i; break; }
  }
  const rect = blocks[b] ? blocks[b].getBoundingClientRect() : null;
  const text = blocks[b] ? blocks[b].textContent || '' : '';
  const offset = rect && rect.height > 0
    ? Math.round(Math.min(1, Math.max(0, (probeY - rect.top) / rect.height)) * text.length)
    : 0;

  return { chapterIndex, ratio, anchor: makeAnchor(chapterIndex, b, offset, text, ratio) };
}

export const progressFeature = {
  id: 'progress',
  deps: [],

  /** @param {any} ctx */
  async activate(ctx) {
    const d = new Disposable();
    const bookId = ctx.book.id;

    const save = async () => {
      try {
        const snap = capture(ctx);
        await put('progress', {
          bookId,
          chapterIndex: snap.chapterIndex,
          ratio: snap.ratio,
          anchor: snap.anchor,
          percent: ctx.view.percent(),
          updatedAt: Date.now(),
        });
        ctx.events.emit('progress:saved', snap);
      } catch (err) {
        console.warn('[reader] 保存进度失败', err);
      }
    };

    // 滚动时按 800ms 防抖落盘，避免每次滚动都写一次 IndexedDB
    let timer = 0;
    d.add(ctx.events.on('view:scroll', () => {
      clearTimeout(timer);
      timer = setTimeout(save, 800);
      ctx.ui.setProgress(ctx.view.percentText());
    }));
    d.add(() => { clearTimeout(timer); });
    d.add(ctx.events.on('view:chapter', () => {
      ctx.ui.setProgress(ctx.view.percentText());
    }));

    // 页面隐藏 / 关闭时必须落盘，否则最后一段阅读会丢
    d.listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') save();
    });
    d.listen(window, 'pagehide', () => { save(); });

    // 恢复上次位置
    const rec = await get('progress', bookId);
    if (rec) {
      d.add(ctx.events.on('view:ready', () => {
        if (rec.anchor && rec.anchor.c === rec.chapterIndex) {
          ctx.view.restoreAnchor(rec.anchor, rec.ratio);
        } else if (rec.chapterIndex > 0 || rec.ratio > 0) {
          ctx.view.scrollToRatio(rec.chapterIndex, rec.ratio);
        }
      }));
    }

    d.add(() => { save(); });
    return d;
  },
};
