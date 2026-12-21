/**
 * 章节级虚拟滚动。
 *
 * 核心问题：一本 500 章的书如果全部渲染，DOM 节点数十万，滚动必然卡死；
 * 如果只渲染可见章，滚动条长度无从计算，一滚就跳。
 *
 * 解法：每个章节都有一个"槽位"元素始终存在（轻量 div），
 * 已挂载的槽位高度由内容决定，未挂载的槽位用上次测得的高度占位。
 * 于是总高度始终是真实高度的近似值，滚动条稳定，内存只与可见章数量相关。
 */

const DEFAULTS = {
  estimate: 800,     // 未测量章节的初始估计高度
  buffer: 1.5,       // 视口上下各预挂载 1.5 屏
  gap: 0,
};

export class Virtualizer {
  /**
   * @param {HTMLElement} scroller
   * @param {Partial<typeof DEFAULTS>} [opts]
   */
  constructor(scroller, opts = {}) {
    this.scroller = scroller;
    this.opts = { ...DEFAULTS, ...opts };

    this.container = document.createElement('div');
    this.container.className = 'vlist';
    this.container.style.cssText = 'position:relative;width:100%;';
    scroller.appendChild(this.container);

    /** @type {Array<{el:HTMLDivElement, h:number|null, mounted:boolean}>} */
    this.items = [];
    this.offsets = [];
    this.total = 0;

    this._lastRange = [-1, -1];
    this._raf = 0;

    this.onChange = null;

    this._onScroll = () => this._schedule();
    scroller.addEventListener('scroll', this._onScroll, { passive: true });
    this._resizeObserver = new ResizeObserver(() => this._schedule());
    this._resizeObserver.observe(scroller);
    // 已挂载章节内容高度变化（图片加载、块级 content-visibility 换出真实高度、
    // 分页容器重排）时补量一次，避免虚拟列表偏移量过时。
    /** @type {WeakMap<Element, number>} */
    this._nodeIndex = new WeakMap();
    this._contentObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const idx = this._nodeIndex.get(entry.target);
        if (idx != null) this._measure(idx, true);
      }
    });
  }

  /** @param {number} count */
  setCount(count) {
    const items = this.items;
    while (items.length < count) {
      const el = document.createElement('div');
      el.className = 'vlist-item';
      el.style.cssText = 'position:absolute;left:0;right:0;';
      this.container.appendChild(el);
      items.push({ el, h: null, mounted: false });
    }
    while (items.length > count) {
      const it = items.pop();
      if (it) it.el.remove();
    }
    this._recompute();
    this._schedule();
  }

  /** 强制丢弃所有已测高度（字号、行距、宽度变化时必须调用） */
  invalidateHeights() {
    for (const it of this.items) it.h = null;
    this._recompute();
    this._schedule();
  }

  /**
   * 重新测量所有已挂载章节。字号变化后必须调用，
   * 否则虚拟列表还在用旧高度算偏移，滚动条会和实际内容错位。
   */
  remeasure() {
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i].mounted) this._measure(i, true);
    }
    this._recompute();
    this._schedule();
  }

  /**
   * 把一章内容放进槽位。
   * @param {number} index
   * @param {HTMLElement} node
   */
  mount(index, node) {
    const it = this.items[index];
    if (!it) return;
    it.el.replaceChildren(node);
    it.mounted = true;
    this._nodeIndex.set(node, index);
    this._contentObserver.observe(node);
    // 下一帧测量，此时布局已完成
    requestAnimationFrame(() => {
      if (!it.mounted) return;
      this._measure(index);
    });
  }

  /** @param {number} index */
  unmount(index) {
    const it = this.items[index];
    if (!it) return;
    // 卸载前先量一次，保证占位高度是真实的
    this._measure(index, true);
    const child = it.el.firstElementChild;
    if (child) { try { this._contentObserver.unobserve(child); } catch { /* noop */ } }
    it.el.replaceChildren();
    it.mounted = false;
    this._applyOne(index);
  }

  /** @param {number} index */
  isMounted(index) {
    const it = this.items[index];
    return !!it && it.mounted;
  }

  /**
   * @param {number} index
   * @param {boolean} [force]
   */
  _measure(index, force = false) {
    const it = this.items[index];
    if (!it || !it.mounted) return;
    const h = it.el.offsetHeight;
    if (h <= 0) return;
    if (force || it.h === null || Math.abs(it.h - h) > 1) {
      it.h = h;
      this._recompute(index);
      this._schedule();
    }
  }

  /**
   * 重算偏移。n 一般不超过几百，全量重算比增量维护更不容易出错。
   * @param {number} [from]
   */
  _recompute(from = 0) {
    const items = this.items;
    const est = this.opts.estimate;
    const gap = this.opts.gap;
    if (from === 0 || this.offsets.length !== items.length) {
      this.offsets = new Array(items.length);
      this.total = 0;
      let y = 0;
      for (let i = 0; i < items.length; i++) {
        this.offsets[i] = y;
        y += (items[i].h === null ? est : items[i].h) + gap;
      }
      this.total = y;
    } else {
      let y = this.offsets[from];
      for (let i = from; i < items.length; i++) {
        this.offsets[i] = y;
        y += (items[i].h === null ? est : items[i].h) + gap;
      }
      this.total = y;
    }
    this.container.style.height = this.total + 'px';
    this._applyAll();
  }

  _applyAll() {
    for (let i = 0; i < this.items.length; i++) this._applyOne(i);
  }

  /** @param {number} i */
  _applyOne(i) {
    const it = this.items[i];
    if (!it) return;
    it.el.style.top = this.offsets[i] + 'px';
    // 已挂载时高度由内容决定，不能写死，否则字体变化会导致裁剪
    it.el.style.height = it.mounted ? '' : ((it.h === null ? this.opts.estimate : it.h) + 'px');
  }

  _schedule() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._update();
    });
  }

  _update() {
    // 回调还没接上时不能记 _lastRange，否则首次真实区间会被当成"没变化"而丢掉
    if (!this.onChange) return;
    const range = this.visibleRange();
    if (range[0] === this._lastRange[0] && range[1] === this._lastRange[1]) return;
    this._lastRange = range;
    this.onChange(range[0], range[1]);
  }

  /**
   * 当前应挂载的章节区间（含预挂载缓冲）。
   * @returns {[number, number]}
   */
  visibleRange() {
    const n = this.items.length;
    if (n === 0) return [-1, -1];

    const vh = this.scroller.clientHeight || 800;
    const top = this.scroller.scrollTop - vh * this.opts.buffer;
    const bottom = this.scroller.scrollTop + vh * (1 + this.opts.buffer);

    let start = this._indexAt(top);
    let end = this._indexAt(bottom);
    if (end < start) end = start;
    return [Math.max(0, start), Math.min(n - 1, end)];
  }

  /**
   * 二分查找给定 y 坐标落在哪一章。
   * @param {number} y
   */
  _indexAt(y) {
    const offsets = this.offsets;
    const n = offsets.length;
    if (n === 0) return 0;
    let lo = 0;
    let hi = n - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= y) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  /**
   * 当前阅读位置（视口上部 1/4 处所在的章）。
   */
  currentIndex() {
    return this._indexAt(this.scroller.scrollTop + (this.scroller.clientHeight || 800) * 0.25);
  }

  /**
   * @param {number} index
   * @param {boolean} [smooth]
   */
  scrollToIndex(index, smooth = false) {
    const i = Math.min(Math.max(0, index), this.items.length - 1);
    this.scroller.scrollTo({ top: this.offsets[i] || 0, behavior: smooth ? 'smooth' : 'auto' });
  }

  /**
   * 章内相对偏移（0-1）→ 绝对滚动位置，用于精确恢复阅读进度。
   * @param {number} index
   * @param {number} ratio
   */
  scrollToRatio(index, ratio) {
    const i = Math.min(Math.max(0, index), this.items.length - 1);
    const it = this.items[i];
    const h = it && it.h ? it.h : this.opts.estimate;
    this.scroller.scrollTo({ top: (this.offsets[i] || 0) + h * Math.min(1, Math.max(0, ratio)) });
  }

  /** 当前章内的相对进度（0-1） */
  ratioInCurrent() {
    const i = this.currentIndex();
    const it = this.items[i];
    const h = it && it.h ? it.h : this.opts.estimate;
    const y = this.scroller.scrollTop - (this.offsets[i] || 0);
    return h > 0 ? Math.min(1, Math.max(0, y / h)) : 0;
  }

  destroy() {
    this.scroller.removeEventListener('scroll', this._onScroll);
    this._resizeObserver.disconnect();
    if (this._contentObserver) this._contentObserver.disconnect();
    if (this._raf) cancelAnimationFrame(this._raf);
    this.container.remove();
    this.items = [];
  }
}
