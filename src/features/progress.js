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

  // 分页模式：章节内容是横向滚动的多栏，caretRangeFromPoint 在页边距/视口角落不可靠，
  // 直接找当前页最左上方可见的正文块作为锚点；页码比例另存，锚点失效时按页恢复。
  if (cv.paged) {
    // 按分页内容坐标系找当前页最前面的块；不能看整个块的包围盒，
    // 跨栏的长段落包围盒会横跨多页，必须逐个检查 getClientRects 的片段。
    const m = cv._pageMetrics ? cv._pageMetrics() : null;
    const page = cv.currentPage();
    const step = m ? m.step : (cv.stage.clientWidth || 1);
    const w = m ? m.w : (cv.stage.clientWidth || 1);
    const colW = m ? m.colW : w;
    const gap = m ? m.gap : 0;
    const pageLeft = page * step;
    const cr = cv.content.getBoundingClientRect();
    const blocks = cv.blocks;
    let best = null;
    for (let i = 0; i < blocks.length; i++) {
      const rects = blocks[i].getClientRects();
      for (let j = 0; j < rects.length; j++) {
        const r = rects[j];
        if (r.width <= 0 || r.height <= 0) continue;
        const x = r.left - cr.left;
        // 只看片段起点：上一页末栏的块右边缘正好落在 pageLeft，按重叠判断会误选上一页。
        if (x < pageLeft - 1 || x >= pageLeft + w - 1) continue;
        const y = r.top - cr.top;
        if (y + r.height < -1 || y > (m ? (cv.stage.clientHeight || 1) : (r.height + 1))) continue;
        const col = Math.floor(Math.max(0, x + 1) / Math.max(1, colW + gap));
        const key = col * 1e6 + y;
        if (!best || key < best.key) best = { i, key };
      }
    }
    if (best) {
      const text = blocks[best.i].textContent || '';
      const offset = cv.offsetAtPage ? cv.offsetAtPage(best.i, page) : 0;
      return { chapterIndex, ratio, anchor: makeAnchor(chapterIndex, best.i, offset, text, ratio) };
    }
    return { chapterIndex, ratio, anchor: null };
  }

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

/**
 * 用外部给的字符位置当锚点（朗读暂停 / 停止时用）。
 *
 * 朗读只在本句滚出视口时才滚动，视口顶部往往比正在念的那句靠前几十行，
 * 用 capture() 会把进度记到句子之前，重开这本书就得往回找。
 * 所以这里直接用调用方给的位置。前提是那一章还挂着——
 * 视图已卸载就退回 capture，宁可粗一点也不能写一个错的位置。
 *
 * @param {any} ctx
 * @param {{chapterIndex:number, block:number, offset:number}} hint
 */
function captureAt(ctx, hint) {
  const cv = ctx.view.chapterView(hint.chapterIndex);
  const blocks = cv ? cv.blocks : null;
  if (!cv || !blocks || !blocks[hint.block]) return capture(ctx);

  const text = blocks[hint.block].textContent || '';
  const offset = Math.min(Math.max(0, hint.offset | 0), text.length);
  // 章内比例：正在看这一章就沿用视口比例；否则按块号估一个，只为进度条不跳变
  const ratio = ctx.view.currentIndex() === hint.chapterIndex
    ? ctx.view.ratioInCurrent()
    : Math.min(1, hint.block / Math.max(1, blocks.length));
  const percent = Math.min(1, Math.max(0, (hint.chapterIndex + ratio) / Math.max(1, ctx.view.count)));

  return {
    chapterIndex: hint.chapterIndex,
    ratio,
    percent,
    anchor: makeAnchor(hint.chapterIndex, hint.block, offset, text, ratio),
  };
}

export const progressFeature = {
  id: 'progress',
  deps: [],

  /** @param {any} ctx */
  async activate(ctx) {
    const d = new Disposable();
    const bookId = ctx.book.id;

    // 已经走过"离页落盘"就上锁。跳转前后 pagehide / visibilitychange 还会来，
    // 那两次按视口顶部记，会把刚写好的"正在念的那一句"盖回去。
    let leaving = false;

    /**
     * 落盘一次。hint 是朗读给的位置，没给就按视口顶部记。
     * @param {{chapterIndex:number, block:number, offset:number}|null} [hint]
     */
    const save = async (hint) => {
      try {
        const snap = hint ? captureAt(ctx, hint) : capture(ctx);
        await put('progress', {
          bookId,
          chapterIndex: snap.chapterIndex,
          ratio: snap.ratio,
          anchor: snap.anchor,
          percent: snap.percent == null ? ctx.view.percent() : snap.percent,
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
      timer = setTimeout(() => { if (!leaving) save(); }, 800);
      ctx.ui.setProgress(ctx.view.percentText());
    }));
    d.add(() => { clearTimeout(timer); });
    d.add(ctx.events.on('view:chapter', () => {
      ctx.ui.setProgress(ctx.view.percentText());
    }));

    // 朗读暂停 / 停止时立刻落盘。它带着"正在念哪一句"，比视口顶部准；
    // 顺手取消滚动防抖，免得 800ms 后的那次用视口顶部把这条覆盖回去。
    d.add(ctx.events.on('progress:capture', (hint) => {
      clearTimeout(timer);
      timer = 0;
      ctx.ui.setProgress(ctx.view.percentText());
      return save(hint || null);
    }));

    // 返回书架前必落一次盘（boot 会 await 它再跳转）。
    // 注册顺序有意义：本功能先激活，所以先写视口位置；
    // 朗读后激活，它写的那一句会把这里覆盖掉——正文在念，句子位置才是真的。
    d.add(ctx.flush.register(async () => {
      leaving = true;
      clearTimeout(timer);
      timer = 0;
      await save();
    }));

    // 页面隐藏 / 关闭时必须落盘，否则最后一段阅读会丢
    d.listen(document, 'visibilitychange', () => {
      if (!leaving && document.visibilityState === 'hidden') save();
    });
    d.listen(window, 'pagehide', () => { if (!leaving) save(); });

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
