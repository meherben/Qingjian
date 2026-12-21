/**
 * 书架页。
 *
 * 导入流程刻意做成"解析在 Worker、只把元数据落库、正文二进制原样存盘"：
 * 导入一本 50 MB 的书，主线程唯一的重活是把 File 读成 ArrayBuffer。
 */

import * as db from '../src/platform/db.js';
import * as parser from '../src/platform/parser-client.js';

const grid = document.getElementById('grid');
const empty = document.getElementById('empty');
const fileInput = document.getElementById('file-input');
const dropZone = document.getElementById('drop-zone');
const dropHint = document.getElementById('drop-hint');
const toastEl = document.getElementById('toast');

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
 * 用文件名生成稳定 id，重复导入同一本书会覆盖而不是堆副本。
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

/**
 * @param {File} file
 */
async function importFile(file) {
  if (!ACCEPTED.test(file.name)) {
    toast('跳过不支持的文件：' + file.name + '（只支持 .epub / .md）');
    return;
  }
  const id = idFor(file);
  toast('正在导入 ' + file.name + ' …');

  try {
    const buffer = await file.arrayBuffer();

    // 复制一份给解析器（会被 transfer 走），原 buffer 留着入库
    const forParse = buffer.slice(0);
    // 带上文件名：Markdown 没有内嵌标题时，书名只能从这里来
    const parsed = await parser.open(forParse, file.name);

    let cover = null;
    if (parsed.meta.coverHref) {
      try {
        const bytes = await parser.resource(parsed.meta.coverHref);
        // 必须给正确的 MIME，否则 img 拿不到类型会渲染失败
        const ext = parsed.meta.coverHref.slice(parsed.meta.coverHref.lastIndexOf('.') + 1).toLowerCase();
        const type = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }[ext] || 'image/jpeg';
        cover = new Blob([bytes], { type });
      } catch { /* 封面取不到不影响导入 */ }
    }

    await db.saveBook({
      id,
      buffer,
      cover,
      meta: {
        ...parsed.meta,
        chapterCount: parsed.chapters.length,
      },
    });

    toast(`已导入《${parsed.meta.title}》，共 ${parsed.chapters.length} 章`);
    await render();
  } catch (err) {
    console.error(err);
    toast('导入失败：' + (err && err.message || err));
  }
}

/**
 * @param {FileList|File[]} files
 */
async function importFiles(files) {
  for (const file of Array.from(files)) {
    await importFile(file);
  }
}

/** 渲染书架 */
async function render() {
  const [books, progressRows] = await Promise.all([db.listBooks(), db.all('progress')]);
  /** @type {Map<string, any>} */
  const progress = new Map(progressRows.map((r) => [r.bookId, r]));

  grid.replaceChildren();
  empty.classList.toggle('hidden', books.length > 0);

  for (const book of books) {
    const card = document.createElement('div');
    card.className = 'card';
    card.tabIndex = 0;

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
      card.appendChild(img);
    } else {
      card.appendChild(fallbackCover(book.title));
    }

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = book.title;

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    const p = progress.get(book.id);
    const pct = p && typeof p.percent === 'number' ? (p.percent * 100).toFixed(1) + '%' : '未读';
    const size = (book.size / 1024 / 1024).toFixed(1) + ' MB';
    meta.textContent = `${book.chapterCount} 章 · ${size} · ${pct}`;

    card.append(title, meta);

    const del = document.createElement('button');
    del.className = 'card-del';
    del.title = '删除';
    del.textContent = '×';
    del.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (!confirm(`删除《${book.title}》？阅读进度也会一起删掉。`)) return;
      await db.deleteBook(book.id);
      await render();
    });
    card.appendChild(del);

    const open = () => { location.href = '../reader/index.html?book=' + encodeURIComponent(book.id); };
    card.addEventListener('click', open);
    card.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });

    grid.appendChild(card);
  }
}

/** @param {string} title */
function fallbackCover(title) {
  const div = document.createElement('div');
  div.className = 'cover cover-fallback';
  div.textContent = title;
  return div;
}

// ── 事件绑定 ──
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

render().catch((err) => {
  console.error(err);
  toast('读取书架失败：' + (err && err.message || err));
});
