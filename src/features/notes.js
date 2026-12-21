/**
 * 标注与笔记。
 *
 * 选中正文后浮出小工具条：选颜色高亮，或写一条笔记。
 * 标注保存在 IndexedDB 的 annotations store，按章节 + 块序号 + 字符偏移定位；
 * 原文重排或用不同字号打开时，先按偏移校验，再退回按摘录文本查找。
 * 高亮走 CSS Custom Highlight API，不向正文插入任何节点。
 */

import { Disposable } from './registry.js';
import { CHANNELS, NOTE_COLORS } from '../render/highlights.js';
import * as db from '../platform/db.js';

const NOTE_COLOR_KEYS = Object.keys(NOTE_COLORS);

function uid() {
  return 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function downloadText(name, text, mime) {
  const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * 在给定章节视图里还原一条标注的块与偏移。
 * @param {any} cv
 * @param {any} ann
 */
function resolveNote(cv, ann) {
  const blocks = cv.blocks;
  if (!blocks.length) return null;
  const b = Math.min(blocks.length - 1, Math.max(0, ann.block | 0));
  const eb = Math.min(blocks.length - 1, Math.max(b, (ann.endBlock == null ? b : ann.endBlock | 0)));
  const start = Math.max(0, ann.start | 0);
  const end = Math.max(0, ann.end | 0);

  // 1. 原位校验：同块时直接核对摘录文本
  if (b === eb) {
    const text = blocks[b].textContent || '';
    if (start < end && end <= text.length && text.slice(start, end) === ann.text) {
      return { block: b, start, end, endBlock: eb, endOffset: end };
    }
  } else {
    const t1 = blocks[b].textContent || '';
    const t2 = blocks[eb].textContent || '';
    if (start <= t1.length && end <= t2.length && (t1.slice(start) + t2.slice(0, end)).indexOf(ann.text.slice(0, 20)) >= 0) {
      return { block: b, start, end, endBlock: eb, endOffset: end };
    }
  }

  // 2. 全文找摘录文本（标注创建后正文被重新解析时仍能落回原处）
  const needle = String(ann.text || '').trim();
  if (needle) {
    for (let i = 0; i < blocks.length; i++) {
      const text = blocks[i].textContent || '';
      const at = text.indexOf(needle);
      if (at >= 0) return { block: i, start: at, end: at + needle.length, endBlock: i, endOffset: at + needle.length };
    }
  }

  // 3. 兜底：尽量保留原始偏移
  const t = blocks[b].textContent || '';
  const s = Math.min(start, t.length);
  const e = b === eb ? Math.min(Math.max(s, end), t.length) : s;
  return { block: b, start: s, end: e, endBlock: eb, endOffset: e };
}

/**
 * 一条标注 → 若干 DOM Range。跨块选区会拆成每块一段。
 */
function rangesFor(cv, ann) {
  const pos = resolveNote(cv, ann);
  if (!pos) return [];
  const out = [];
  if (pos.block === pos.endBlock) {
    const len = Math.max(0, pos.end - pos.start);
    if (len > 0) {
      const r = cv.rangeAt(pos.block, pos.start, len);
      if (r) out.push(r);
    }
    return out;
  }
  const firstText = cv.blocks[pos.block].textContent || '';
  if (pos.start < firstText.length) {
    const r = cv.rangeAt(pos.block, pos.start, firstText.length - pos.start);
    if (r) out.push(r);
  }
  for (let i = pos.block + 1; i < pos.endBlock; i++) {
    const t = cv.blocks[i].textContent || '';
    if (!t.length) continue;
    const r = cv.rangeAt(i, 0, t.length);
    if (r) out.push(r);
  }
  if (pos.end > 0) {
    const r = cv.rangeAt(pos.endBlock, 0, pos.end);
    if (r) out.push(r);
  }
  return out;
}

export const notesFeature = {
  id: 'notes',
  deps: [],

  /** @param {any} ctx */
  async activate(ctx) {
    const d = new Disposable();
    /** @type {any[]} */
    let list = await db.listAnnotations(ctx.book.id).catch(() => []);
    list.sort((a, b) => (a.chapterIndex - b.chapterIndex) || (a.block - b.block) || (a.start - b.start));

    /** @type {Map<number, HTMLElement>} */
    const clickHandlers = new Map();
    let panelContainer = null;
    /** @type {any} */
    let pendingSnap = null;
    /** @type {any} */
    let editing = null;

    const chapterNameMap = new Map();
    for (const entry of ctx.book.toc) {
      if (!chapterNameMap.has(entry.chapterIndex)) chapterNameMap.set(entry.chapterIndex, entry.label);
    }
    const chapterName = (i) => chapterNameMap.get(i) || '第 ' + (i + 1) + ' 章';

    // ── 高亮渲染 ──────────────────────────────────────
    const clearNoteHighlights = () => {
      for (const c of NOTE_COLOR_KEYS) ctx.highlights.clear(NOTE_COLORS[c].channel);
      ctx.highlights.clear(CHANNELS.NOTE);
    };

    const applyHighlights = () => {
      clearNoteHighlights();
      /** @type {Record<string, Range[]>} */
      const groups = {};
      for (const c of NOTE_COLOR_KEYS) groups[c] = [];
      for (const ann of list) {
        const cv = ctx.view.chapterView(ann.chapterIndex);
        if (!cv) continue;
        const color = NOTE_COLORS[ann.color] ? ann.color : 'yellow';
        for (const r of rangesFor(cv, ann)) groups[color].push(r);
      }
      for (const c of NOTE_COLOR_KEYS) {
        if (groups[c].length) ctx.highlights.set(NOTE_COLORS[c].channel, groups[c]);
      }
    };

    // ── 选区工具条 ────────────────────────────────────
    const selBar = document.createElement('div');
    selBar.className = 'note-sel-bar hidden';
    for (const key of NOTE_COLOR_KEYS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'note-color-btn';
      b.title = '高亮：' + NOTE_COLORS[key].label;
      b.style.setProperty('--dot', NOTE_COLORS[key].css.replace('0.48', '0.95').replace('0.40', '0.95'));
      b.addEventListener('mousedown', (ev) => ev.preventDefault());
      b.addEventListener('click', () => {
        if (!pendingSnap) return;
        addAnnotation(pendingSnap, key, '');
        hideSelBar();
        try { document.getSelection().removeAllRanges(); } catch { /* noop */ }
      });
      selBar.appendChild(b);
    }
    const noteBtn = document.createElement('button');
    noteBtn.type = 'button';
    noteBtn.className = 'note-add-btn';
    noteBtn.textContent = '写笔记';
    noteBtn.addEventListener('mousedown', (ev) => ev.preventDefault());
    noteBtn.addEventListener('click', () => {
      if (!pendingSnap) return;
      const snap = pendingSnap;
      hideSelBar();
      openEditor({ snap, existing: null, rect: snap.rect });
    });
    selBar.appendChild(noteBtn);
    document.body.appendChild(selBar);

    // ── 笔记编辑浮层 ──────────────────────────────────
    const editor = document.createElement('div');
    editor.className = 'note-editor hidden';
    const edArea = document.createElement('textarea');
    edArea.className = 'note-editor-text';
    edArea.placeholder = '写点笔记…（留空则只保留高亮）';
    edArea.rows = 3;
    const edRow = document.createElement('div');
    edRow.className = 'note-editor-actions';
    const edSave = document.createElement('button');
    edSave.type = 'button';
    edSave.className = 'note-ed-btn primary';
    edSave.textContent = '保存';
    const edCancel = document.createElement('button');
    edCancel.type = 'button';
    edCancel.className = 'note-ed-btn';
    edCancel.textContent = '取消';
    edRow.append(edSave, edCancel);
    editor.append(edArea, edRow);
    document.body.appendChild(editor);

    const placeFloating = (el, rect) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const bw = el.offsetWidth || 260;
      const bh = el.offsetHeight || 44;
      let left = rect && rect.left != null ? rect.left : (vw - bw) / 2;
      let top = rect && rect.top != null ? rect.top : (vh - bh) / 2;
      if (rect && rect.top != null) top = rect.top + (rect.height || 0) + 8;
      left = Math.max(8, Math.min(vw - bw - 8, left));
      top = Math.max(8, Math.min(vh - bh - 8, top));
      el.style.left = Math.round(left) + 'px';
      el.style.top = Math.round(top) + 'px';
    };

    const hideSelBar = () => {
      selBar.classList.add('hidden');
      pendingSnap = null;
    };

    const closeEditor = () => {
      editor.classList.add('hidden');
      editing = null;
      edArea.value = '';
    };

    const openEditor = (opt) => {
      editing = opt;
      edArea.value = opt.existing ? (opt.existing.note || '') : '';
      editor.classList.remove('hidden');
      placeFloating(editor, opt.rect || null);
      setTimeout(() => edArea.focus(), 0);
    };

    edSave.addEventListener('click', async () => {
      const note = edArea.value.trim();
      const cur = editing;
      if (!cur) return;
      if (cur.existing) {
        cur.existing.note = note;
        cur.existing.updatedAt = Date.now();
        await db.saveAnnotation(cur.existing).catch(() => {});
        applyHighlights();
        renderPanel();
      } else if (cur.snap) {
        await addAnnotation(cur.snap, cur.color || 'yellow', note);
      }
      try { document.getSelection().removeAllRanges(); } catch { /* noop */ }
      closeEditor();
    });
    edCancel.addEventListener('click', closeEditor);
    d.listen(edArea, 'keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeEditor(); }
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); edSave.click(); }
    });
    d.listen(document, 'keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      if (!editor.classList.contains('hidden')) { ev.stopImmediatePropagation(); closeEditor(); }
    }, true);

    // ── 选区捕获 ──────────────────────────────────────
    const readSelection = () => {
      let sel = null;
      try { sel = document.getSelection(); } catch { return null; }
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
      const range = sel.getRangeAt(0);
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (!text) return null;
      const startFound = ctx.view.chapterViewContaining(range.startContainer);
      const endFound = ctx.view.chapterViewContaining(range.endContainer);
      if (!startFound || !endFound || startFound.index !== endFound.index) return null;
      const s = startFound.view.locate(range.startContainer, range.startOffset);
      const e = endFound.view.locate(range.endContainer, range.endOffset);
      if (!s || !e) return null;
      if (s.block > e.block || (s.block === e.block && s.offset >= e.offset)) return null;
      let rect = null;
      try {
        const rects = range.getClientRects();
        rect = rects && rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
      } catch { /* noop */ }
      return {
        chapterIndex: startFound.index,
        block: s.block,
        start: s.offset,
        endBlock: e.block,
        end: e.offset,
        text,
        rect,
      };
    };

    const refreshSelection = () => {
      if (!editor.classList.contains('hidden')) return;
      const snap = readSelection();
      if (!snap) { hideSelBar(); return; }
      pendingSnap = snap;
      selBar.classList.remove('hidden');
      placeFloating(selBar, snap.rect);
    };

    d.listen(document, 'mouseup', () => setTimeout(refreshSelection, 0));
    d.listen(document, 'keyup', (ev) => {
      if (ev.shiftKey || ev.key === 'Shift') setTimeout(refreshSelection, 0);
    });
    d.listen(ctx.view.scroller, 'scroll', hideSelBar, { passive: true });

    // ── 章节内已有高亮点击编辑 ────────────────────────
    const attachChapter = (index, cv) => {
      if (!cv || clickHandlers.has(index)) return;
      const onContentClick = (ev) => {
        if (editor.classList.contains('hidden') === false) return;
        const target = ev.target;
        if (target instanceof Element && target.closest('a, img, image')) return;
        const sel = document.getSelection();
        if (sel && !sel.isCollapsed) return;
        let caret = null;
        try { caret = document.caretRangeFromPoint(ev.clientX, ev.clientY); } catch { return; }
        if (!caret || !caret.startContainer) return;
        const hit = cv.locate(caret.startContainer, caret.startOffset);
        if (!hit) return;
        const found = list.find((ann) => {
          if (ann.chapterIndex !== index) return false;
          const pos = resolveNote(cv, ann);
          if (!pos) return false;
          if (hit.block === pos.block && hit.offset >= pos.start && hit.offset <= pos.end) return true;
          if (hit.block > pos.block && hit.block < pos.endBlock) return true;
          if (hit.block === pos.endBlock && hit.offset <= pos.end) return true;
          return false;
        });
        if (!found) return;
        openEditor({ existing: found, snap: null, rect: { left: ev.clientX, top: ev.clientY, height: 0 } });
      };
      cv.content.addEventListener('click', onContentClick);
      clickHandlers.set(index, onContentClick);
    };

    const detachChapter = (index, cv) => {
      const h = clickHandlers.get(index);
      if (h && cv && cv.content) cv.content.removeEventListener('click', h);
      clickHandlers.delete(index);
    };

    d.add(ctx.events.on('chapter:mounted', (index, cv) => {
      attachChapter(index, cv);
      applyHighlights();
    }));
    d.add(ctx.events.on('chapter:released', (index, cv) => {
      detachChapter(index, cv);
      // 等 boot 把这一章从 mounted 里删掉后再重算高亮，避免给已卸载的视图建 Range
      setTimeout(applyHighlights, 0);
    }));

    // 已经挂载的章节也补上（防止功能激活晚于首屏挂载）
    for (const [index, cv] of ctx.view.mountedChapters()) attachChapter(index, cv);

    // ── 数据操作 ──────────────────────────────────────
    async function addAnnotation(snap, color, note) {
      const rec = {
        id: uid(),
        bookId: ctx.book.id,
        chapterIndex: snap.chapterIndex,
        block: snap.block,
        start: snap.start,
        endBlock: snap.endBlock,
        end: snap.end,
        text: snap.text,
        note: note || '',
        color: NOTE_COLORS[color] ? color : 'yellow',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      list.push(rec);
      list.sort((a, b) => (a.chapterIndex - b.chapterIndex) || (a.block - b.block) || (a.start - b.start));
      await db.saveAnnotation(rec).catch(() => {});
      applyHighlights();
      renderPanel();
      ctx.ui.toast(note ? '笔记已保存' : '已添加高亮');
      return rec;
    }

    const jumpToAnnotation = async (ann) => {
      await ctx.view.goto(ann.chapterIndex);
      await new Promise((r) => requestAnimationFrame(r));
      const cv = ctx.view.chapterView(ann.chapterIndex);
      if (!cv) return;
      const pos = resolveNote(cv, ann);
      if (!pos) return;
      const range = cv.rangeAt(pos.block, pos.start, Math.max(1, pos.end - pos.start));
      if (!range) return;
      if (cv.paged) {
        cv.revealRange(range);
      } else {
        const rect = range.getBoundingClientRect();
        const base = ctx.view.scroller.getBoundingClientRect();
        ctx.view.scroller.scrollBy({ top: rect.top - base.top - ctx.view.scroller.clientHeight * 0.35, behavior: 'smooth' });
      }
    };

    const exportMarkdown = () => {
      const lines = ['# ' + (ctx.book.meta.title || '未命名') + ' · 标注与笔记', ''];
      let lastCh = -1;
      for (const ann of list) {
        if (ann.chapterIndex !== lastCh) {
          lastCh = ann.chapterIndex;
          lines.push('## ' + chapterName(ann.chapterIndex), '');
        }
        const quote = String(ann.text || '').replace(/\n/g, ' ');
        lines.push('> ' + quote, '');
        if (ann.note) lines.push(String(ann.note).replace(/\n/g, '\n\n'), '');
      }
      const safe = String(ctx.book.meta.title || 'book').replace(/[\\/:*?"<>|]/g, '_');
      downloadText(safe + '-标注.md', lines.join('\n'), 'text/markdown;charset=utf-8');
      ctx.ui.toast('已导出 Markdown');
    };

    const exportJson = () => {
      const safe = String(ctx.book.meta.title || 'book').replace(/[\\/:*?"<>|]/g, '_');
      const payload = {
        book: { id: ctx.book.id, title: ctx.book.meta.title, creator: ctx.book.meta.creator || '' },
        exportedAt: new Date().toISOString(),
        annotations: list.map((a) => ({
          chapterIndex: a.chapterIndex,
          chapterTitle: chapterName(a.chapterIndex),
          block: a.block,
          start: a.start,
          endBlock: a.endBlock,
          end: a.end,
          text: a.text,
          note: a.note || '',
          color: a.color || 'yellow',
          createdAt: a.createdAt,
          updatedAt: a.updatedAt,
        })),
      };
      downloadText(safe + '-标注.json', JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
      ctx.ui.toast('已导出 JSON');
    };

    // ── 侧栏面板 ──────────────────────────────────────
    const renderPanel = () => {
      if (!panelContainer || !panelContainer.isConnected) return;
      renderNotes(panelContainer);
    };

    const renderNotes = (container) => {
      panelContainer = container;
      container.replaceChildren();

      const head = document.createElement('div');
      head.className = 'notes-head';
      const count = document.createElement('span');
      count.className = 'notes-count';
      count.textContent = list.length ? list.length + ' 条标注' : '还没有标注';
      const tools = document.createElement('div');
      tools.className = 'notes-tools';
      const mdBtn = document.createElement('button');
      mdBtn.type = 'button';
      mdBtn.className = 'notes-tool-btn';
      mdBtn.textContent = '导出 MD';
      mdBtn.disabled = list.length === 0;
      mdBtn.addEventListener('click', exportMarkdown);
      const jsonBtn = document.createElement('button');
      jsonBtn.type = 'button';
      jsonBtn.className = 'notes-tool-btn';
      jsonBtn.textContent = 'JSON';
      jsonBtn.disabled = list.length === 0;
      jsonBtn.addEventListener('click', exportJson);
      tools.append(mdBtn, jsonBtn);
      head.append(count, tools);
      container.appendChild(head);

      if (list.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'panel-empty';
        empty.textContent = '在正文里选中一段文字，就能高亮或写笔记。';
        container.appendChild(empty);
        return;
      }

      const wrap = document.createElement('div');
      wrap.className = 'notes-list';
      for (const ann of list) {
        const item = document.createElement('div');
        item.className = 'note-item';

        const dot = document.createElement('span');
        dot.className = 'note-dot';
        const col = NOTE_COLORS[ann.color] || NOTE_COLORS.yellow;
        dot.style.background = col.css.replace('0.48', '1').replace('0.40', '1');

        const body = document.createElement('div');
        body.className = 'note-main';
        const ch = document.createElement('div');
        ch.className = 'note-ch';
        ch.textContent = chapterName(ann.chapterIndex);
        const quote = document.createElement('button');
        quote.type = 'button';
        quote.className = 'note-quote';
        quote.title = '跳到原文位置';
        quote.textContent = ann.text || '';
        quote.addEventListener('click', () => jumpToAnnotation(ann));
        body.append(ch, quote);

        if (ann.note) {
          const note = document.createElement('div');
          note.className = 'note-body';
          note.textContent = ann.note;
          body.appendChild(note);
        }

        const actions = document.createElement('div');
        actions.className = 'note-actions';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'note-act';
        edit.textContent = '编辑';
        edit.addEventListener('click', () => openEditor({ existing: ann, snap: null, rect: null }));
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'note-act danger';
        del.textContent = '删除';
        del.addEventListener('click', async () => {
          if (!confirm('删除这条标注？')) return;
          const i = list.indexOf(ann);
          if (i >= 0) list.splice(i, 1);
          await db.deleteAnnotation(ann.id).catch(() => {});
          applyHighlights();
          renderPanel();
          ctx.ui.toast('标注已删除');
        });
        actions.append(edit, del);
        body.appendChild(actions);

        item.append(dot, body);
        wrap.appendChild(item);
      }
      container.appendChild(wrap);
    };

    ctx.ui.registerPanel('notes', { title: '标注与笔记', render: renderNotes, pinnable: true });
    d.add(() => {
      ctx.ui.unregisterPanel('notes');
      detachAll();
    });
    d.add(ctx.ui.addToolbarButton({
      id: 'notes',
      label: '标注',
      title: '标注与笔记 (n)',
      onClick: () => ctx.ui.togglePanel('notes'),
    }));

    const detachAll = () => {
      for (const [idx, h] of Array.from(clickHandlers.entries())) {
        const cv = ctx.view.chapterView(idx);
        if (cv && cv.content) cv.content.removeEventListener('click', h);
      }
      clickHandlers.clear();
    };

    d.add(() => {
      selBar.remove();
      editor.remove();
      clearNoteHighlights();
      ctx.notes = null;
    });

    // 快捷键 n 由 shortcuts 读取 ctx.notes
    ctx.notes = {
      toggle: () => ctx.ui.togglePanel('notes'),
      refresh: applyHighlights,
      list: () => list.slice(),
    };

    // 首次挂载已存在的章节时补一次高亮
    requestAnimationFrame(applyHighlights);
    return d;
  },
};
