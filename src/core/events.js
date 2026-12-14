/**
 * 极小的事件总线。功能之间不直接互相引用，只通过命名事件通信，
 * 这样删掉一个功能不会让另一个功能编译不过。
 */
export class EventBus {
  constructor() {
    /** @type {Map<string, Set<Function>>} */
    this.map = new Map();
  }

  /**
   * @param {string} type
   * @param {Function} fn
   * @returns {()=>void} 取消订阅
   */
  on(type, fn) {
    if (!this.map.has(type)) this.map.set(type, new Set());
    this.map.get(type).add(fn);
    return () => this.off(type, fn);
  }

  /**
   * @param {string} type
   * @param {Function} fn
   */
  off(type, fn) {
    const set = this.map.get(type);
    if (set) set.delete(fn);
  }

  /**
   * @param {string} type
   * @param {any} [payload]
   * @returns {any[]} 各处理器的返回值。落盘类事件靠它把 promise 交回调用方去 await，
   *   否则"发完事件就跳转"会把没写完的事务连页面一起丢掉。
   */
  emit(type, payload) {
    const set = this.map.get(type);
    if (!set) return [];
    const out = [];
    for (const fn of Array.from(set)) {
      try { out.push(fn(payload)); } catch (err) { console.error('[reader] 事件处理失败：' + type, err); }
    }
    return out;
  }
}
