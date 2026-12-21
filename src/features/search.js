/**
 * 全书搜索（顶栏搜索框 + 下拉结果浮层）。
 *
 * 搜索本身在 Worker 里跑（解压 + 扫全文，主线程零负担）。
 * Worker 和主线程共用 core/search.js 的匹配器，保证"本章第几次命中"的序号一致。
 *
 * 支持：大小写敏感、正则表达式、全词匹配、限定章节、搜索历史。
 */

import { Disposable } from './registry.js';
import * as parser from '../platform/parser-client.js';
import { CHANNELS } from '../render/highlights.js';
import { ellipsize } from '../core/text.js';
import { findMatches, compileSearch } from '../core/search.js';

/** Worker 侧上限，再大列表也没人翻 */
const MAX_HITS = 300;
const DEBOUNCE = 260;
const HINT = '输入关键词，回车跳到第一处，Esc 关闭';
const HISTORY_KEY = 'qingjian.search.history';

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
 * 与 Worker 的 searchChapters 使用同一个 findMatches。
 * @param {any} view ChapterView
 * @param {string} query
 * @param {any} opts
 * @returns {Array<{block:number, offset:number, length:number}>}
 */
function scanRanges(view, query, opts) {
  const out = [];
  if (!query) return out;
  const blocks = view.blocks;
  for (let i = 0; i < blocks.length; i++) {
    const text = blocks[i].textContent || '';
    const found = findMatches(text, query, opts);
    for (const m of found) out.push({ block: i, offset: m.index, length: m.length });
  }
  return out;
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string').slice(0, 12) : [];
  } catch { return []; }
}

function saveHistory(arr) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(arr.slice(0, 12))); } catch { /* noop */ }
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
    const caseBtn = document.getElementById('search-case');
    const regexBtn = document.getElementById('search-regex');
    const wordBtn = document.getElementById('search-word');
    const scopeSel = /** @type {HTMLSelectElement|null} */ (document.getElementById('search-scope'));
    const historyEl = document.getElementById('search-history');

    if (!box || !input || !pop || !countEl || !listEl) return d;

    const options = {
      caseSensitive: false,
      regex: false,
      wholeWord: false,
      scope: null,
    };

    let query = '';
    /** @type {Array<{chapter:number, ordinal:number}>} */
    let hits = [];
    let activeIndex = -1;
    let seq = 0;
    let timer = 0;
    let open = false;
    /** 清空按钮触发的聚焦不该把浮层又弹回来 */
    let suppressOpen = false;
    let history = loadHistory();

    /** 章节号 → 显示名，优先用真实目录标题 */
    const chapterNames = new Map();
    for (const entry of ctx.book.toc) {
      if (!chapterNames.has(entry.chapterIndex)) chapterNames.set(entry.chapterIndex, entry.label);
    }
    /** @param {number} i */
    const chapterName = (i) => chapterNames.get(i) || '第 ' + (i + 1) + ' 章';

    // 章节范围下拉
    if (scopeSel) {
      scopeSel.replaceChildren();
      const all = document.createElement('option');
      all.value = '';
      all.textContent = '全书';
      scopeSel.appendChild(all);
      for (let i = 0; i < ctx.book.chapters.length; i++) {
        const o = document.createElement('option');
        o.value = String(i);
        o.textContent = (i + 1) + '. ' + chapterName(i);
        scopeSel.appendChild(o);
      }
      scopeSel.value = '';
      scopeSel.addEventListener('change', () => {
        options.scope = scopeSel.value === '' ? null : Number(scopeSel.value);
        if (query) runSearch(query);
      });
    }

    const syncOptionButtons = () => {
      if (caseBtn) caseBtn.classList.toggle('active', options.caseSensitive);
      if (regexBtn) regexBtn.classList.toggle('active', options.regex);
      if (wordBtn) wordBtn.classList.toggle('active', options.wholeWord);
      if (caseBtn) caseBtn.setAttribute('aria-pressed', String(options.caseSensitive));
      if (regexBtn) regexBtn.setAttribute('aria-pressed', String(options.regex));
      if (wordBtn) wordBtn.setAttribute('aria-pressed', String(options.wholeWord));
    };

    const toggleOption = (key) => {
      options[key] = !options[key];
      syncOptionButtons();
      if (query) runSearch(query);
    };
    if (caseBtn) d.listen(caseBtn, 'click', () => toggleOption('caseSensitive'));
    if (regexBtn) d.listen(regexBtn, 'click', () => toggleOption('regex'));
    if (wordBtn) d.listen(wordBtn, 'click', () => toggleOption('wholeWord'));
    syncOptionButtons();

    const addHistory = (q) => {
      history = [q, ...history.filter((x) => x !== q)].slice(0, 12);
      saveHistory(history);
      renderHistory();
    };

    const renderHistory = () => {
      if (!historyEl) return;
      historyEl.replaceChildren();
      if (!history.length) { historyEl.hidden = true; return; }
      historyEl.hidden = false;
      const label = document.createElement('span');
      label.className = 'search-history-label';
      label.textContent = '最近';
      historyEl.appendChild(label);
      for (const q of history) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'search-history-item';
        b.textContent = q.length > 16 ? q.slice(0, 15) + '…' : q;
        b.title = q;
        b.addEventListener('click', () => {
          input.value = q;
          syncClear();
          clearTimeout(timer);
          runSearch(q);
          input.focus();
        });
        historyEl.appendChild(b);
      }
    };

    const syncClear = () => {
      if (clearBtn) clearBtn.hidden = input.value.length === 0;
    };

    const setOpen = (v) => {
      open = v;
      pop.classList.toggle('hidden', !v);
      box.classList.toggle('open', v);
      input.setAttribute('aria-expanded', String(v));
      if (v) renderHistory();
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

      const positions = scanRanges(cv, query, options);
      /** @type {Range[]} */
      const all = [];
      let current = null;

      hits.forEach((h, j) => {
        if (h.chapter !== hit.chapter) return;
        const pos = positions[h.ordinal];
        if (!pos) return;
        const range = cv.rangeAt(pos.block, pos.offset, pos.length);
        if (!range) return;
        all.push(range);
        if (j === i) current = range;
      });

      ctx.highlights.set(CHANNELS.SEARCH, all);
      if (current) {
        ctx.highlights.set(CHANNELS.SEARCH_CURRENT, [current]);
        if (cv.paged) {
          cv.revealRange(current);
        } else {
          const rect = current.getBoundingClientRect();
          const base = ctx.view.scroller.getBoundingClientRect();
          ctx.view.scroller.scrollBy({ top: rect.top - base.top - 80, behavior: 'smooth' });
        }
      }

      if (collapse) setOpen(false);
    };

    const renderHits = () => {
      listEl.replaceChildren();

      if (hits.length === 0) {
        countEl.textContent = '没有找到「' + query + '」';
        emptyState('换个词试试，或调整选项与搜索范围');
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

      try {
        compileSearch(query, options);
      } catch (err) {
        hits = [];
        setOpen(true);
        countEl.textContent = '正则表达式无效';
        emptyState('正则表达式无效：' + ((err && err.message) || err));
        return;
      }

      addHistory(query);
      setOpen(true);
      countEl.textContent = '搜索中…';
      emptyState('搜索中…');

      /** @type {Array<{chapter:number, ordinal:number}>} */
      let found = [];
      try {
        found = await parser.search(query, MAX_HITS, options);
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
        renderHistory();
      } else if (listEl.childElementCount === 0) {
        runSearch(query);
      }
    });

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
        const typed = input.value.trim();
        if (typed !== query) {
          clearTimeout(timer);
          runSearch(typed).then(() => step(ev.shiftKey ? -1 : 1));
          return;
        }
        step(ev.shiftKey ? -1 : 1);
        return;
      }
      if (ev.key === 'ArrowDown') { ev.preventDefault(); step(1); return; }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); step(-1); return; }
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

    const bind = (btn, fn) => { if (btn) d.listen(btn, 'click', fn); };
    bind(prevBtn, () => step(-1));
    bind(nextBtn, () => step(1));
    bind(closeBtn, () => { setOpen(false); input.blur(); });

    d.listen(document, 'mousedown', (ev) => {
      if (!open) return;
      const t = ev.target;
      if (t instanceof Node && (pop.contains(t) || box.contains(t))) return;
      setOpen(false);
    });

    d.listen(document, 'keydown', (ev) => {
      if (ev.key !== 'Escape' || !open) return;
      ev.stopImmediatePropagation();
      setOpen(false);
      input.blur();
    });

    d.add(() => clearTimeout(timer));
    d.add(() => { setOpen(false); clearHighlights(); });
    d.add(() => { delete ctx.search; });

    ctx.search = {
      open() {
        setOpen(true);
        input.focus();
        input.select();
        if (query && listEl.childElementCount === 0) runSearch(query);
      },
      close() { setOpen(false); input.blur(); },
    };

    syncClear();
    renderHistory();
    return d;
  },
};
