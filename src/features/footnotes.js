/**
 * 脚注预览与插图灯箱。
 *
 * 脚注：点击正文里的内部链接，先在本章里找目标元素，弹出小卡片预览；
 * 卡片上可以继续跳到目标位置（分页模式会翻到对应页）。
 * 跨章节的相对链接按文件名匹配书内章节。
 *
 * 插图：点击正文图片打开全屏灯箱，支持滚轮/按钮缩放、拖动平移、双击还原、Esc 关闭。
 */

import { Disposable } from './registry.js';

function basename(path) {
  return String(path || '').split(/[\\/]/).pop() || '';
}

export const footnotesFeature = {
  id: 'footnotes',
  deps: [],

  /** @param {any} ctx */
  activate(ctx) {
    const d = new Disposable();
    /** @type {Map<number, (ev:MouseEvent)=>void>} */
    const handlers = new Map();

    // ── 脚注浮层 ──────────────────────────────────────
    const pop = document.createElement('div');
    pop.className = 'footnote-pop hidden';
    const popText = document.createElement('div');
    popText.className = 'footnote-pop-text';
    const popActions = document.createElement('div');
    popActions.className = 'footnote-pop-actions';
    const popGoto = document.createElement('button');
    popGoto.type = 'button';
    popGoto.className = 'footnote-btn primary';
    popGoto.textContent = '跳到原文';
    const popClose = document.createElement('button');
    popClose.type = 'button';
    popClose.className = 'footnote-btn';
    popClose.textContent = '关闭';
    popActions.append(popGoto, popClose);
    pop.append(popText, popActions);
    document.body.appendChild(pop);

    let popTarget = null;
    let popChapterView = null;

    const closePop = () => {
      pop.classList.add('hidden');
      popTarget = null;
      popChapterView = null;
    };

    const positionNear = (el, rect) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const bw = el.offsetWidth || 320;
      const bh = el.offsetHeight || 120;
      let left = rect ? rect.left : (vw - bw) / 2;
      let top = rect ? rect.bottom + 8 : (vh - bh) / 2;
      if (top + bh > vh - 8) top = rect ? Math.max(8, rect.top - bh - 8) : (vh - bh) / 2;
      el.style.left = Math.round(Math.max(8, Math.min(vw - bw - 8, left))) + 'px';
      el.style.top = Math.round(Math.max(8, Math.min(vh - bh - 8, top))) + 'px';
    };

    const showPop = (cv, target, rect) => {
      const text = (target.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) return;
      popText.textContent = text.length > 420 ? text.slice(0, 420) + '…' : text;
      popTarget = target;
      popChapterView = cv;
      pop.classList.remove('hidden');
      positionNear(pop, rect);
    };

    popGoto.addEventListener('click', () => {
      if (!popTarget) return;
      if (popChapterView && popChapterView.paged) popChapterView.revealElement(popTarget);
      else if (popTarget.scrollIntoView) popTarget.scrollIntoView({ block: 'center', behavior: 'smooth' });
      closePop();
    });
    popClose.addEventListener('click', closePop);

    d.listen(document, 'mousedown', (ev) => {
      if (pop.classList.contains('hidden')) return;
      const t = ev.target;
      if (t instanceof Node && pop.contains(t)) return;
      closePop();
    });

    // ── 图片灯箱 ──────────────────────────────────────
    const box = document.createElement('div');
    box.className = 'lightbox hidden';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', '图片预览');
    const stage = document.createElement('div');
    stage.className = 'lightbox-stage';
    const pic = document.createElement('img');
    pic.className = 'lightbox-img';
    pic.alt = '';
    pic.draggable = false;
    stage.appendChild(pic);
    const tools = document.createElement('div');
    tools.className = 'lightbox-tools';
    const mkTool = (label, title) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lightbox-btn';
      b.textContent = label;
      b.title = title;
      return b;
    };
    const btnOut = mkTool('−', '缩小');
    const btnReset = mkTool('1:1', '重置缩放');
    const btnIn = mkTool('+', '放大');
    const btnClose = mkTool('×', '关闭 (Esc)');
    btnClose.classList.add('close');
    tools.append(btnOut, btnReset, btnIn, btnClose);
    const caption = document.createElement('div');
    caption.className = 'lightbox-caption';
    box.append(stage, tools, caption);
    document.body.appendChild(box);

    let scale = 1;
    let tx = 0;
    let ty = 0;
    let drag = null;

    const applyTransform = () => {
      pic.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    };
    const resetImg = () => { scale = 1; tx = 0; ty = 0; applyTransform(); };
    const setScale = (next) => {
      scale = Math.max(0.25, Math.min(6, next));
      if (scale <= 1) { tx = 0; ty = 0; }
      applyTransform();
    };
    const openLightbox = (src, alt) => {
      if (!src) return;
      pic.src = src;
      pic.alt = alt || '';
      caption.textContent = alt || '';
      resetImg();
      box.classList.remove('hidden');
      document.documentElement.classList.add('lightbox-open');
    };
    const closeLightbox = () => {
      box.classList.add('hidden');
      pic.removeAttribute('src');
      document.documentElement.classList.remove('lightbox-open');
      drag = null;
    };

    d.listen(btnClose, 'click', closeLightbox);
    d.listen(box, 'click', (ev) => { if (ev.target === box || ev.target === stage) closeLightbox(); });
    d.listen(btnIn, 'click', () => setScale(scale * 1.25));
    d.listen(btnOut, 'click', () => setScale(scale / 1.25));
    d.listen(btnReset, 'click', resetImg);
    d.listen(stage, 'wheel', (ev) => {
      ev.preventDefault();
      if (ev.deltaY < 0) setScale(scale * 1.12);
      else setScale(scale / 1.12);
    }, { passive: false });
    d.listen(stage, 'dblclick', () => { if (scale === 1) setScale(2); else resetImg(); });
    d.listen(pic, 'pointerdown', (ev) => {
      if (scale <= 1) return;
      drag = { x: ev.clientX, y: ev.clientY, tx, ty };
      try { pic.setPointerCapture(ev.pointerId); } catch { /* noop */ }
    });
    d.listen(pic, 'pointermove', (ev) => {
      if (!drag) return;
      tx = drag.tx + (ev.clientX - drag.x);
      ty = drag.ty + (ev.clientY - drag.y);
      applyTransform();
    });
    const endDrag = () => { drag = null; };
    d.listen(pic, 'pointerup', endDrag);
    d.listen(pic, 'pointercancel', endDrag);
    d.listen(document, 'keydown', (ev) => {
      if (box.classList.contains('hidden')) return;
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopImmediatePropagation(); closeLightbox(); }
      else if (ev.key === '+' || ev.key === '=') { ev.preventDefault(); setScale(scale * 1.25); }
      else if (ev.key === '-') { ev.preventDefault(); setScale(scale / 1.25); }
      else if (ev.key === '0') { ev.preventDefault(); resetImg(); }
    }, true);

    // ── 章节点击代理 ──────────────────────────────────
    const resolveChapter = (cv, href) => {
      const file = href.split('#')[0];
      if (!file) return null;
      const norm = file.replace(/^\.\//, '');
      const base = basename(norm);
      for (const ch of ctx.book.chapters) {
        const h = String(ch.href || '');
        if (h === norm || h.endsWith('/' + norm) || basename(h) === base) return ch.index;
      }
      return null;
    };

    const handleClick = (index, cv, ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;

      const img = target.closest('img, image');
      if (img) {
        const src = img.getAttribute('src') || img.getAttribute('href') || img.getAttribute('xlink:href') || '';
        if (src) {
          ev.preventDefault();
          openLightbox(src, img.getAttribute('alt') || '');
        }
        return;
      }

      const link = target.closest('a[href]');
      if (!link) return;
      const rawHref = link.getAttribute('href') || '';
      if (!rawHref) return;
      const href = rawHref.trim();
      if (/^(mailto:|tel:)/i.test(href)) return;
      ev.preventDefault();

      if (/^https?:/i.test(href)) {
        window.open(href, '_blank', 'noopener,noreferrer');
        return;
      }

      const [filePart, fragPart] = href.split('#');
      const frag = fragPart || '';
      let targetChapter = index;
      let targetView = cv;
      if (filePart) {
        const idx = resolveChapter(cv, href);
        if (idx == null) return;
        targetChapter = idx;
        if (idx !== index) {
          ctx.view.goto(idx, frag).then(() => {
            if (frag) {
              const ncv = ctx.view.chapterView(idx);
              if (ncv) setTimeout(() => ncv.scrollToId(frag), 60);
            }
          });
          return;
        }
      }

      const anchor = frag ? targetView.findAnchor(frag) : null;
      if (!anchor) return;
      const rect = link.getBoundingClientRect();
      const text = (anchor.textContent || '').trim();
      if (text && text.length <= 560) {
        showPop(targetView, anchor, rect);
      } else {
        if (targetView.paged) targetView.revealElement(anchor);
        else anchor.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    };

    const attach = (index, cv) => {
      detach(index);
      const fn = (ev) => handleClick(index, cv, ev);
      cv.content.addEventListener('click', fn);
      handlers.set(index, fn);
    };
    const detach = (index) => {
      const fn = handlers.get(index);
      const cv = ctx.view.chapterView(index);
      if (fn && cv && cv.content) cv.content.removeEventListener('click', fn);
      handlers.delete(index);
    };

    d.add(ctx.events.on('chapter:mounted', (index, cv) => attach(index, cv)));
    d.add(ctx.events.on('chapter:released', (index) => detach(index)));

    // 已经挂载的章节也补上
    for (const [index, cv] of ctx.view.mountedChapters()) attach(index, cv);

    d.add(() => {
      for (const index of Array.from(handlers.keys())) detach(index);
      pop.remove();
      box.remove();
      document.documentElement.classList.remove('lightbox-open');
    });

    return d;
  },
};
