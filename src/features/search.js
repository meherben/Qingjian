/**
 * 全书搜索（顶栏搜索框 + 下拉结果浮层）。
 *
 * 搜索本身在 Worker 里跑（解压 + 扫全文，主线程零负担）。
 * 但 Worker 给的是"纯文本偏移"，主线程的正文是"块 + 块内偏移"，
 * 两套坐标系对不齐。所以这里不传偏移，传"这是本章第几次命中"，
 * 主线程按顺序重新数一遍——只要顺序一致，落点就一致。
 *
 * 界面部分刻意不放进侧栏：搜完要能一眼看到上下文、还能连按回车往下跳，
 * 侧栏一开一合会改正文宽度、让当前页重新排版。
 */

import { Disposable } from './registry.js';
import * as parser from '../platform/parser-client.js';
import { CHANNELS } from '../render/highlights.js';
import { ellipsize } from '../core/text.js';

/** Worker 侧上限，再大列表也没人翻 */
const MAX_HITS = 300;
const DEBOUNCE = 260;
const HINT = '输入关键词，回车跳到第一处，Esc 关闭';

/**
 * 命中前的上下文要贴着命中处，所以截尾部而不是头部
 * @param {string} s
 * @param {number} n
 */
function leadContext(s, n) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? '…' + t.slice(t.length - n) : t;
}

/**
 * 把一章里所有命中位置一次性扫出来。
 * 按 ordinal 取下标即可，省掉"每个命中各扫一遍全章"的平方开销。
 * @param {any} view ChapterView
 * @param {string} query
 * @returns {Array<{block:number, offset:number}>}
 */
function scanRanges(view, query) {
  const q = query.toLowerCase();
  const out = [];
  if (!q) return out;
  const blocks = view.blocks;
  for (let i = 0; i < blocks.length; i++) {
    const text = (blocks[i].textContent || '').toLowerCase();
    let from = 0;
    for (;;) {
      const at = text.indexOf(q, from);
      if (at < 0) break;
      out.push({ block: i, offset: at });
      from = at + Math.max(1, q.length);
    }
  }
  return out;
}

export const searchFeature = {
  id: 'search',
  deps: [],

  /** @param {any} ctx */
  activate(ctx) {
    const d = new Disposable();

    const box = document.getElementById('search-box');
    const input = /** @type {HTMLInputElement|null} */ (document.getElementById('search-input'));
    const clearBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('search-clear'));
    const pop = document.getElementById('search-pop');
    const countEl = pop ? pop.querySelector('.search-pop-count') : null;
    const listEl = document.getElementById('search-results');
    const prevBtn = document.getElementById('search-prev');
    const nextBtn = document.getElementById('search-next');
    const closeBtn = document.getElementById('search-close');

    // 外壳没给搜索框（例如被裁剪过的页面）时安静退出，不拖垮其它功能
    if (!box || !input || !pop || !countEl || !listEl) return d;

    let query = '';
    /** @type {Array<{chapter:number, ordinal:number}>} */
    let hits = [];
    let activeIndex = -1;
    let seq = 0;
    let timer = 0;
    let open = false;
    /** 清空按钮触发的聚焦不该把浮层又弹回来 */
    let suppressOpen = false;

    /** 章节号 → 显示名，优先用真实目录标题 */
    const chapterNames = new Map();
    for (const entry of ctx.book.toc) {
      if (!chapterNames.has(entry.chapterIndex)) chapterNames.set(entry.chapterIndex, entry.label);
    }
    /** @param {number} i */
    const chapterName = (i) => chapterNames.get(i) || '第 ' + (i + 1) + ' 章';

    const syncClear = () => {
      if (clearBtn) clearBtn.hidden = input.value.length === 0;
    };

    const setOpen = (v) => {
      open = v;
      pop.classList.toggle('hidden', !v);
      box.classList.toggle('open', v);
      input.setAttribute('aria-expanded', String(v));
    };

    const clearHighlights = () => {
      ctx.highlights.clear(CHANNELS.SEARCH);
      ctx.highlights.clear(CHANNELS.SEARCH_CURRENT);
    };

    /** @param {string} text */
    const emptyState = (text) => {
      const el = document.createElement('div');
      el.className = 'search-pop-empty';
      el.textContent = text;
      listEl.replaceChildren(el);
    };

    /**
     * 跳到一个命中：章节内所有命中一起点亮，当前那处加深。
     * 连按回车时浮层不收起，方便一路往下看。
     * @param {number} i
     * @param {boolean} [collapse] 点选结果后收起浮层
     */
    const gotoHit = async (i, collapse) => {
      const hit = hits[i];
      if (!hit) return;
      activeIndex = i;
      for (const el of listEl.querySelectorAll('.search-hit')) {
        const on = Number(el.dataset.idx) === i;
        el.classList.toggle('active', on);
        if (on) el.scrollIntoView({ block: 'nearest' });
      }

      await ctx.view.goto(hit.chapter);
      const cv = ctx.view.chapterView(hit.chapter);
      if (!cv) return;

      const positions = scanRanges(cv, query);
      /** @type {Range[]} */
      const all = [];
      let current = null;

      hits.forEach((h, j) => {
        if (h.chapter !== hit.chapter) return;
        const pos = positions[h.ordinal];
        if (!pos) return;
        const range = cv.rangeAt(pos.block, pos.offset, query.length);
        if (!range) return;
        all.push(range);
        if (j === i) current = range;
      });

      ctx.highlights.set(CHANNELS.SEARCH, all);
      if (current) {
        ctx.highlights.set(CHANNELS.SEARCH_CURRENT, [current]);
        const rect = current.getBoundingClientRect();
        const base = ctx.view.scroller.getBoundingClientRect();
        ctx.view.scroller.scrollBy({ top: rect.top - base.top - 80, behavior: 'smooth' });
      }

      if (collapse) setOpen(false);
    };

    const renderHits = () => {
      listEl.replaceChildren();

      if (hits.length === 0) {
        countEl.textContent = '没有找到「' + query + '」';
        emptyState('换个词试试，或检查是否有错别字');
        return;
      }

      const chapters = new Set(hits.map((h) => h.chapter)).size;
      countEl.textContent = '找到 ' + hits.length + ' 处 · ' + chapters + ' 章';

      hits.forEach((hit, i) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'search-hit';
        el.dataset.idx = String(i);

        const ch = document.createElement('span');
        ch.className = 'search-ch';
        ch.textContent = chapterName(hit.chapter);

        const snippet = document.createElement('span');
        snippet.className = 'search-snippet';
        snippet.append(document.createTextNode(leadContext(hit.before, 26) + ' '));
        const mark = document.createElement('em');
        mark.textContent = hit.match;
        snippet.append(mark);
        snippet.append(document.createTextNode(' ' + ellipsize(hit.after, 32)));

        el.append(ch, snippet);
        el.addEventListener('click', () => gotoHit(i, true));
        listEl.appendChild(el);
      });
    };

    /** @param {string} raw */
    const runSearch = async (raw) => {
      query = raw.trim();
      const mine = ++seq;
      activeIndex = -1;
      clearHighlights();

      if (!query) {
        hits = [];
        countEl.textContent = '输入关键词开始搜索';
        emptyState(HINT);
        setOpen(false);
        return;
      }

      setOpen(true);
      countEl.textContent = '搜索中…';
      emptyState('搜索中…');

      /** @type {Array<{chapter:number, ordinal:number}>} */
      let found = [];
      try {
        found = await parser.search(query, MAX_HITS);
      } catch (err) {
        if (mine !== seq) return;
        hits = [];
        countEl.textContent = '搜索失败';
        emptyState('搜索失败：' + (err && err.message));
        return;
      }
      if (mine !== seq) return; // 打字比 Worker 快，丢掉过期结果

      hits = found;
      renderHits();
    };

    /** @param {number} dir */
    const step = (dir) => {
      if (hits.length === 0) return;
      if (activeIndex < 0) activeIndex = dir > 0 ? -1 : 0;
      const next = (activeIndex + dir + hits.length) % hits.length;
      gotoHit(next, false);
    };

    d.listen(input, 'input', () => {
      syncClear();
      clearTimeout(timer);
      timer = setTimeout(() => runSearch(input.value), DEBOUNCE);
    });

    d.listen(input, 'focus', () => {
      if (suppressOpen) {
        suppressOpen = false;
        setOpen(false);
        return;
      }
      setOpen(true);
      if (!query) {
        countEl.textContent = '输入关键词开始搜索';
        emptyState(HINT);
      } else if (listEl.childElementCount === 0) {
        runSearch(query);
      }
    });

    // 输入框还保持着焦点时（比如刚从浮层点关闭），点一下盒子也要能叫回浮层
    d.listen(box, 'mousedown', () => {
      input.focus();
      if (open) return;
      setOpen(true);
      if (!query) {
        countEl.textContent = '输入关键词开始搜索';
        emptyState(HINT);
      }
    });

    d.listen(input, 'keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        // 防抖还没落地就回车：先把这次输入搜出来，再跳第一处
        const typed = input.value.trim();
        if (typed !== query) {
          clearTimeout(timer);
          runSearch(typed).then(() => step(ev.shiftKey ? -1 : 1));
          return;
        }
        step(ev.shiftKey ? -1 : 1);
        return;
      }
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        step(1);
        return;
      }
      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        step(-1);
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (open) setOpen(false);
        input.blur();
      }
    });

    if (clearBtn) {
      d.listen(clearBtn, 'click', () => {
        seq++;
        input.value = '';
        query = '';
        hits = [];
        activeIndex = -1;
        clearTimeout(timer);
        syncClear();
        clearHighlights();
        setOpen(false);
        suppressOpen = true;
        input.focus();
      });
    }

    /** @param {HTMLElement|null} btn @param {(e:Event)=>void} fn */
    const bind = (btn, fn) => {
      if (btn) d.listen(btn, 'click', fn);
    };
    bind(prevBtn, () => step(-1));
    bind(nextBtn, () => step(1));
    bind(closeBtn, () => { setOpen(false); input.blur(); });

    // 点浮层外面收起，但不丢查询词
    d.listen(document, 'mousedown', (ev) => {
      if (!open) return;
      const t = ev.target;
      if (t instanceof Node && (pop.contains(t) || box.contains(t))) return;
      setOpen(false);
    });

    // 焦点已离开输入框（比如刚点过结果）时，Esc 先收浮层，
    // 不要把这次 Esc 继续交给关闭侧栏的逻辑
    d.listen(document, 'keydown', (ev) => {
      if (ev.key !== 'Escape' || !open) return;
      ev.stopImmediatePropagation();
      setOpen(false);
      input.blur();
    });

    d.add(() => clearTimeout(timer));
    d.add(() => { setOpen(false); clearHighlights(); });
    d.add(() => { delete ctx.search; });

    // 供快捷键 (/ 与 Ctrl+F) 调用
    ctx.search = {
      open() {
        setOpen(true);
        input.focus();
        input.select();
        if (query && listEl.childElementCount === 0) runSearch(query);
      },
      close() {
        setOpen(false);
        input.blur();
      },
    };

    syncClear();
    return d;
  },
};
