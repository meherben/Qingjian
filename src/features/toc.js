/**
 * 目录功能。
 *
 * 只负责"目录数据的呈现和跳转"，不关心面板怎么画。
 * 面板容器由 shell 提供，这里只往里填内容——这样换一套 UI 不用动功能本身。
 *
 * 三件事在这层解决：
 *   1. 默认全折叠，只有朗读真正走进某一章时才把那一支展开
 *   2. 高亮按"章内锚点位置"算，而不是"这一章的最后一条"——
 *      同一章里往往挂着好几个小节（例如 Bhan 与 Bhan与Tugh），
 *      只按 chapterIndex 取最后一条会永远亮在章末那个标题上
 *   3. 面板可以固定：固定后跳转不再自动收起，相当于常驻左侧
 */

import { Disposable } from './registry.js';

export const tocFeature = {
  id: 'toc',
  deps: [],

  /** @param {any} ctx */
  activate(ctx) {
    const d = new Disposable();

    // 目录可能为空（有些书完全没做 TOC），此时用章节序号兜底，
    // 章节标题在首次挂载时由正文首个标题回填。
    const entries = ctx.book.toc.length > 0
      ? ctx.book.toc
      : ctx.book.chapters.map((c) => ({ label: '第 ' + (c.index + 1) + ' 章', chapterIndex: c.index, depth: 0, fragment: '' }));

    /** 已折叠的条目下标。存在内存里，面板关掉再开还保持，但不落库 */
    const collapsed = new Set();

    /** 第一次渲染时把带子项的分组全部收起来，之后尊重用户的手动开合 */
    let seeded = false;

    /** 当前面板里的高亮刷新函数，面板关闭时置空 */
    let markActive = null;

    /** 用户刚点过的条目：跳转落地前先把它点亮，避免"点了 A 却亮 B" */
    let clicked = null;

    /** 朗读当前章。−1 表示还没开始读，面板打开时据此决定要不要预展开 */
    let lastTtsChapter = -1;

    // 只订阅一次。若在 render 里订阅，每打开一次面板就会叠加一个监听器。
    d.add(ctx.events.on('view:chapter', () => {
      if (markActive) markActive();
    }));

    // 朗读进入新章节：把对应分支展开，并把当前条目标出来
    d.add(ctx.events.on('tts:chapter', (chapter) => {
      lastTtsChapter = chapter;
      if (markActive) markActive({ expand: chapter });
    }));

    // 章内滚动不换章，但目录高亮要跟着走（同一章可能有好几个小节条目）
    let scrollRaf = 0;
    d.listen(ctx.view.scroller, 'scroll', () => {
      if (!markActive || scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        if (markActive) markActive();
      });
    }, { passive: true });

    /** @param {HTMLElement} container */
    const render = (container) => {
      container.replaceChildren();

      // ── 统计行 ──
      const head = document.createElement('div');
      head.className = 'toc-head';

      const count = document.createElement('span');
      count.className = 'toc-count';
      count.textContent = entries.length + ' 个条目';

      const percent = document.createElement('span');
      percent.className = 'toc-percent';
      percent.textContent = '已读 ' + ctx.view.percentText();

      head.append(count, percent);

      // ── 列表 ──
      const list = document.createElement('div');
      list.className = 'toc-list';

      /** @type {{ item: HTMLElement, toggle: HTMLButtonElement|null, entry: any, depth: number, kids: boolean, idx: number }[]} */
      const rows = [];

      entries.forEach((entry, i) => {
        const depth = Math.min(entry.depth || 0, 4);
        const nextDepth = i + 1 < entries.length ? Math.min(entries[i + 1].depth || 0, 4) : 0;
        // "还有更深的下一条"就是有子项，不额外建树
        const kids = nextDepth > depth;

        const item = document.createElement('div');
        item.className = 'toc-item';
        item.dataset.chapter = String(entry.chapterIndex);
        item.dataset.depth = String(depth);
        item.style.setProperty('--d', String(depth));
        item.title = entry.label;

        let toggle = null;
        if (kids) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'toc-toggle';
          btn.setAttribute('aria-label', '折叠或展开');
          btn.setAttribute('aria-expanded', collapsed.has(i) ? 'false' : 'true');
          btn.addEventListener('click', () => {
            const open = collapsed.has(i);
            if (open) collapsed.delete(i);
            else collapsed.add(i);
            syncToggle({ item, toggle: btn, idx: i });
            applyVisibility();
            if (markActive) markActive();
          });
          toggle = btn;
          item.appendChild(btn);
        } else {
          // 叶子也占同样宽的一格，编号才能和父级对齐
          const slot = document.createElement('span');
          slot.className = 'toc-toggle is-leaf';
          slot.setAttribute('aria-hidden', 'true');
          item.appendChild(slot);
        }

        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'toc-link';

        // 顶层编号用真实章节序号；子级留白，由 CSS 画小圆点
        const num = document.createElement('span');
        num.className = 'toc-num';
        if (depth === 0) num.textContent = String(entry.chapterIndex + 1).padStart(2, '0');

        // 截断交给 CSS 的 text-overflow，文本本身保持完整，方便悬停看全名
        const label = document.createElement('span');
        label.className = 'toc-label';
        label.textContent = entry.label;

        link.append(num, label);
        link.addEventListener('click', () => {
          clicked = { i, at: Date.now() };
          ctx.view.goto(entry.chapterIndex, entry.fragment);
          // 固定状态下不收起，目录就留在左边当导航
          if (!ctx.ui.isPinned('toc')) ctx.ui.closePanel('toc');
        });

        item.appendChild(link);
        list.appendChild(item);

        rows.push({ item, toggle, entry, depth, kids, idx: i });
      });

      // 折叠后，深度大于某个已折叠父级的条目一并隐藏。
      // 顺序扫描即可：目录是前序展开的，父级永远在子级前面。
      const applyVisibility = () => {
        let collapsedAt = -1;
        for (const row of rows) {
          if (collapsedAt >= 0 && row.depth > collapsedAt) {
            row.item.hidden = true;
            continue;
          }
          collapsedAt = -1;
          row.item.hidden = false;
          if (row.kids && collapsed.has(row.idx)) collapsedAt = row.depth;
        }
      };

      /**
       * 把某条目所在分支的父级全部展开。
       * @param {number} chapter
       */
      const expandFor = (chapter) => {
        let changed = false;
        for (const row of rows) {
          if (row.entry.chapterIndex !== chapter) continue;
          let depth = row.depth;
          for (let j = row.idx - 1; j >= 0 && depth > 0; j -= 1) {
            if (rows[j].depth >= depth) continue;
            if (collapsed.delete(rows[j].idx)) {
              syncToggle(rows[j]);
              changed = true;
            }
            depth = rows[j].depth;
          }
        }
        if (changed) applyVisibility();
      };

      if (entries.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'panel-empty';
        empty.textContent = '这本书没有目录';
        list.appendChild(empty);
      }

      container.append(head, list);

      /** @param {HTMLElement} node */
      const reveal = (node) => {
        const r = node.getBoundingClientRect();
        const pr = container.getBoundingClientRect();
        if (r.top < pr.top + 8 || r.bottom > pr.bottom - 8) {
          container.scrollTop += (r.top - pr.top) - container.clientHeight / 2 + r.height / 2;
        }
      };

      /**
       * 条目在屏幕上的纵坐标。没有可用锚点的条目按"章首"算。
       * @param {any} cv
       * @param {any} entry
       */
      const anchorTop = (cv, entry) => {
        const a = cv.findAnchor(entry.fragment || '');
        return a ? a.getBoundingClientRect().top : cv.host.getBoundingClientRect().top;
      };

      /**
       * 同一章里的多个条目：取"最后一个已经滚过视口上部探针线"的标题。
       * 章首时第一个标题胜出，读到 Bhan与Tugh 之后才轮到它。
       * @param {any} cv
       * @param {number[]} cands
       */
      const pickByPosition = (cv, cands) => {
        const scroller = ctx.view.scroller;
        const probe = scroller.getBoundingClientRect().top + Math.min(140, scroller.clientHeight * 0.22);
        let best = -1;
        let bestY = -Infinity;
        for (const i of cands) {
          const y = anchorTop(cv, rows[i].entry);
          if (y <= probe + 1 && y > bestY) { best = i; bestY = y; }
        }
        if (best >= 0) return best;

        // 探针线以上没有任何锚点（刚进章、还没滚到第一个标题）→ 取最靠上的那个
        let top = cands[0];
        let topY = Infinity;
        for (const i of cands) {
          const y = anchorTop(cv, rows[i].entry);
          if (y < topY) { topY = y; top = i; }
        }
        return top;
      };

      let lastActive = -1;
      /**
       * @param {{expand?: number}} [opt]
       */
      const mark = (opt = {}) => {
        if (!rows.length || !rows[0].item.isConnected) { markActive = null; return; }
        if (opt.expand != null) expandFor(opt.expand);

        const cur = ctx.view.currentIndex();
        const cands = [];
        for (let i = 0; i < rows.length; i += 1) {
          if (rows[i].entry.chapterIndex === cur) cands.push(i);
        }

        let active = -1;
        const freshClick = clicked
          && Date.now() - clicked.at < 1600
          && rows[clicked.i]
          && rows[clicked.i].entry.chapterIndex === cur;

        if (freshClick) {
          active = clicked.i;
        } else if (cands.length === 1) {
          active = cands[0];
        } else if (cands.length > 1) {
          const cv = ctx.view.chapterView(cur);
          active = cv ? pickByPosition(cv, cands) : cands[cands.length - 1];
        }

        rows.forEach((row, i) => row.item.classList.toggle('current', i === active));
        percent.textContent = '已读 ' + ctx.view.percentText();

        // 只在"当前条目换了"或首次标注时滚动面板，否则用户手动翻目录
        // 会被正文滚动一直拽回当前行
        if (active >= 0 && active !== lastActive && !rows[active].item.hidden) {
          reveal(rows[active].item);
        }
        lastActive = active;
      };

      if (!seeded) {
        // 一级展开、更深的收起：先看到全部章节，要往下钻再点开。
        // 按最小深度算"一级"，因为有些书的目录直接从 depth 1 起。
        let minDepth = 4;
        for (const row of rows) if (row.depth < minDepth) minDepth = row.depth;
        for (const row of rows) {
          if (row.kids && row.depth > minDepth) collapsed.add(row.idx);
        }
        seeded = true;
      }

      if (lastTtsChapter >= 0) expandFor(lastTtsChapter);

      applyVisibility();
      for (const row of rows) if (row.toggle) syncToggle(row);

      markActive = mark;
      mark();
    };

    /**
     * 折叠按钮与条目状态保持一致。
     * @param {{ item: HTMLElement, toggle: HTMLButtonElement|null, idx: number }} row
     */
    const syncToggle = (row) => {
      if (!row.toggle) return;
      const open = !collapsed.has(row.idx);
      row.item.classList.toggle('collapsed', !open);
      row.toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    };

    ctx.ui.registerPanel('toc', { title: '目录', render, pinnable: true });
    d.add(() => {
      markActive = null;
      ctx.ui.onPin = null;
      ctx.ui.unregisterPanel('toc');
    });
    d.add(ctx.ui.addToolbarButton({
      id: 'toc',
      label: '目录',
      title: '目录 (c)',
      onClick: () => ctx.ui.togglePanel('toc'),
    }));

    // 固定状态跟着书库走：下次打开同一本书还是贴在左边
    ctx.ui.onPin = (id, on) => {
      if (id === 'toc') ctx.settings.set({ tocPinned: on });
    };
    ctx.ui.setPinned('toc', !!ctx.settings.get().tocPinned);

    return d;
  },
};
