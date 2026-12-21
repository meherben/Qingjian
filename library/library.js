/**
 * 书架页。
 *
 * 导入流程：解析在 Worker、只把元数据落库、正文二进制原样存盘。
 * 书架管理：搜索、筛选（收藏/未读/在读/已读）、分组、排序、收藏、读完标记、标签与批量删除。
 */

import * as db from '../src/platform/db.js';
import * as parser from '../src/platform/parser-client.js';

const grid = document.getElementById('grid');
const empty = document.getElementById('empty');
const noMatch = document.getElementById('no-match');
const fileInput = document.getElementById('file-input');
const dropZone = document.getElementById('drop-zone');
const dropHint = document.getElementById('drop-hint');
const toastEl = document.getElementById('toast');
const searchInput = document.getElementById('lib-search');
const filterSel = document.getElementById('lib-filter');
const groupSel = document.getElementById('lib-group');
const sortSel = document.getElementById('lib-sort');
const batchToggle = document.getElementById('batch-toggle');
const batchBar = document.getElementById('batch-bar');
const batchCount = document.getElementById('batch-count');
const batchSelectAll = document.getElementById('batch-select-all');
const batchClear = document.getElementById('batch-clear');
const batchDelete = document.getElementById('batch-delete');
const batchDone = document.getElementById('batch-done');

let toastTimer = 0;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2800);
}

/** 能导入的文件：EPUB 与 Markdown（含 .markdown 长后缀） */
const ACCEPTED = /\.(epub|md|markdown|mdown|mkd)$/i;

/**
 * 用文件名生成稳定 id，重复导入同一本书会覆盖正文但保留书架元数据。
 * @param {File} file
 */
function idFor(file) {
  const base = file.name.replace(ACCEPTED, '');
  let h = 0x811c9dc5;
  const key = base + ':' + file.size;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'b' + h.toString(36) + '-' + base.replace(/[^\w\u4e00-\u9fa5-]/g, '').slice(0, 24);
}

/** @param {File} file */
async function importFile(file) {
  if (!ACCEPTED.test(file.name)) {
    toast('跳过不支持的文件：' + file.name + '（只支持 .epub / .md）');
    return;
  }
  const id = idFor(file);
  const old = await db.get('books', id).catch(() => null);
  toast((old ? '正在更新 ' : '正在导入 ') + file.name + ' …');

  try {
    const buffer = await file.arrayBuffer();
    const forParse = buffer.slice(0);
    const parsed = await parser.open(forParse, file.name);

    let cover = null;
    if (parsed.meta.coverHref) {
      try {
        const bytes = await parser.resource(parsed.meta.coverHref);
        const ext = parsed.meta.coverHref.slice(parsed.meta.coverHref.lastIndexOf('.') + 1).toLowerCase();
        const type = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }[ext] || 'image/jpeg';
        cover = new Blob([bytes], { type });
      } catch { /* 封面取不到不影响导入 */ }
    }

    await db.saveBook({
      id,
      buffer,
      cover,
      meta: { ...parsed.meta, chapterCount: parsed.chapters.length },
    });

    toast((old ? '已更新《' : '已导入《') + parsed.meta.title + '》，共 ' + parsed.chapters.length + ' 章');
    await refresh();
  } catch (err) {
    console.error(err);
    toast('导入失败：' + (err && err.message || err));
  }
}

/** @param {FileList|File[]} files */
async function importFiles(files) {
  for (const file of Array.from(files)) await importFile(file);
}

// ── 书架状态 ────────────────────────────────────────────
/** @type {any[]} */
let books = [];
/** @type {Map<string, any>} */
let progress = new Map();
let batchMode = false;
/** @type {Set<string>} */
const selected = new Set();

const pctOf = (book, p) => {
  if (book && book.read) return 1;
  return p && typeof p.percent === 'number' ? Math.max(0, Math.min(1, p.percent)) : 0;
};

const statusOf = (book, pct) => {
  if (book && book.read) return 'done';
  if (pct <= 0) return 'unread';
  if (pct >= 0.995) return 'done';
  return 'reading';
};

const matchesFilter = (book, p) => {
  const f = filterSel ? filterSel.value : 'all';
  const g = groupSel ? groupSel.value : '__all__';
  if (g === '__none__' && (book.group || '').trim()) return false;
  if (g !== '__all__' && g !== '__none__' && (book.group || '') !== g) return false;
  const pct = pctOf(book, p);
  if (f === 'fav') return !!book.favorite;
  if (f === 'unread') return statusOf(book, pct) === 'unread';
  if (f === 'reading') return statusOf(book, pct) === 'reading';
  if (f === 'done') return statusOf(book, pct) === 'done';
  return true;
};

const matchesQuery = (book, q) => {
  if (!q) return true;
  const hay = [book.title, book.creator, book.group, ...(book.tags || [])].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(q);
};

function visibleBooks() {
  const q = (searchInput && searchInput.value || '').trim().toLowerCase();
  const list = books.filter((b) => matchesFilter(b, progress.get(b.id)) && matchesQuery(b, q));
  const sort = sortSel ? sortSel.value : 'recent';
  const pct = (b) => pctOf(b, progress.get(b.id));
  list.sort((a, b) => {
    if (sort === 'title') return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN');
    if (sort === 'author') return String(a.creator || '').localeCompare(String(b.creator || ''), 'zh-CN');
    if (sort === 'added') return (b.addedAt || 0) - (a.addedAt || 0);
    if (sort === 'progress') return pct(b) - pct(a);
    return (b.lastOpenedAt || b.addedAt || 0) - (a.lastOpenedAt || a.addedAt || 0);
  });
  return list;
}

function syncGroupOptions() {
  if (!groupSel) return;
  const cur = groupSel.value || '__all__';
  const groups = Array.from(new Set(books.map((b) => (b.group || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  groupSel.replaceChildren();
  const all = document.createElement('option');
  all.value = '__all__';
  all.textContent = '全部分组';
  groupSel.appendChild(all);
  const none = document.createElement('option');
  none.value = '__none__';
  none.textContent = '未分组';
  groupSel.appendChild(none);
  for (const g of groups) {
    const o = document.createElement('option');
    o.value = g;
    o.textContent = g;
    groupSel.appendChild(o);
  }
  groupSel.value = groups.includes(cur) || cur === '__none__' ? cur : '__all__';
}

function syncBatchBar() {
  if (batchBar) batchBar.classList.toggle('hidden', !batchMode);
  if (batchToggle) {
    batchToggle.textContent = batchMode ? '退出批量' : '批量管理';
    batchToggle.classList.toggle('active', batchMode);
  }
  if (batchCount) batchCount.textContent = '已选 ' + selected.size + ' 本';
  if (batchDelete) batchDelete.disabled = selected.size === 0;
}

/** @param {string} title */
function fallbackCover(title) {
  const div = document.createElement('div');
  div.className = 'cover cover-fallback';
  div.textContent = title;
  return div;
}

/** 渲染书架 */
function render() {
  const list = visibleBooks();
  grid.replaceChildren();
  empty.classList.toggle('hidden', books.length > 0);
  noMatch.classList.toggle('hidden', !(books.length > 0 && list.length === 0));

  for (const book of list) {
    const card = document.createElement('div');
    card.className = 'card' + (selected.has(book.id) ? ' selected' : '');
    card.tabIndex = 0;
    card.dataset.id = book.id;

    if (batchMode) {
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'card-check';
      check.checked = selected.has(book.id);
      check.addEventListener('click', (ev) => ev.stopPropagation());
      check.addEventListener('change', () => {
        if (check.checked) selected.add(book.id);
        else selected.delete(book.id);
        card.classList.toggle('selected', check.checked);
        syncBatchBar();
      });
      card.appendChild(check);
    }

    const coverWrap = document.createElement('div');
    coverWrap.className = 'card-cover-wrap';

    if (book.cover) {
      const img = document.createElement('img');
      img.className = 'cover';
      img.loading = 'lazy';
      img.alt = book.title;
      const url = URL.createObjectURL(book.cover);
      img.src = url;
      img.addEventListener('load', () => URL.revokeObjectURL(url), { once: true });
      img.addEventListener('error', () => {
        URL.revokeObjectURL(url);
        img.replaceWith(fallbackCover(book.title));
      }, { once: true });
      coverWrap.appendChild(img);
    } else {
      coverWrap.appendChild(fallbackCover(book.title));
    }

    const p = progress.get(book.id);
    const pct = pctOf(book, p);
    const status = statusOf(book, pct);

    const badges = document.createElement('div');
    badges.className = 'card-badges';
    if (book.favorite) {
      const b = document.createElement('span');
      b.className = 'card-badge fav';
      b.textContent = '★';
      b.title = '已收藏';
      badges.appendChild(b);
    }
    if (status === 'done') {
      const b = document.createElement('span');
      b.className = 'card-badge done';
      b.textContent = '已读';
      badges.appendChild(b);
    }
    if (badges.childElementCount) coverWrap.appendChild(badges);

    const bar = document.createElement('div');
    bar.className = 'card-progress';
    const barFill = document.createElement('i');
    barFill.style.width = Math.round(pct * 100) + '%';
    bar.appendChild(barFill);
    coverWrap.appendChild(bar);

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = book.title;

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    const pctText = status === 'unread' ? '未读' : Math.round(pct * 100) + '%';
    const size = (book.size / 1024 / 1024).toFixed(1) + ' MB';
    meta.textContent = (book.creator ? book.creator + ' · ' : '') + book.chapterCount + ' 章 · ' + size + ' · ' + pctText;

    const extra = document.createElement('div');
    extra.className = 'card-extra';
    if (book.group) {
      const chip = document.createElement('span');
      chip.className = 'chip group';
      chip.textContent = book.group;
      extra.appendChild(chip);
    }
    for (const tag of (book.tags || [])) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = tag;
      extra.appendChild(chip);
    }
    if (extra.childElementCount) card.append(coverWrap, title, meta, extra);
    else card.append(coverWrap, title, meta);

    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const mkAct = (label, titleText, cls) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'card-act ' + (cls || '');
      btn.textContent = label;
      btn.title = titleText;
      btn.addEventListener('click', (ev) => ev.stopPropagation());
      return btn;
    };

    const fav = mkAct(book.favorite ? '★' : '☆', book.favorite ? '取消收藏' : '收藏', book.favorite ? 'on' : '');
    fav.addEventListener('click', async () => {
      await db.updateBook(book.id, { favorite: !book.favorite }).catch(() => {});
      book.favorite = !book.favorite;
      render();
    });
    const done = mkAct(book.read ? '☑' : '☐', book.read ? '标为未读' : '标为已读', book.read ? 'on' : '');
    done.addEventListener('click', async () => {
      await db.updateBook(book.id, { read: !book.read }).catch(() => {});
      book.read = !book.read;
      render();
    });
    const edit = mkAct('✎', '编辑分组与标签');
    edit.addEventListener('click', async () => {
      const group = prompt('分组（留空表示未分组）', book.group || '');
      if (group === null) return;
      const tagsRaw = prompt('标签（用逗号分隔）', (book.tags || []).join(', '));
      if (tagsRaw === null) return;
      const tags = tagsRaw.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean).slice(0, 12);
      await db.updateBook(book.id, { group: group.trim(), tags }).catch(() => {});
      book.group = group.trim();
      book.tags = tags;
      syncGroupOptions();
      render();
    });
    const del = mkAct('×', '删除', 'danger');
    del.addEventListener('click', async () => {
      if (!confirm('删除《' + book.title + '》？阅读进度与标注也会一起删掉。')) return;
      await db.deleteBook(book.id);
      selected.delete(book.id);
      await refresh();
    });
    actions.append(fav, done, edit, del);
    card.appendChild(actions);

    const open = () => {
      if (batchMode) {
        if (selected.has(book.id)) selected.delete(book.id);
        else selected.add(book.id);
        render();
        syncBatchBar();
        return;
      }
      location.href = '../reader/index.html?book=' + encodeURIComponent(book.id);
    };
    card.addEventListener('click', open);
    card.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });

    grid.appendChild(card);
  }
  syncBatchBar();
}

async function refresh() {
  const [list, progressRows] = await Promise.all([db.listBooks(), db.all('progress')]);
  books = list;
  progress = new Map(progressRows.map((r) => [r.bookId, r]));
  for (const id of Array.from(selected)) {
    if (!books.some((b) => b.id === id)) selected.delete(id);
  }
  syncGroupOptions();
  render();
}

// ── 工具栏事件 ──
if (searchInput) {
  let searchTimer = 0;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 80);
  });
}
if (filterSel) filterSel.addEventListener('change', render);
if (groupSel) groupSel.addEventListener('change', render);
if (sortSel) sortSel.addEventListener('change', render);

if (batchToggle) {
  batchToggle.addEventListener('click', () => {
    batchMode = !batchMode;
    selected.clear();
    render();
  });
}
if (batchDone) {
  batchDone.addEventListener('click', () => {
    batchMode = false;
    selected.clear();
    render();
  });
}
if (batchClear) {
  batchClear.addEventListener('click', () => { selected.clear(); render(); });
}
if (batchSelectAll) {
  batchSelectAll.addEventListener('click', () => {
    for (const b of visibleBooks()) selected.add(b.id);
    render();
  });
}
if (batchDelete) {
  batchDelete.addEventListener('click', async () => {
    if (selected.size === 0) return;
    if (!confirm('删除选中的 ' + selected.size + ' 本书？阅读进度与标注也会一起删掉。')) return;
    const ids = Array.from(selected);
    for (const id of ids) await db.deleteBook(id).catch(() => {});
    selected.clear();
    toast('已删除 ' + ids.length + ' 本书');
    await refresh();
  });
}

// ── 导入事件绑定 ──
fileInput.addEventListener('change', async () => {
  if (fileInput.files && fileInput.files.length) await importFiles(fileInput.files);
  fileInput.value = '';
});

let dragDepth = 0;
window.addEventListener('dragenter', (ev) => {
  ev.preventDefault();
  dragDepth++;
  dropHint.classList.remove('hidden');
  dropZone.classList.add('dragging');
});
window.addEventListener('dragover', (ev) => { ev.preventDefault(); });
window.addEventListener('dragleave', (ev) => {
  ev.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    dropHint.classList.add('hidden');
    dropZone.classList.remove('dragging');
  }
});
window.addEventListener('drop', async (ev) => {
  ev.preventDefault();
  dragDepth = 0;
  dropHint.classList.add('hidden');
  dropZone.classList.remove('dragging');
  if (ev.dataTransfer && ev.dataTransfer.files.length) await importFiles(ev.dataTransfer.files);
});

refresh().catch((err) => {
  console.error(err);
  toast('读取书架失败：' + (err && err.message || err));
});
