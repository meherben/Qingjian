/**
 * 章节视图：一个 Shadow DOM 承载一章正文。
 *
 * 为什么每章一个 Shadow Root：
 *   - 书的 CSS 会污染整个页面（有些书带 body { background: black }），隔离是刚需
 *   - 高亮伪元素的规则必须定义在 Range 所在的树里，隔离反而让这件事更简单
 *   - 卸载一章 = 扔掉一个节点，浏览器回收整棵子树，没有残留
 *
 * 为什么正文用原生 DOM 而不是框架：这一层是滚动热路径，
 * 任何虚拟 DOM 的 diff 都意味着在 16 ms 内做无谓的比较。
 *
 * 分页模式：每章是一个可横向翻页的多栏容器（.stage），虚拟列表只管章节槽位高度，
 * 页内翻页用 content 的 translateX 完成；双栏通过 CSS column-width 把两栏放进一页。
 */

import { collectBlocks, SKIP_SELECTOR } from './sanitize.js';

/**
 * 元素内所有文本节点，按文档顺序。
 * @param {Element} el
 * @returns {Text[]}
 */
function textNodesOf(el) {
  /** @type {Text[]} */
  const out = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) out.push(/** @type {Text} */ (n));
  return out;
}

/** 超过这个块数的章节启用 content-visibility 块级虚拟化 */
const LAZY_BLOCK_THRESHOLD = 60;

export class ChapterView {
  /**
   * @param {CSSStyleSheet} sheet 所有章节共享的同一份样式表对象
   */
  constructor(sheet) {
    this.host = document.createElement('div');
    this.host.className = 'chapter';
    this.root = this.host.attachShadow({ mode: 'open' });
    if (sheet) this.root.adoptedStyleSheets = [sheet];

    const stage = document.createElement('div');
    stage.className = 'stage';
    const content = document.createElement('div');
    content.className = 'content';
    stage.appendChild(content);
    this.root.appendChild(stage);
    this.stage = stage;
    this.content = content;

    /** @type {Element[]|null} */
    this._blocks = null;
    this.paged = false;
    this._pageColumns = 1;
    this._pageHeight = 0;
    this._page = 0;
    this._cols = 1;
    this._colW = 0;
    this._gap = 0;
    this._step = 0;
    this._anchorBlock = 0;
  }

  /** 挂载章节内容 */
  render(fragment) {
    this.content.replaceChildren(fragment);
    this.content.classList.remove('lazy-blocks');
    this._blocks = null;
    this.stage.scrollLeft = 0;
    this.content.style.transform = '';
    this._page = 0;
    this._anchorBlock = 0;
    // 滚动模式首屏就统计块数，长章立刻开启 content-visibility；分页模式关掉懒渲染
    if (!this.paged) void this.blocks;
  }

  /** 叶子块元素，惰性计算并缓存 */
  get blocks() {
    if (!this._blocks) {
      this._blocks = collectBlocks(this.content);
      // 长章开启块级虚拟化：浏览器跳过视口外块的布局与绘制，
      // 同时用 contain-intrinsic-size 保留估算高度，滚动条不会抖动。
      if (this._blocks.length > LAZY_BLOCK_THRESHOLD && !this.paged) {
        this.content.classList.add('lazy-blocks');
      }
    }
    return this._blocks;
  }

  /** 每块的纯文本，锚点计算用 */
  blockTexts() {
    return this.blocks.map((b) => b.textContent || '');
  }

  /**
   * (块序号, 块内字符偏移) → DOM Range。
   * 用于还原阅读位置、定位搜索命中。
   * @param {number} blockIndex
   * @param {number} offset
   * @param {number} [length]
   * @returns {Range|null}
   */
  rangeAt(blockIndex, offset, length = 0) {
    const block = this.blocks[blockIndex];
    if (!block) return null;
    const nodes = textNodesOf(block);
    if (nodes.length === 0) return null;

    let remaining = offset;
    let startNode = null;
    let startOffset = 0;
    for (const node of nodes) {
      const len = node.data.length;
      if (remaining <= len) { startNode = node; startOffset = remaining; break; }
      remaining -= len;
    }
    if (!startNode) {
      const last = nodes[nodes.length - 1];
      startNode = last;
      startOffset = last.data.length;
    }

    const range = document.createRange();
    range.setStart(startNode, startOffset);

    let left = length;
    let node = startNode;
    let off = startOffset;
    while (left > 0 && node) {
      const avail = node.data.length - off;
      if (avail >= left) { range.setEnd(node, off + left); return range; }
      left -= avail;
      // 走到下一个文本节点
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      walker.currentNode = node;
      const next = walker.nextNode();
      node = /** @type {Text|null} */ (next);
      off = 0;
    }
    range.setEnd(startNode, startOffset);
    return range;
  }

  /**
   * 块内"可朗读"的连续片段。
   *
   * 关键约束：片段的 start/end 必须是**块原文**里的偏移，
   * 不能是过滤后的新字符串偏移。因为高亮是用 rangeAt(block, offset, len) 画的，
   * 一旦偏移基准变了，念的是这句、亮的是另一句。
   *
   * 做法是遍历文本节点时始终累加长度（含被跳过的），只在跨越被跳过节点时断开片段。
   *
   * @param {number} blockIndex
   * @param {boolean} [skipNotes]
   * @returns {Array<{start:number, end:number, text:string}>}
   */
  readableSegments(blockIndex, skipNotes = true) {
    const block = this.blocks[blockIndex];
    if (!block) return [];
    const raw = block.textContent || '';
    if (!raw) return [];
    if (!skipNotes) return [{ start: 0, end: raw.length, text: raw }];

    /** @type {Array<{start:number, end:number}>} */
    const spans = [];
    /** @type {{start:number, end:number}|null} */
    let cur = null;
    let acc = 0;

    for (const node of textNodesOf(block)) {
      const len = node.data.length;
      const skipped = node.parentElement ? node.parentElement.closest(SKIP_SELECTOR) : null;
      if (skipped) {
        if (cur) { spans.push(cur); cur = null; }
      } else if (len > 0) {
        if (cur) cur.end = acc + len;
        else cur = { start: acc, end: acc + len };
      }
      acc += len;
    }
    if (cur) spans.push(cur);

    return spans.map((s) => ({ start: s.start, end: s.end, text: raw.slice(s.start, s.end) }));
  }

  /**
   * DOM 位置 → (块序号, 块内偏移)。保存阅读进度和标注时用。
   * @param {Node} node
   * @param {number} offset
   * @returns {{block:number, offset:number}|null}
   */
  locate(node, offset) {
    const blocks = this.blocks;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (!block.contains(node)) continue;
      const nodes = textNodesOf(block);
      let acc = 0;
      for (const t of nodes) {
        if (t === node) return { block: i, offset: acc + offset };
        acc += t.data.length;
      }
      // 落在块元素本身（例如点到了块末尾）
      return { block: i, offset: acc };
    }
    return null;
  }

  /**
   * 目录片段 → 章内元素。
   * EPUB3 用 id，EPUB2 的锚点常常是 <a name="x">；href 里的片段还可能是百分号编码。
   * 这几种都要认，否则目录点了只会跳到章首。
   * @param {string} fragment 带不带 # 都行
   * @returns {Element|null}
   */
  findAnchor(fragment) {
    let id = String(fragment || '').replace(/^#/, '').trim();
    if (!id) return null;
    try { id = decodeURIComponent(id); } catch { /* 不是合法编码就按原样查 */ }
    if (!id) return null;

    const byId = this.content.querySelector('#' + CSS.escape(id));
    if (byId) return byId;

    const escaped = id.replace(/["\\]/g, '\\$&');
    return this.content.querySelector('[name="' + escaped + '"], [id="' + escaped + '"]');
  }

  /**
   * 章内跳转到锚点元素（目录里的 #fragment）。
   * @param {string} id
   */
  scrollToId(id) {
    const el = this.findAnchor(id);
    if (!el) return false;
    if (this.paged) this.revealElement(el);
    else el.scrollIntoView({ block: 'start' });
    return true;
  }

  // ── 分页模式 ──────────────────────────────────────────

  /**
   * 切换本章的分页/滚动布局。
   * @param {boolean} enabled
   * @param {number} [columns] 每页栏数 1|2
   * @param {number} [pageHeight] 每页可视高度（含 host 上下内边距）
   */
  setPaged(enabled, columns = 1, pageHeight = 0) {
    this.paged = !!enabled;
    this.stage.classList.toggle('paged', this.paged);
    this.host.classList.toggle('paged', this.paged);
    this.content.classList.toggle('paged', this.paged);
    // 多栏分页和 content-visibility 的碎片化配合不稳定，分页模式关掉块级懒渲染
    if (this.paged) this.content.classList.remove('lazy-blocks');
    else if (this._blocks && this._blocks.length > LAZY_BLOCK_THRESHOLD) this.content.classList.add('lazy-blocks');

    if (!this.paged) {
      this.stage.style.height = '';
      this.stage.style.width = '';
      this.host.style.height = '';
      this.content.style.height = '';
      this.content.style.width = '';
      this.content.style.columnWidth = '';
      this.content.style.columnGap = '';
      this.content.style.columnFill = '';
      this.content.style.transform = '';
      this.stage.scrollLeft = 0;
      this._page = 0;
      this._cols = 1;
      this._colW = 0;
      this._gap = 0;
      this._step = 0;
      return;
    }

    const cols = Number(columns) === 2 ? 2 : 1;
    const outerH = Math.max(180, Math.floor(pageHeight || this.host.clientHeight || 600));
    // :host(.paged) 上下各有 14px 内边距，stage 用实际可用高度
    const innerH = Math.max(120, outerH - 28);
    // 宽度取宿主内容盒（扣除页边距）：stage 上次分页时被写死过宽度，
    // 直接读 stage.clientWidth 在改页边距、缩放窗口后拿到的是旧值。
    const hcs = getComputedStyle(this.host);
    const padX = (parseFloat(hcs.paddingLeft) || 0) + (parseFloat(hcs.paddingRight) || 0);
    const innerW = Math.floor(this.host.clientWidth - padX);
    const w = Math.max(220, innerW || Math.floor(this.stage.clientWidth || this.host.clientWidth || 600));
    const gap = cols === 2 ? 44 : 0;
    const colW = cols === 2 ? Math.max(160, (w - gap) / 2) : w;

    this._cols = cols;
    this._gap = gap;
    this._colW = colW;
    // 多栏布局在页与页之间也保留 column-gap，翻页步长必须跨过整列和列间距，
    // 否则第二页会从栏间空白处开始，把右侧栏裁掉一截。
    this._step = cols * (colW + gap);
    this._page = 0;
    this._anchorBlock = 0;
    this.host.style.height = outerH + 'px';
    this.stage.style.height = innerH + 'px';
    this.stage.style.width = w + 'px';
    this.content.style.height = innerH + 'px';
    this.content.style.width = w + 'px';
    this.content.style.columnWidth = colW + 'px';
    this.content.style.columnGap = gap + 'px';
    this.content.style.columnFill = 'auto';
    this.content.style.transform = 'translateX(0px)';
    this.stage.scrollLeft = 0;
  }

  /**
   * 暂时挂起 / 恢复块级懒渲染。
   *
   * 跳转到章内锚点前必须先挂起：content-visibility: auto 跳过的块只有
   * contain-intrinsic-size 的估算高度，锚点要么拿到 0×0 的空矩形（在跳过块内部），
   * 要么拿到占位坐标（本身就是被跳过的块），按它算出的落点会偏到前面很远的地方。
   * 由调用方负责恢复：落位之后锚点已经进了视口，懒渲染可以照常开回去。
   * @param {boolean} on
   */
  suspendLazy(on) {
    if (this.paged) return;
    if (on) this.content.classList.remove('lazy-blocks');
    else if (this._blocks && this._blocks.length > LAZY_BLOCK_THRESHOLD) this.content.classList.add('lazy-blocks');
  }

  /** 当前分页几何：列数、列宽、栏间距、翻页步长、总页数 */
  _pageMetrics() {
    if (!this.paged) return { cols: 1, gap: 0, w: 1, colW: 1, step: 1, pages: 1 };
    const cols = this._cols || 1;
    const gap = this._gap || 0;
    const w = Math.max(1, Math.floor(this.stage.clientWidth || 1));
    const colW = this._colW || w;
    const step = this._step || (cols * (colW + gap)) || w;
    // content.scrollWidth 是未受 transform 影响的内容总宽（所有栏加栏间距）
    let total = w;
    try { total = Math.max(w, this.content.scrollWidth || w); } catch { /* noop */ }
    const per = Math.max(1, colW + gap);
    const colCount = Math.max(1, Math.round((total + gap) / per));
    const pages = Math.max(1, Math.ceil(colCount / cols));
    return { cols, gap, w, colW, step, pages };
  }

  pageCount() {
    return this.paged ? this._pageMetrics().pages : 1;
  }

  currentPage() {
    if (!this.paged) return 0;
    const pages = this._pageMetrics().pages;
    return Math.max(0, Math.min(pages - 1, this._page || 0));
  }

  gotoPage(index) {
    if (!this.paged) return;
    const m = this._pageMetrics();
    const page = Math.max(0, Math.min(m.pages - 1, Number(index) || 0));
    this._page = page;
    this.content.style.transform = 'translateX(' + (-page * m.step) + 'px)';
    this._syncAnchorBlock();
  }

  pageRatio() {
    if (!this.paged) return 0;
    const n = this.pageCount();
    return n > 1 ? this.currentPage() / (n - 1) : 0;
  }

  /** 元素/范围在当前内容坐标系的横坐标 → 翻到所在页 */
  _revealRect(rect) {
    if (!this.paged || !rect) return;
    const m = this._pageMetrics();
    const cr = this.content.getBoundingClientRect();
    const x = rect.left - cr.left;
    const page = Math.max(0, Math.min(m.pages - 1, Math.floor((x + 12) / m.step)));
    this.gotoPage(page);
  }

  /** 把元素横向翻到所在页 */
  revealElement(el) {
    if (!this.paged || !el) return;
    const rects = el.getClientRects ? el.getClientRects() : null;
    const rect = rects && rects.length ? rects[0] : el.getBoundingClientRect();
    this._revealRect(rect);
  }

  /** 把 Range 所在页翻出来（分页模式），滚动模式交给调用方处理 */
  revealRange(range) {
    if (!this.paged || !range) return;
    this._revealRect(range.getBoundingClientRect());
  }

  /** 翻到某一块所在页（排版变化后保持阅读位置用） */
  revealBlock(index) {
    if (!this.paged) return;
    const block = this.blocks[index | 0];
    if (!block) { this.gotoPage(0); return; }
    this.revealElement(block);
  }

  /** 记录当前页最前面可见块，字体/页边距/窗口变化时据此恢复阅读位置 */
  _syncAnchorBlock() {
    if (!this.paged) return;
    const m = this._pageMetrics();
    const pageLeft = this.currentPage() * m.step;
    const cr = this.content.getBoundingClientRect();
    const blocks = this.blocks;
    let best = null;
    for (let i = 0; i < blocks.length; i++) {
      const rects = blocks[i].getClientRects();
      for (let j = 0; j < rects.length; j++) {
        const r = rects[j];
        if (r.width <= 0 || r.height <= 0) continue;
        const x = r.left - cr.left;
        // 用片段起点判断属于哪一页：上一页末栏的块右边缘正好等于 pageLeft，
        // 若按包围盒重叠判断，会把上一页的块误当成当前页第一块。
        if (x < pageLeft - 1 || x >= pageLeft + m.w - 1) continue;
        const y = r.top - cr.top;
        const col = Math.floor(Math.max(0, x + 1) / Math.max(1, m.colW + m.gap));
        const key = col * 1e6 + y;
        if (!best || key < best.key) best = { i, key };
      }
    }
    if (best) this._anchorBlock = best.i;
  }

  currentAnchorBlock() {
    return this._anchorBlock == null ? 0 : this._anchorBlock;
  }

  /**
   * 分页模式下，某一块当前页片段对应的块内字符偏移。
   * 超长段落会跨越多栏/多页，只记块号无法区分落在哪一页，需要细分到偏移。
   * @param {number} blockIndex
   * @param {number} pageIndex
   */
  offsetAtPage(blockIndex, pageIndex) {
    if (!this.paged) return 0;
    const bi = blockIndex | 0;
    const block = this.blocks[bi];
    if (!block) return 0;
    const text = block.textContent || '';
    if (text.length <= 1) return 0;
    const m = this._pageMetrics();
    const page = Math.max(0, Math.min(m.pages - 1, Number(pageIndex) || 0));
    const pageLeft = page * m.step;
    const cr = this.content.getBoundingClientRect();
    const xAt = (off) => {
      const range = this.rangeAt(bi, off, 1);
      if (!range) return -Infinity;
      const rects = range.getClientRects();
      const r = rects && rects.length ? rects[0] : range.getBoundingClientRect();
      return r && (r.width > 0 || r.height > 0) ? r.left - cr.left : -Infinity;
    };
    if (xAt(0) >= pageLeft - 1) return 0;
    const last = text.length - 1;
    if (xAt(last) < pageLeft - 1) return last;
    let lo = 0;
    let hi = last;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xAt(mid) >= pageLeft - 1) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** 分页模式下重排（字体/页边距/窗口尺寸变化），保持当前阅读块 */
  relayoutPaged(columns = 1, pageHeight = 0) {
    if (!this.paged) return;
    const anchor = this._anchorBlock == null ? 0 : this._anchorBlock;
    this.setPaged(true, columns, pageHeight);
    this.revealBlock(anchor);
    // 连续调整字号/字体等时，始终保留最初的焦点块，不能让页首块
    // 把锚点一步步往本章开头带偏（越排越回到前几页）。
    if (this.blocks[anchor]) this._anchorBlock = anchor;
  }

  /** 卸载时清空，帮助 GC 尽早回收大段 DOM */
  destroy() {
    this.content.replaceChildren();
    this.stage.replaceChildren();
    this._blocks = null;
    this.host.remove();
  }
}
