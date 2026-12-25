/**
 * IndexedDB 仓储。整个扩展只有这一处持久化。
 *
 * 为什么不用 chrome.storage：它是异步 KV，没有事务、没有索引，
 * 存几百本书的正文会变成一场手写序列化的灾难。
 * 为什么不用 localStorage：同步 API，一次读写就能让滚动掉帧。
 */

const DB_NAME = 'reader';
/**
 * v2 新增三个 store：
 *   tts      按书保存的朗读断点
 *   ttsMeta  音频缓存的元数据（只有几十字节，淘汰时全量扫描不心疼）
 *   ttsBlob  音频缓存本体
 * 把元数据和 blob 分开是关键：算缓存占用、做 LRU 淘汰时只读 ttsMeta，
 * 不会把几百兆音频全量读进内存。
 *
 * v3 新增三个 store（整本音频导出）：
 *   exportTasks     每本书一个导出任务（配置、状态、告警）
 *   exportChunks    章内逐句分片（audio blob + 元数据），写完一句存一条
 *   exportChapters  已合并章节（MP3 blob + 逐句时间戳）
 *
 * v4 新增两个 store（离线音频播放）：
 *   offlineBooks     导入到本地的导出音频包（书籍概要 + 章节索引，不含音频本体）
 *   offlineChapters  每章一条：章节音频 blob + 逐句时间戳（key = bookId:chapterIndex）
 */
const DB_VERSION = 4;

/** @type {Promise<IDBDatabase>|null} */
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) {
        const s = db.createObjectStore('books', { keyPath: 'id' });
        s.createIndex('lastOpenedAt', 'lastOpenedAt');
      }
      if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('progress')) {
        db.createObjectStore('progress', { keyPath: 'bookId' });
      }
      if (!db.objectStoreNames.contains('annotations')) {
        const s = db.createObjectStore('annotations', { keyPath: 'id' });
        s.createIndex('bookId', 'bookId');
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('tts')) {
        db.createObjectStore('tts', { keyPath: 'bookId' });
      }
      if (!db.objectStoreNames.contains('ttsMeta')) {
        const s = db.createObjectStore('ttsMeta', { keyPath: 'key' });
        s.createIndex('at', 'at');
      }
      if (!db.objectStoreNames.contains('ttsBlob')) {
        db.createObjectStore('ttsBlob', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('exportTasks')) {
        db.createObjectStore('exportTasks', { keyPath: 'bookId' });
      }
      if (!db.objectStoreNames.contains('exportChunks')) {
        const s = db.createObjectStore('exportChunks', { keyPath: 'id' });
        s.createIndex('bookId', 'bookId');
      }
      if (!db.objectStoreNames.contains('exportChapters')) {
        const s = db.createObjectStore('exportChapters', { keyPath: 'id' });
        s.createIndex('bookId', 'bookId');
      }
      if (!db.objectStoreNames.contains('offlineBooks')) {
        db.createObjectStore('offlineBooks', { keyPath: 'bookId' });
      }
      if (!db.objectStoreNames.contains('offlineChapters')) {
        const s = db.createObjectStore('offlineChapters', { keyPath: 'id' });
        s.createIndex('bookId', 'bookId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/**
 * @template T
 * @param {string} store
 * @param {IDBTransactionMode} mode
 * @param {(s:IDBObjectStore)=>IDBRequest<T>} fn
 * @returns {Promise<T>}
 */
async function run(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * @param {string} store
 * @param {IDBValidKey} key
 */
export const get = (store, key) => run(store, 'readonly', (s) => s.get(key));

/**
 * @param {string} store
 * @param {any} value
 */
export const put = (store, value) => run(store, 'readwrite', (s) => s.put(value));

/**
 * @param {string} store
 * @param {IDBValidKey} key
 */
export const del = (store, key) => run(store, 'readwrite', (s) => s.delete(key));

/**
 * @param {string} store
 */
export const all = (store) => run(store, 'readonly', (s) => s.getAll());

/**
 * 按索引取。
 * @param {string} store
 * @param {string} index
 * @param {IDBValidKey} key
 */
export const allByIndex = (store, index, key) =>
  run(store, 'readonly', (s) => s.index(index).getAll(key));

/** 书架列表，按最近打开排序 */
export async function listBooks() {
  const books = await all('books');
  return books.sort((a, b) => (b.lastOpenedAt || b.addedAt || 0) - (a.lastOpenedAt || a.addedAt || 0));
}

/**
 * 导入一本书。文件二进制和元数据分两个 store，
 * 书架页只需要元数据，不用把几十 MB 正文读进内存。
 * @param {{id:string, buffer:ArrayBuffer, meta:any, cover?:Blob|null}} param
 */
export async function saveBook({ id, buffer, meta, cover = null }) {
  const old = await get('books', id).catch(() => null);
  await put('files', { id, buffer });
  await put('books', {
    ...(old || {}),
    id,
    title: meta.title,
    creator: meta.creator,
    language: meta.language,
    chapterCount: meta.chapterCount || 0,
    size: buffer.byteLength,
    cover: cover || (old && old.cover) || null,
    addedAt: (old && old.addedAt) || Date.now(),
    lastOpenedAt: (old && old.lastOpenedAt) || 0,
    favorite: !!(old && old.favorite),
    read: !!(old && old.read),
    group: (old && old.group) || '',
    tags: Array.isArray(old && old.tags) ? old.tags : [],
  });
}

/** 局部更新书籍元数据（收藏、分组、标签、读完标记等） */
export async function updateBook(id, patch) {
  const rec = await get('books', id);
  if (!rec) return null;
  Object.assign(rec, patch || {});
  await put('books', rec);
  return rec;
}

// ── 标注与笔记 ──────────────────────────────────────────

export const listAnnotations = (bookId) => allByIndex('annotations', 'bookId', bookId);
export const saveAnnotation = (rec) => put('annotations', rec);
export const deleteAnnotation = (id) => del('annotations', id);

/**
 * @param {string} id
 */
export async function loadBookFile(id) {
  const rec = await get('files', id);
  if (!rec) throw new Error('书籍文件已丢失，请重新导入');
  return rec.buffer;
}

/**
 * @param {string} id
 */
export async function deleteBook(id) {
  await Promise.all([del('books', id), del('files', id), del('progress', id), del('tts', id)]);
  const notes = await allByIndex('annotations', 'bookId', id);
  await Promise.all(notes.map((n) => del('annotations', n.id)));
  // 连同这本书的离线音频一起删掉，避免孤儿数据占空间
  const audio = await allByIndex('offlineChapters', 'bookId', id).catch(() => []);
  await Promise.all([
    ...audio.map((c) => del('offlineChapters', c.id).catch(() => {})),
    del('offlineBooks', id).catch(() => {}),
  ]);
}

/**
 * 更新最近打开时间，用于书架排序。
 * @param {string} id
 */
export async function touchBook(id) {
  const rec = await get('books', id);
  if (!rec) return;
  rec.lastOpenedAt = Date.now();
  await put('books', rec);
}

/** 设置项：整体读一次，写时按 key 落盘 */
export async function loadSettings() {
  const rows = await all('settings');
  /** @type {Record<string, any>} */
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

/**
 * @param {string} key
 * @param {any} value
 */
export const saveSetting = (key, value) => put('settings', { key, value });

// ── 朗读断点 ────────────────────────────────────────────

/**
 * @param {string} bookId
 * @returns {Promise<any|null>}
 */
export const loadTtsPos = async (bookId) => (await get('tts', bookId)) || null;

/**
 * @param {any} rec
 */
export const saveTtsPos = (rec) => put('tts', rec);

/**
 * @param {string} bookId
 */
export const clearTtsPos = (bookId) => del('tts', bookId);

// ── 音频缓存底层读写（策略在 features/tts/cache.js）───────

export const allCacheMeta = () => all('ttsMeta');

/**
 * @param {string} key
 */
export const getCacheBlob = (key) => get('ttsBlob', key);

/**
 * @param {string} key
 * @param {Blob} blob
 * @param {any} boundaries
 */
export const putCacheBlob = (key, blob, boundaries) => put('ttsBlob', { key, blob, boundaries });

/**
 * @param {any} meta
 */
export const putCacheMeta = (meta) => put('ttsMeta', meta);

/**
 * 同时删元数据和音频。先删元数据，这样即使中途失败，
 * 缓存索引也不会指向一个不存在的 blob。
 * @param {string} key
 */
export async function dropCacheEntry(key) {
  await del('ttsMeta', key);
  await del('ttsBlob', key);
}
