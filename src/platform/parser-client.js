/**
 * 解析 Worker 的客户端。主线程唯一与 Worker 通信的出口。
 *
 * 设计要点：
 *   - 请求/响应用自增 id 配对，不依赖消息顺序
 *   - 二进制走 transferable，避免结构化克隆的整份拷贝
 *   - Worker 崩溃时把所有挂起请求 reject 掉，不留永远 pending 的 Promise
 */

let worker = null;
let nextId = 1;
/** @type {Map<number, {resolve:(v:any)=>void, reject:(e:Error)=>void}>} */
const pending = new Map();

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('../workers/parser.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (ev) => {
    const { id, ok, result, error } = ev.data || {};
    const slot = pending.get(id);
    if (!slot) return;
    pending.delete(id);
    if (ok) slot.resolve(result);
    else slot.reject(new Error(error || '解析失败'));
  };
  worker.onerror = (ev) => {
    const err = new Error('解析线程异常：' + (ev.message || 'unknown'));
    for (const slot of pending.values()) slot.reject(err);
    pending.clear();
    worker = null;
  };
  return worker;
}

/**
 * @param {string} type
 * @param {any} payload
 * @param {Transferable[]} [transfer]
 * @returns {Promise<any>}
 */
function call(type, payload, transfer = []) {
  const w = ensureWorker();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ id, type, ...payload }, transfer);
  });
}

/**
 * 打开一本书。buffer 会被转移给 Worker（主线程不再持有副本）。
 * @param {ArrayBuffer} buffer
 * @param {string} [name] 文件名。Markdown 书籍没有内嵌标题时用它兜底书名
 */
export function open(buffer, name = '') {
  return call('open', { buffer, name }, [buffer]);
}

/**
 * @param {number} index
 * @returns {Promise<{html:string, basePath:string}>}
 */
export function chapter(index) {
  return call('chapter', { index });
}

/**
 * 取书内资源（图片、字体、样式）。
 * @param {string} path
 * @returns {Promise<ArrayBuffer>}
 */
export function resource(path) {
  return call('resource', { path });
}

/**
 * 全书搜索。
 * @param {string} query
 * @param {number} [limit]
 */
export function search(query, limit = 300, opts = {}) {
  return call('search', { query, limit, opts });
}

/** 释放 Worker 和整本书的内存 */
export function close() {
  if (!worker) return;
  worker.terminate();
  worker = null;
  for (const slot of pending.values()) slot.reject(new Error('已关闭'));
  pending.clear();
}
