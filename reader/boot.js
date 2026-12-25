/**
 * 阅读器启动与装配。
 *
 * 这个文件是唯一知道"所有零件怎么拼在一起"的地方。
 * 各层之间只通过这里的 ctx 对象交互，谁都不 import 谁——
 * 删掉 features/tts 整个目录，其他代码一行都不用改。
 */

import * as parser from '../src/platform/parser-client.js';
import { createChapterSheet, applySettings, DEFAULT_SETTINGS } from '../src/render/theme.js';
import { Highlighter } from '../src/render/highlights.js';
import { Virtualizer } from '../src/render/virtualizer.js';
import { ChapterView } from '../src/render/chapter-view.js';
import { buildChapter } from '../src/render/sanitize.js';
import { Registry } from '../src/features/registry.js';
import { EventBus } from '../src/core/events.js';
import { resolveAnchor } from '../src/core/anchor.js';
import { TtsCache } from '../src/features/tts/cache.js';
import * as db from '../src/platform/db.js';
import * as capability from '../src/platform/capability.js';

import { tocFeature } from '../src/features/toc.js';
import { progressFeature } from '../src/features/progress.js';
import { searchFeature } from '../src/features/search.js';
import { shortcutsFeature } from '../src/features/shortcuts.js';
import { settingsFeature } from '../src/features/settings.js';
import { ttsFeature } from '../src/features/tts/index.js';
import { audioExportFeature } from '../src/features/tts/export/audio-export.js';
import { notesFeature } from '../src/features/notes.js';
import { footnotesFeature } from '../src/features/footnotes.js';

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
  css: 'text/css', ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
};

/** @param {string} path */
function mimeOf(path) {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

// ── 设置存储 ────────────────────────────────────────────
const settings = { ...DEFAULT_SETTINGS };
const settingsListeners = new Set();

const settingsApi = {
  get: () => settings,
  /** @param {Partial<typeof DEFAULT_SETTINGS>} patch */
  set(patch) {
    Object.assign(settings, patch);
    applySettings(settings);
    for (const [k, v] of Object.entries(patch)) {
      db.saveSetting(k, v).catch(() => { /* 设置写失败不值得打断阅读 */ });
    }
    for (const fn of settingsListeners) fn(patch);
  },
  /** @param {(patch:any)=>void} fn */
  subscribe(fn) {
    settingsListeners.add(fn);
    return () => settingsListeners.delete(fn);
  },
};

// ── 外壳 UI ────────────────────────────────────────────
const el = {
  scroller: document.getElementById('scroller'),
  panel: document.getElementById('panel'),
  panelTitle: document.querySelector('.panel-title'),
  panelBody: document.querySelector('.panel-body'),
  panelClose: document.querySelector('.panel-close'),
  pin: document.querySelector('#panel .panel-pin'),
  drawer: document.getElementById('drawer'),
  drawerTitle: document.querySelector('#drawer .panel-title'),
  drawerBody: document.querySelector('#drawer .panel-body'),
  drawerClose: document.querySelector('#drawer .panel-close'),
  actions: document.getElementById('tb-actions'),
  bookTitle: document.getElementById('book-title'),
  toolbar: document.getElementById('toolbar'),
  progressBar: document.querySelector('#progress-bar > i'),
  statusText: document.getElementById('status-text'),
  chapterText: document.getElementById('chapter-text'),
  progressText: document.getElementById('progress-text'),
  toast: document.getElementById('toast'),
  back: document.getElementById('btn-back'),
};

/** 顶栏按钮图标。功能只提供文字标签，图标在这里按 id 配。 */
const ICONS = {
  toc: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 4.2h10M3 8h10M3 11.8h6"/></svg>',
  search: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7.1" cy="7.1" r="4.1"/><path d="M10.2 10.2l3.2 3.2"/></svg>',
  settings: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="2.1"/><path d="M8 1.9v1.7M8 12.4v1.7M1.9 8h1.7M12.4 8h1.7M3.7 3.7l1.2 1.2M11.1 11.1l1.2 1.2M12.3 3.7l-1.2 1.2M4.9 11.1l-1.2 1.2"/></svg>',
  notes: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 3.2h6.2l2.8 2.8v6.8H3.5z"/><path d="M9.6 3.2v2.9h2.9M5.5 8.4h5M5.5 10.9h3.5"/></svg>',
  tts: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.6 6.3h2.2L9.3 3.5v9L5.8 9.7H3.6z"/><path d="M11.3 6.1a2.7 2.7 0 010 3.8"/></svg>',
  audioExport: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8v3.2M6.3 5.8v6.4M9.7 4v8M13 6.8v4.4"/></svg>',
};

let openPanelId = null;
let openDrawerId = null;
/** 被固定的面板。固定后点目录跳转不会再自动收起 */
const pinnedPanels = new Set();
/** @type {Map<string, {title:string, render:(c:HTMLElement)=>void, side?:'left'|'right', pinnable?:boolean}>} */
const panels = new Map();

let toastTimer = 0;

/** @param {string} id @param {boolean} on */
function setToolbarButtonActive(id, on) {
  for (const b of el.actions.querySelectorAll('.tb-icon-btn')) {
    if (b.dataset.panel === id) b.classList.toggle('active', on);
  }
}

/** 固定按钮只在"可固定"的当前面板上出现 */
function syncPinButton() {
  const def = openPanelId ? panels.get(openPanelId) : null;
  const show = !!(def && def.pinnable);
  el.pin.hidden = !show;
  const on = show && !!openPanelId && pinnedPanels.has(openPanelId);
  el.pin.classList.toggle('on', on);
  el.pin.setAttribute('aria-pressed', on ? 'true' : 'false');
}

const ui = {
  registerPanel(id, def) { panels.set(id, def); },

  unregisterPanel(id) {
    panels.delete(id);
    if (openPanelId === id) ui.closePanel(id);
    if (openDrawerId === id) ui.closeDrawer(id);
  },

  /** @param {string} id */
  openPanel(id) {
    const def = panels.get(id);
    if (!def) return;
    if (def.side === 'right') { ui.openDrawer(id, def); return; }
    openPanelId = id;
    el.panelTitle.textContent = def.title;
    el.panel.classList.remove('hidden');
    def.render(el.panelBody);
    setToolbarButtonActive(id, true);
    syncPinButton();
    if (ui.onPanelToggle) ui.onPanelToggle();
  },

  /**
   * 右侧抽屉：浮在正文上，不改版心宽度，所以不用作废高度缓存。
   * @param {string} id
   * @param {{title:string, render:(c:HTMLElement)=>void}} def
   */
  openDrawer(id, def) {
    openDrawerId = id;
    el.drawerTitle.textContent = def.title;
    el.drawerBody.replaceChildren();
    el.drawer.classList.remove('hidden');
    el.drawer.setAttribute('aria-hidden', 'false');
    def.render(el.drawerBody);
    setToolbarButtonActive(id, true);
  },

  /** @param {string} [id] */
  closeDrawer(id) {
    if (!openDrawerId || (id && id !== openDrawerId)) return;
    const closed = openDrawerId;
    openDrawerId = null;
    el.drawer.classList.add('hidden');
    el.drawer.setAttribute('aria-hidden', 'true');
    setToolbarButtonActive(closed, false);
    setTimeout(() => {
      if (openDrawerId === null) el.drawerBody.replaceChildren();
    }, 240);
  },

  /** @param {string} [id] 省略 id 时把左侧面板和右侧抽屉一起收起 */
  closePanel(id) {
    if (id && id === openDrawerId) { ui.closeDrawer(id); return; }
    if (openPanelId && (!id || id === openPanelId)) {
      const closed = openPanelId;
      openPanelId = null;
      el.panel.classList.add('hidden');
      setToolbarButtonActive(closed, false);
      syncPinButton();
      // 收起动画结束后再清空，避免内容在动画中途消失造成闪烁
      setTimeout(() => {
        if (openPanelId === null) el.panelBody.replaceChildren();
      }, 240);
      if (ui.onPanelToggle) ui.onPanelToggle();
    }
    if (!id) ui.closeDrawer();
  },

  /** @param {string} id */
  togglePanel(id) {
    const def = panels.get(id);
    if (def && def.side === 'right') {
      if (openDrawerId === id) ui.closeDrawer(id);
      else ui.openPanel(id);
      return;
    }
    if (openPanelId === id) ui.closePanel(id);
    else ui.openPanel(id);
  },

  panelOpen: () => openDrawerId || openPanelId,

  drawerOpen: () => openDrawerId,

  /** @param {string} id @param {boolean} on */
  setPinned(id, on) {
    if (on) pinnedPanels.add(id);
    else pinnedPanels.delete(id);
    if (openPanelId === id) syncPinButton();
  },

  /** @param {string} id */
  isPinned(id) { return pinnedPanels.has(id); },

  /** @param {string|null} id */
  togglePin(id) {
    if (!id) return;
    const on = !pinnedPanels.has(id);
    ui.setPinned(id, on);
    if (ui.onPin) ui.onPin(id, on);
  },

  /**
   * 固定状态变化时通知功能层（目录用它把状态写进设置）。
   * @type {null | ((id:string, on:boolean)=>void)}
   */
  onPin: null,

  /**
   * 面板开合会改变正文可用宽度，进而改变所有章节的高度。
   * 由 boot 在 view 就绪后挂上，负责作废高度缓存并复位阅读位置。
   * @type {null | (()=>void)}
   */
  onPanelToggle: null,

  /**
   * @param {{id:string, label:string, title?:string, onClick:()=>void}} opt
   * @returns {()=>void} 移除
   */
  addToolbarButton(opt) {
    const b = document.createElement('button');
    b.className = 'tb-icon-btn';
    b.title = opt.title || opt.label;
    b.dataset.panel = opt.id;
    if (ICONS[opt.id]) b.insertAdjacentHTML('afterbegin', ICONS[opt.id]);
    const span = document.createElement('span');
    span.textContent = opt.label;
    b.appendChild(span);
    b.addEventListener('click', opt.onClick);
    el.actions.appendChild(b);
    return () => b.remove();
  },

  /**
   * 单独控制某个顶栏按钮的选中态。
   * 面板类按钮由 openPanel/closePanel 统一管，但朗读控制条不是面板，
   * 需要自己上报"我开着呢"。
   * @param {string} id
   * @param {boolean} on
   */
  setToolbarActive(id, on) {
    const b = el.actions.querySelector('.tb-icon-btn[data-panel="' + id + '"]');
    if (b) b.classList.toggle('active', !!on);
  },

  setStatus(text) { el.statusText.textContent = text; },
  setProgress(text) { el.progressText.textContent = text; },
  setTtsState() { /* 供功能上报状态，当前由状态栏承担展示 */ },

  toast(message) {
    el.toast.textContent = message;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2600);
  },
};

el.panelClose.addEventListener('click', () => ui.closePanel(openPanelId || undefined));
el.pin.addEventListener('click', () => ui.togglePin(openPanelId));
el.drawerClose.addEventListener('click', () => ui.closeDrawer());

/** 返回书架前要跑的落盘动作，由 main() 注入（功能通过 ctx.flush 注册进来） */
let leaveFlush = null;

el.back.addEventListener('click', async () => {
  el.back.disabled = true;
  // IndexedDB 写入是异步的，直接 location.href 会把没提交的事务连页面一起丢掉，
  // 于是"退回书架再打开"就回到了上次的位置。先等落盘跑完再走。
  try {
    if (leaveFlush) await leaveFlush();
  } catch (err) {
    console.warn('[reader] 离页落盘失败', err);
  }
  location.href = '../library/index.html';
});

// ── 启动 ───────────────────────────────────────────────
(async function main() {
  const params = new URLSearchParams(location.search);
  const bookId = params.get('book');
  if (!bookId) {
    location.replace('../library/index.html');
    return;
  }

  el.scroller.innerHTML = '<div class="skeleton">正在打开…</div>';

  try {
    const saved = await db.loadSettings();
    Object.assign(settings, saved);
    applySettings(settings);

    const buffer = await db.loadBookFile(bookId);
    // 书名兜底：Markdown 可能一个标题都没有，只能靠导入时记下的书名
    const record = await db.get('books', bookId).catch(() => null);
    const bookData = await parser.open(buffer, record ? record.title : '');

    const book = {
      id: bookId,
      meta: bookData.meta,
      chapters: bookData.chapters,
      toc: bookData.toc,
    };

    document.title = book.meta.title + ' · 阅读';
    el.bookTitle.textContent = book.meta.title + (book.meta.creator ? ' — ' + book.meta.creator : '');
    el.scroller.replaceChildren();

    // 更新书架排序用的最近打开时间，失败无所谓
    db.touchBook(bookId).catch(() => { /* noop */ });

    // ── 渲染基础设施 ──
    const sheet = createChapterSheet();
    const highlights = new Highlighter();
    const events = new EventBus();

    const virtualizer = new Virtualizer(el.scroller, { estimate: 900 });
    virtualizer.setCount(book.chapters.length);

    /** @type {Map<number, ChapterView>} */
    const mounted = new Map();
    /** @type {Map<number, Promise<ChapterView|null>>} */
    const loading = new Map();
    /** @type {Map<string, string>} */
    const blobUrls = new Map();

    const isPaged = () => settings.viewMode === 'paged';
    const pageHeight = () => Math.max(180, el.scroller.clientHeight || (window.innerHeight - 76));
    const isPagedNow = isPaged;

    /** 把当前阅读模式应用到章节视图；preserve 时保留分页当前阅读块 */
    function applyCvLayout(cv, preserve = false) {
      if (!cv) return;
      const paged = isPagedNow();
      const cols = settings.columns === 2 ? 2 : 1;
      if (preserve && paged && cv.paged) cv.relayoutPaged(cols, pageHeight());
      else cv.setPaged(paged, cols, pageHeight());
    }

    // 首屏挂载前先把模式与估算高度定下来
    document.documentElement.dataset.viewMode = isPaged() ? 'paged' : 'scroll';
    if (isPaged()) {
      el.scroller.classList.add('paged');
      virtualizer.opts.estimate = pageHeight();
      virtualizer.invalidateHeights();
    }

    /**
     * 把书内资源解析成 blob URL。同一张图只解码一次。
     * @param {string} path
     */
    async function resolveResource(path) {
      const cached = blobUrls.get(path);
      if (cached) return cached;
      const buf = await parser.resource(path);
      const url = URL.createObjectURL(new Blob([buf], { type: mimeOf(path) }));
      blobUrls.set(path, url);
      return url;
    }

    /**
     * 确保某章已挂载，返回它的视图。
     * @param {number} index
     * @returns {Promise<ChapterView|null>}
     */
    async function ensureChapter(index) {
      const exist = mounted.get(index);
      if (exist) return exist;
      const inflight = loading.get(index);
      if (inflight) return inflight;

      const task = (async () => {
        try {
          const { html, basePath } = await parser.chapter(index);
          const built = await buildChapter({ html, basePath, resolveResource });
          const cv = new ChapterView(sheet);
          cv.render(built.fragment);
          mounted.set(index, cv);
          // 先入 DOM 再套分页布局：setPaged 要读 stage.clientWidth，脱离文档时只能拿到 0
          virtualizer.mount(index, cv.host);
          applyCvLayout(cv);
          events.emit('chapter:mounted', index, cv);
          return cv;
        } catch (err) {
          console.error('[reader] 章节加载失败：' + index, err);
          const cv = new ChapterView(sheet);
          const tip = document.createElement('p');
          tip.textContent = '这一章加载失败：' + (err && err.message);
          cv.render(tip);
          mounted.set(index, cv);
          virtualizer.mount(index, cv.host);
          applyCvLayout(cv);
          events.emit('chapter:mounted', index, cv);
          return cv;
        } finally {
          loading.delete(index);
        }
      })();

      loading.set(index, task);
      return task;
    }

    /** @param {number} index */
    function releaseChapter(index) {
      const cv = mounted.get(index);
      if (!cv) return;
      events.emit('chapter:released', index, cv);
      virtualizer.unmount(index);
      mounted.delete(index);
      cv.destroy();
    }

    let lastChapter = -1;

    virtualizer.onChange = (start, end) => {
      // 先卸载越界的，再挂载进入的——顺序反了会让内存峰值翻倍
      for (const i of Array.from(mounted.keys())) {
        if (i < start || i > end) releaseChapter(i);
      }
      for (let i = start; i <= end; i++) {
        if (!mounted.has(i)) ensureChapter(i);
      }

      const cur = virtualizer.currentIndex();
      if (cur !== lastChapter) {
        lastChapter = cur;
        events.emit('view:chapter', cur);
        updateChrome();
      }
    };

    /**
     * 刷新顶栏进度条和状态栏章节指示。
     * 只写两个属性，不触发布局读取，可以在滚动里每帧调用。
     */
    function updateChrome() {
      const idx = view.currentIndex();
      el.progressBar.style.transform = 'scaleX(' + view.percent().toFixed(4) + ')';
      let label = '第 ' + (idx + 1) + ' / ' + view.count + ' 章';
      if (isPaged()) {
        const cv = mounted.get(idx);
        if (cv) label += ' · 第 ' + (cv.currentPage() + 1) + ' / ' + cv.pageCount() + ' 页';
      }
      el.chapterText.textContent = label;
      el.toolbar.classList.toggle('scrolled', el.scroller.scrollTop > 2);
    }

    // ── 视图 API ──
    const view = {
      scroller: el.scroller,
      count: book.chapters.length,

      currentIndex: () => virtualizer.currentIndex(),
      chapterView: (i) => mounted.get(i) || null,
      mountedChapters: () => Array.from(mounted.entries()),
      isPaged,
      ensureChapter,

      /**
       * 当前选区（穿透 Shadow DOM）。
       * 文档级 getSelection() 会把 Shadow DOM 里的选区重定向到宿主节点，
       * 拿不到真实的文本节点和偏移，所以优先用 ShadowRoot 自己的选区。
       * @returns {{range: Range, index: number, view: ChapterView, sel: Selection}|null}
       */
      selection() {
        // Chromium / WebKit：ShadowRoot.getSelection 返回真实节点
        for (const [index, cv] of mounted) {
          try {
            const scoped = cv.root.getSelection && cv.root.getSelection();
            if (!scoped || scoped.rangeCount === 0 || scoped.isCollapsed) continue;
            const range = scoped.getRangeAt(0);
            if (cv.root.contains(range.startContainer) && cv.root.contains(range.endContainer)) {
              return { range, index, view: cv, sel: scoped };
            }
          } catch { /* 继续尝试下一个章节 */ }
        }
        // 标准兜底：Selection.getComposedRanges({ shadowRoots })
        try {
          const sel = document.getSelection();
          if (sel && sel.rangeCount > 0 && !sel.isCollapsed && typeof sel.getComposedRanges === 'function') {
            const roots = Array.from(mounted.values(), (cv) => cv.root);
            const composed = sel.getComposedRanges({ shadowRoots: roots });
            if (composed && composed.length) {
              const sr = composed[0];
              const range = document.createRange();
              range.setStart(sr.startContainer, sr.startOffset);
              range.setEnd(sr.endContainer, sr.endOffset);
              const found = view.chapterViewContaining(range.startContainer);
              if (found && found.view.root.contains(range.endContainer)) {
                return { range, index: found.index, view: found.view, sel };
              }
            }
          }
        } catch { /* 继续走普通选区 */ }
        // 普通 DOM 选区（或旧浏览器）
        try {
          const sel = document.getSelection();
          if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
            const range = sel.getRangeAt(0);
            const found = view.chapterViewContaining(range.startContainer);
            if (found && found.view.root.contains(range.endContainer)) {
              return { range, index: found.index, view: found.view, sel };
            }
          }
        } catch { /* noop */ }
        return null;
      },

      /** 清掉章节内与文档级选区（Shadow DOM 选区和 document 选区是两套）。 */
      clearSelection() {
        try { document.getSelection()?.removeAllRanges(); } catch { /* noop */ }
        for (const cv of mounted.values()) {
          try { cv.root.getSelection && cv.root.getSelection().removeAllRanges(); } catch { /* noop */ }
        }
      },

      /**
       * 节点 → 它所在的章节视图。
       * 选中文本可能落在任意一个已挂载的 Shadow Root 里，
       * 只有这里知道哪些章节当前是挂着的，所以定位必须由宿主提供。
       * @param {Node} node
       * @returns {{index:number, view:ChapterView}|null}
       */
      chapterViewContaining(node) {
        if (!node) return null;
        for (const [index, cv] of mounted) {
          if (cv.root.contains(node)) return { index, view: cv };
        }
        return null;
      },

      percent() {
        return Math.min(1, Math.max(0, (virtualizer.currentIndex() + view.ratioInCurrent()) / view.count));
      },

      percentText() {
        const p = view.percent() * 100;
        return p < 0.05 ? '0%' : p.toFixed(1) + '%';
      },

      ratioInCurrent: () => {
        if (isPaged()) {
          const cv = mounted.get(virtualizer.currentIndex());
          return cv ? cv.pageRatio() : 0;
        }
        return virtualizer.ratioInCurrent();
      },

      /**
       * @param {number} index
       * @param {string} [fragment]
       */
      async goto(index, fragment) {
        const target = Math.min(view.count - 1, Math.max(0, index));
        // 先挂载再滚动：按估计高度滚过去，等这一章量完高度，锚点又会跑位
        const cv = await ensureChapter(target);
        // 挂载时的高度测量排在这一帧，等它跑完偏移才是准的
        await new Promise((r) => requestAnimationFrame(r));

        const anchor = cv && fragment ? cv.findAnchor(fragment) : null;
        if (isPaged()) {
          el.scroller.scrollTo({ top: Math.max(0, virtualizer.offsets[target] || 0), behavior: 'auto' });
          if (cv) {
            if (anchor) cv.revealElement(anchor);
            else cv.gotoPage(0);
          }
        } else {
          // 滚动模式。
          // ① 大章节开着块级懒渲染（content-visibility: auto）：被跳过的块只有占位高度，
          //    锚点的 getBoundingClientRect 要么是 0×0、要么是占位坐标，按它算落点会偏出去很远。
          //    所以跳锚点前先挂起懒渲染拿到真实排版高度，落位后再恢复。
          // ② 落位后缓冲区里的邻居章才会陆续挂载、量出真实高度（估计值只有 900px，真章动辄几万像素），
          //    offsets[target] 一变，正文就在 scrollTop 不动的情况下被整段推走——整章跳转没有锚点可依，
          //    就会停到别的章去（目录点"第二部分"却落在第一部分）。所以落位后要盯几帧重新对准。
          const useAnchor = !!(anchor && cv);
          const lazySuspended = !!(useAnchor && cv.suspendLazy && cv.content.classList.contains('lazy-blocks'));
          if (lazySuspended) cv.suspendLazy(true);

          let top = virtualizer.offsets[target] || 0;
          if (useAnchor) {
            const scrollerRect = el.scroller.getBoundingClientRect();
            const hostRect = cv.host.getBoundingClientRect();
            const hostTop = hostRect.top - scrollerRect.top + el.scroller.scrollTop;
            const aRect = anchor.getBoundingClientRect();
            // 空矩形说明锚点仍然没被排版（不该发生，但不能拿 0 当坐标用）
            top = (aRect.height || aRect.width)
              ? hostTop + (aRect.top - hostRect.top) - 10
              : hostTop - 10;
          }
          el.scroller.scrollTo({ top: Math.max(0, top), behavior: 'auto' });

          let stable = 0;
          for (let i = 0; i < 12; i++) {
            await new Promise((r) => requestAnimationFrame(r));
            if (i === 1 && lazySuspended) cv.suspendLazy(false);
            let delta;
            if (useAnchor) {
              // 锚点条目：锚点已进视口（块真正渲染出来），按它的实测视口位置纠偏
              const r = anchor.getBoundingClientRect();
              if (!r.height && !r.width) break; // 还没渲染出来，不能拿空矩形纠偏
              delta = r.top - el.scroller.getBoundingClientRect().top - 10;
            } else {
              // 整章条目：按最新的 offsets[target] 重新对准
              delta = (virtualizer.offsets[target] || 0) - el.scroller.scrollTop;
            }
            if (Math.abs(delta) < 2) {
              if (++stable >= 3) break;
            } else {
              stable = 0;
              el.scroller.scrollBy({ top: delta, behavior: 'auto' });
            }
          }
          if (lazySuspended) cv.suspendLazy(false);
        }

        lastChapter = target;
        events.emit('view:chapter', target);
        updateChrome();
      },

      /** 跳到指定章节的指定页（0 或 'last'）；滚动模式下退化为章节跳转 */
      async gotoChapterPage(index, page) {
        const target = Math.min(view.count - 1, Math.max(0, index));
        if (!isPaged()) {
          await view.goto(target);
          if (page === 'last') virtualizer.scrollToRatio(target, 1);
          return;
        }
        await view.goto(target);
        await new Promise((r) => requestAnimationFrame(r));
        const cv = mounted.get(target);
        if (cv) {
          const last = Math.max(0, cv.pageCount() - 1);
          cv.gotoPage(page === 'last' ? last : Number(page) || 0);
        }
        updateChrome();
        events.emit('view:scroll', target);
      },

      async nextPage() {
        if (!isPaged()) {
          el.scroller.scrollBy({ top: el.scroller.clientHeight * 0.88, behavior: 'smooth' });
          return;
        }
        const idx = virtualizer.currentIndex();
        const cv = mounted.get(idx);
        if (cv && cv.currentPage() < cv.pageCount() - 1) {
          cv.gotoPage(cv.currentPage() + 1);
          updateChrome();
          events.emit('view:scroll', idx);
          return;
        }
        if (idx < view.count - 1) {
          await view.goto(idx + 1);
          updateChrome();
          events.emit('view:scroll', idx + 1);
        }
      },

      async prevPage() {
        if (!isPaged()) {
          el.scroller.scrollBy({ top: -el.scroller.clientHeight * 0.88, behavior: 'smooth' });
          return;
        }
        const idx = virtualizer.currentIndex();
        const cv = mounted.get(idx);
        if (cv && cv.currentPage() > 0) {
          cv.gotoPage(cv.currentPage() - 1);
          updateChrome();
          events.emit('view:scroll', idx);
          return;
        }
        if (idx > 0) await view.gotoChapterPage(idx - 1, 'last');
      },

      /** 把当前阅读模式应用到全部已挂载章节，并刷新虚拟列表高度 */
      applyLayoutMode() {
        const paged = isPaged();
        const wasPaged = document.documentElement.dataset.viewMode === 'paged';
        const cur = virtualizer.currentIndex();

        // 切换模式前记住每章当前阅读位置：分页用页首块，滚动用视口顶部可见块
        const anchors = new Map();
        if (wasPaged) {
          for (const [i, cv] of mounted) anchors.set(i, cv.currentAnchorBlock());
        } else {
          const sr = el.scroller.getBoundingClientRect();
          for (const [i, cv] of mounted) {
            let best = null;
            const blocks = cv.blocks;
            for (let bi = 0; bi < blocks.length; bi++) {
              const rects = blocks[bi].getClientRects();
              for (let j = 0; j < rects.length; j++) {
                const r = rects[j];
                if (r.width <= 0 || r.height <= 0) continue;
                if (r.bottom <= sr.top + 1 || r.top >= sr.bottom - 1) continue;
                if (!best || r.top < best.top) best = { i: bi, top: r.top };
                break;
              }
            }
            anchors.set(i, best ? best.i : 0);
          }
        }

        document.documentElement.dataset.viewMode = paged ? 'paged' : 'scroll';
        el.scroller.classList.toggle('paged', paged);
        virtualizer.opts.estimate = paged ? pageHeight() : 900;
        const samePaged = wasPaged && paged;
        for (const [, cv] of mounted) applyCvLayout(cv, samePaged);
        virtualizer.invalidateHeights();
        requestAnimationFrame(() => {
          virtualizer.remeasure();
          if (paged) {
            if (!samePaged) {
              for (const [i, cv] of mounted) cv.revealBlock(anchors.get(i) || 0);
            }
            virtualizer.scrollToIndex(cur);
          } else {
            const cv = mounted.get(cur);
            const anchor = anchors.get(cur);
            if (cv && anchor != null) {
              const blk = cv.blocks[anchor];
              let off = 0;
              if (blk) {
                const rects = blk.getClientRects();
                const r = rects && rects.length ? rects[0] : blk.getBoundingClientRect();
                off = Math.max(0, r.top - cv.host.getBoundingClientRect().top);
              }
              el.scroller.scrollTop = (virtualizer.offsets[cur] || 0) + off;
            } else {
              virtualizer.scrollToIndex(cur);
            }
          }
          updateChrome();
          events.emit('view:scroll', cur);
        });
      },

      scrollToIndex: (i, smooth) => virtualizer.scrollToIndex(i, smooth),
      scrollToRatio: (i, r) => virtualizer.scrollToRatio(i, r),

      /**
       * 用文本锚点恢复位置。锚点失效时退回百分比。
       *
       * 这里踩过的坑：目标章落位是准的，但落位后消息队列里还有补量。
       * 冷启动时上面那些章只有 900px 的估计高度，真身往往一万多像素；
       * 虚拟列表把它们逐个挂上、量出真高，_recompute 重排 offsets 而 scrollTop 不变，
       * 正文就被整块推走一两章（实测 12000px/章的排版下推走了 22200px）。
       * 所以先量上面那一章把大头吃掉，落位后再盯几帧，offset 一变就按锚点纠回来。
       *
       * @param {any} anchor
       * @param {number} ratio
       */
      async restoreAnchor(anchor, ratio) {
        const target = Math.min(view.count - 1, Math.max(0, anchor.c));
        virtualizer.scrollToIndex(target);
        const cv = await ensureChapter(target);
        // 上面那一章的高度直接决定目标章的绝对位置，先把它量出来
        if (target > 0) await ensureChapter(target - 1).catch(() => null);
        if (!cv) { virtualizer.scrollToRatio(target, ratio); return; }
        await new Promise((r) => requestAnimationFrame(r));

        const fallbackRatio = () => {
          if (isPaged()) cv.gotoPage(Math.round(ratio * Math.max(0, cv.pageCount() - 1)));
          else virtualizer.scrollToRatio(target, ratio);
        };

        // 长章开着块级懒渲染时，锚点所在块在视口外就是被跳过的，Range 量不到真实位置；
        // 先挂起，落位稳了再恢复。
        const lazySuspended = !!(cv && cv.suspendLazy && cv.content.classList.contains('lazy-blocks'));
        if (lazySuspended) cv.suspendLazy(true);

        /** 按文本锚点落一次位，锚点已失效返回 false */
        const place = () => {
          const pos = resolveAnchor(anchor, cv.blockTexts());
          // 优先取 1 个字符的非空 Range；超长段落跨页时，折叠 Range 的位置在某些排版下不可靠，
          // 而且锚点偏移落在页中时，非空 Range 能准确给出所在栏/页。
          const range = cv.rangeAt(pos.block, pos.offset, 1) || cv.rangeAt(pos.block, pos.offset, 0);
          if (!range) return false;
          if (isPaged()) {
            cv.revealRange(range);
            return true;
          }
          const rect = range.getBoundingClientRect();
          if (!rect.height && !rect.width) return false; // 被懒渲染跳过，位置不可信
          const base = el.scroller.getBoundingClientRect();
          el.scroller.scrollBy({ top: rect.top - base.top - 40 });
          return true;
        };

        if (!place()) {
          if (lazySuspended) cv.suspendLazy(false);
          fallbackRatio();
          updateChrome();
          events.emit('view:scroll', target);
          return;
        }

        // 缓冲区的邻居章还会补量一两次，每次都会把正文推一段。稳住再收手。
        let last = virtualizer.offsets[target] || 0;
        for (let i = 0; i < 6; i++) {
          await new Promise((r) => requestAnimationFrame(r));
          const now = virtualizer.offsets[target] || 0;
          if (now === last) break;
          last = now;
          place();
        }
        // 恢复懒渲染后上方块会重新变回占位（渲染过的用记忆尺寸），再按实测位置收一次尾
        if (lazySuspended) {
          cv.suspendLazy(false);
          await new Promise((r) => requestAnimationFrame(r));
          place();
        }
        updateChrome();
        events.emit('view:scroll', target);
      },

      /**
       * 整本音频导出：解析一章为临时 ChapterView（不挂载到虚拟列表）。
       * 调用方用完必须 cv.destroy()，否则 Shadow DOM 与图片引用不会释放。
       */
      async loadChapterForExport(index) {
        const { html, basePath } = await parser.chapter(index);
        const built = await buildChapter({ html, basePath, resolveResource });
        const cv = new ChapterView(sheet);
        cv.render(built.fragment);
        return cv;
      },

      invalidateHeights() {
        virtualizer.invalidateHeights();
        requestAnimationFrame(() => virtualizer.remeasure());
      },
    };

    // 滚动节流上报，进度功能据此落盘
    let scrollRaf = 0;
    el.scroller.addEventListener('scroll', () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        updateChrome();
        events.emit('view:scroll', virtualizer.currentIndex());
      });
    }, { passive: true });

    // 宽度/高度变化 → 重新计算分页尺寸并作废已测高度
    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (isPaged()) {
          for (const [, cv] of mounted) {
            if (cv.paged) applyCvLayout(cv, true);
          }
        }
        view.invalidateHeights();
        requestAnimationFrame(() => {
          updateChrome();
          events.emit('view:scroll', virtualizer.currentIndex());
        });
      }, 150);
    });

    // 分页模式：滚轮/触控板上下滑动也用于翻页
    let wheelLock = 0;
    el.scroller.addEventListener('wheel', (ev) => {
      if (!isPaged() || ev.ctrlKey) return;
      ev.preventDefault();
      if (Date.now() < wheelLock) return;
      const delta = Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) ? ev.deltaY : ev.deltaX;
      if (Math.abs(delta) < 4) return;
      wheelLock = Date.now() + 280;
      if (delta > 0) view.nextPage();
      else view.prevPage();
    }, { passive: false });

    // 面板开合同样会改变正文宽度。等滑出动画结束再作废高度，
    // 并按"原来的章 + 章内比例"把位置放回去，否则读者会莫名其妙往回跳一段。
    let panelTimer = 0;
    ui.onPanelToggle = () => {
      clearTimeout(panelTimer);
      // 只重测已挂载章节的高度，不动 scrollTop。
      // 以前这里是"作废全部高度 + 按章内比例还原"，但远处章节只有 800px 的
      // 估计高度，按估计值算出的绝对位置会差出好几章——目录跳转后被弹回原处就是这么来的。
      // 保持像素位置最多让正文错半行，比整章跳走好得多。
      panelTimer = setTimeout(() => {
        if (isPaged()) for (const [, cv] of mounted) applyCvLayout(cv, true);
        virtualizer.remeasure();
        updateChrome();
        events.emit('view:scroll', virtualizer.currentIndex());
      }, 260);
    };

    // ── 组装 ctx ──
    // 缓存放在宿主这一层：朗读功能要用它，设置面板要展示/清空它，
    // 两边都通过 ctx 拿，谁都不用 import 谁。
    const ttsCache = new TtsCache({ budgetBytes: (settings.ttsCacheMB || 64) * 1024 * 1024 });

    /**
     * 离页落盘：功能把自己的"保存现场"注册进来，返回书架前按注册顺序依次 await。
     * 顺序是有意义的——阅读进度先写视口位置，朗读后写"正在念的那一句"覆盖它，
     * 所以正在朗读时退出去，再打开会回到那一句，而不是那一屏的顶部。
     */
    const flushers = [];
    const flushApi = {
      /** @param {() => any} fn @returns {() => void} 注销 */
      register(fn) {
        flushers.push(fn);
        return () => {
          const i = flushers.indexOf(fn);
          if (i >= 0) flushers.splice(i, 1);
        };
      },
      async run() {
        for (const fn of flushers) {
          try { await fn(); } catch (err) { console.warn('[reader] 离页落盘失败', err); }
        }
      },
    };
    leaveFlush = () => flushApi.run();

    const ctx = {
      book,
      view,
      highlights,
      events,
      ui,
      settings: settingsApi,
      ttsCache,
      flush: flushApi,
      capabilityReport: capability.report(),
      log: console,
    };

    // 缓存上限跟着设置走
    const stopCacheWatch = settingsApi.subscribe((patch) => {
      if ('ttsCacheMB' in patch) ttsCache.setBudget((patch.ttsCacheMB || 64) * 1024 * 1024);
    });
    // 阅读模式 / 分栏变化时重建分页布局；分页模式下字体、页边距等排版变化也要重排，
    // 否则 stage 宽度/页数还是旧值，当前页会错位。
    const PAGE_REFLOW_KEYS = new Set(['fontSize', 'lineHeight', 'fontFamily', 'customFont', 'fontWeight', 'letterSpacing', 'paragraphGap', 'indent', 'maxWidth', 'pageMargin']);
    let relayoutRaf = 0;
    const stopLayoutWatch = settingsApi.subscribe((patch) => {
      if ('viewMode' in patch || 'columns' in patch) {
        if (relayoutRaf) { cancelAnimationFrame(relayoutRaf); relayoutRaf = 0; }
        view.applyLayoutMode();
        return;
      }
      if (isPaged() && Object.keys(patch).some((k) => PAGE_REFLOW_KEYS.has(k))) {
        if (relayoutRaf) return;
        relayoutRaf = requestAnimationFrame(() => {
          relayoutRaf = 0;
          if (!isPaged()) return;
          for (const [, cv] of mounted) {
            if (cv.paged) applyCvLayout(cv, true);
          }
          virtualizer.remeasure();
          updateChrome();
          events.emit('view:scroll', virtualizer.currentIndex());
        });
      }
    });

    const registry = new Registry(ctx)
      .register(tocFeature)
      .register(progressFeature)
      .register(searchFeature)
      .register(notesFeature)
      .register(footnotesFeature)
      .register(shortcutsFeature)
      .register(settingsFeature)
      .register(ttsFeature)
      .register(audioExportFeature);

    await registry.activateAll();

    if (isPaged()) {
      document.documentElement.dataset.viewMode = 'paged';
      el.scroller.classList.add('paged');
      virtualizer.opts.estimate = pageHeight();
    }
    ui.setProgress('0%');
    updateChrome();

    // 封面预取，避免书架回退时白屏
    if (book.meta.coverHref) {
      resolveResource(book.meta.coverHref).catch(() => { /* 没有封面不影响阅读 */ });
    }

    // 先渲染首屏，再让进度功能恢复位置——顺序不能反，
    // 否则恢复时目标章节还没测量高度，滚过去会落在错误位置。
    requestAnimationFrame(() => {
      events.emit('view:ready', true);
      ui.setProgress(view.percentText());
      // 上次固定住的目录，这次直接贴回左侧
      if (settings.tocPinned) {
        // 冷启动时开面板会触发"按当前章复位"，可进度恢复还没跑完，
        // 会把人拽回第一页。这里只作废高度、不动阅读位置。
        const hook = ui.onPanelToggle;
        ui.onPanelToggle = () => virtualizer.invalidateHeights();
        ui.setPinned('toc', true);
        ui.openPanel('toc');
        ui.onPanelToggle = hook;
      }
    });

    // 离开时释放 Worker 与 blob URL
    window.addEventListener('pagehide', () => {
      stopCacheWatch();
      stopLayoutWatch();
      for (const url of blobUrls.values()) URL.revokeObjectURL(url);
      blobUrls.clear();
      parser.close();
    });
  } catch (err) {
    console.error(err);
    el.scroller.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'skeleton';
    box.textContent = '打开失败：' + (err && err.message || err);
    el.scroller.appendChild(box);
  }
})();
