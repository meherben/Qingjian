/**
 * 整本音频导出持久化：任务进度、已完成章节、章节内逐句分片。
 * 全部复用平台 IndexedDB（reader），刷新页面或重新打开书籍后可继续未完成任务。
 */
import { get, put, del, allByIndex } from '../../../platform/db.js';

export const getTask = (bookId) => get('exportTasks', bookId);
export const saveTask = (task) => put('exportTasks', task);
export const deleteTask = (bookId) => del('exportTasks', bookId);

export const saveChunk = (record) => put('exportChunks', record);
export const deleteChunk = (id) => del('exportChunks', id);
export const listChunks = (bookId) => allByIndex('exportChunks', 'bookId', bookId);

export const saveChapter = (record) => put('exportChapters', record);
export const listChapters = (bookId) => allByIndex('exportChapters', 'bookId', bookId);

/** 清除某本书的全部导出中间数据 */
export async function deleteTaskData(bookId) {
  const [chunks, chapters] = await Promise.all([
    listChunks(bookId).catch(() => []),
    listChapters(bookId).catch(() => []),
  ]);
  await Promise.all([
    ...chunks.map((c) => deleteChunk(c.id).catch(() => {})),
    ...chapters.map((c) => del('exportChapters', c.id).catch(() => {})),
    deleteTask(bookId).catch(() => {}),
  ]);
}