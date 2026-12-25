/**
 * 离线音频库的持久化层（IndexedDB 读写）。
 *
 * offlineBooks    每本书一条概要：导入信息、音色/语速、章节索引（不含音频，列表展示用）
 * offlineChapters 每章一条：音频 Blob + 逐句时间戳（key = bookId:chapterIndex）
 */

import { get, put, del, allByIndex } from '../../../platform/db.js';

/** @param {string} bookId @param {number} chapterIndex */
export const offlineChapterKey = (bookId, chapterIndex) => bookId + ':' + chapterIndex;

/** @param {string} bookId */
export const getOfflineBook = (bookId) => get('offlineBooks', bookId);

/** @param {any} rec */
export const putOfflineBook = (rec) => put('offlineBooks', rec);

/**
 * @param {string} bookId
 * @param {number} chapterIndex
 */
export const getOfflineChapter = (bookId, chapterIndex) =>
  get('offlineChapters', offlineChapterKey(bookId, chapterIndex));

/** @param {any} rec */
export const putOfflineChapter = (rec) => put('offlineChapters', rec);

/** 一本书的全部章节记录（整本预载用） */
export const listOfflineChapters = (bookId) => allByIndex('offlineChapters', 'bookId', bookId);

/**
 * 持久化某章的响度分析与跳句起播点，避免每次打开都重新解码分析。
 * @param {string} bookId
 * @param {number} chapterIndex
 * @param {{analysis?:any, seekStarts?:number[]}} patch
 */
export async function updateOfflineChapterExtras(bookId, chapterIndex, patch) {
  const rec = await getOfflineChapter(bookId, chapterIndex);
  if (!rec) return null;
  if (patch && patch.analysis) rec.analysis = patch.analysis;
  if (patch && Array.isArray(patch.seekStarts)) rec.seekStarts = patch.seekStarts;
  await putOfflineChapter(rec);
  return rec;
}

/**
 * 删除一本书的全部离线音频（概要 + 所有章节）。
 * @param {string} bookId
 */
export async function deleteOfflineBook(bookId) {
  const book = await getOfflineBook(bookId).catch(() => null);
  const chapters = await allByIndex('offlineChapters', 'bookId', bookId).catch(() => []);
  const keys = new Set(chapters.map((c) => c.id));
  if (book && Array.isArray(book.chapters)) {
    for (const ch of book.chapters) keys.add(offlineChapterKey(bookId, ch.index));
  }
  await Promise.all([
    ...Array.from(keys).map((k) => del('offlineChapters', k).catch(() => {})),
    del('offlineBooks', bookId).catch(() => {}),
  ]);
  return book;
}

/** 字节数 → 人类可读 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}