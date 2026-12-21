/**
 * 快捷键。
 *
 * 两条规则：
 *   1. 输入框里打字时一律不拦截
 *   2. 面板打开时只保留 Esc，避免"在搜索框里按 j 结果页面滚走了"
 */

import { Disposable } from './registry.js';

const PAGE_RATIO = 0.88;

export const shortcutsFeature = {
  id: 'shortcuts',
  deps: [],

  /** @param {any} ctx */
  activate(ctx) {
    const d = new Disposable();

    /** @param {EventTarget|null} t */
    const isTyping = (t) => {
      if (!(t instanceof HTMLElement)) return false;
      const tag = t.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable;
    };

    /** @param {number} dir */
    const page = (dir) => {
      if (ctx.settings.get().viewMode === 'paged' && typeof ctx.view.nextPage === 'function') {
        if (dir > 0) ctx.view.nextPage();
        else ctx.view.prevPage();
        return;
      }
      const s = ctx.view.scroller;
      s.scrollBy({ top: s.clientHeight * PAGE_RATIO * dir, behavior: 'smooth' });
    };

    d.listen(document, 'keydown', (ev) => {
      // Ctrl/Cmd+F 要在"输入框里不拦截"之前处理：
      // 光标已经在搜索框里时按 Ctrl+F，期望的是聚焦/全选，而不是弹出浏览器的页内查找
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f') {
        ev.preventDefault();
        ctx.search?.open();
        return;
      }
      if (ev.defaultPrevented || ev.isComposing || isTyping(ev.composedPath()[0] || ev.target)) return;
      if (ev.ctrlKey || ev.metaKey) return;
      if (ev.altKey) return;

      const openId = ctx.ui.panelOpen();
      // 固定的目录不挡快捷键：它常驻左侧，但不该让空格键失效
      const blocking = !!openId && !ctx.ui.isPinned(openId);
      if (blocking && ev.key !== 'Escape') return;

      switch (ev.key) {
        case ' ': {
          // 原生按钮仍由浏览器处理空格，避免同时触发按钮和朗读。
          const target = ev.composedPath()[0] || ev.target;
          if (target instanceof Element && target.closest('button, summary, [role="button"]')) return;
          ev.preventDefault();
          if (ev.shiftKey) page(-1);
          else if (!ev.repeat) ctx.events.emit('tts:play-pause');
          break;
        }
        case 'PageDown':
          ev.preventDefault(); page(1); break;
        case 'PageUp':
          ev.preventDefault(); page(-1); break;
        case 'ArrowRight':
          ev.preventDefault(); page(1); break;
        case 'ArrowLeft':
          ev.preventDefault(); page(-1); break;
        case ']':
          ev.preventDefault(); ctx.view.goto(Math.min(ctx.view.count - 1, ctx.view.currentIndex() + 1)); break;
        case '[':
          ev.preventDefault(); ctx.view.goto(Math.max(0, ctx.view.currentIndex() - 1)); break;
        case 'Escape':
          if (openId) { ev.preventDefault(); ctx.ui.closePanel(); }
          break;
        case '/':
          ev.preventDefault();
          ctx.search?.open();
          break;
        case 'c':
          ev.preventDefault();
          ctx.ui.togglePanel('toc');
          break;
        case 'b':
          ev.preventDefault();
          if (ctx.ui.panelOpen() !== 'toc') ctx.ui.openPanel('toc');
          ctx.ui.togglePin('toc');
          break;
        case 's':
          ev.preventDefault();
          ctx.ui.togglePanel('settings');
          break;
        case 'n':
          ev.preventDefault();
          if (ctx.notes) ctx.notes.toggle();
          else ctx.ui.togglePanel('notes');
          break;
        case 'Home':
          ev.preventDefault();
          if (ctx.settings.get().viewMode === 'paged' && typeof ctx.view.nextPage === 'function') {
            ctx.view.gotoChapterPage(0, 0);
          } else {
            ctx.view.goto(0);
          }
          break;
        case 't':
          ev.preventDefault();
          ctx.events.emit('tts:toggle');
          break;
        case '=':
        case '+':
          ev.preventDefault();
          ctx.settings.set({ fontSize: Math.min(34, ctx.settings.get().fontSize + 1) });
          break;
        case '-':
          ev.preventDefault();
          ctx.settings.set({ fontSize: Math.max(12, ctx.settings.get().fontSize - 1) });
          break;
        default:
          break;
      }
    });

    return d;
  },
};
