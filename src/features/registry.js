/**
 * 功能注册器。
 *
 * 这是"可扩展"落地的地方：一个功能就是一个对象，
 * 声明 id、依赖、激活函数，激活函数返回一个负责回滚自己的句柄。
 * 宿主完全不需要知道某个功能动过哪些监听器、哪些高亮通道、哪些 DOM 节点。
 */

/**
 * 回收句柄。功能把自己的清理动作塞进来，宿主只负责调用 dispose。
 */
export class Disposable {
  constructor() {
    /** @type {Array<()=>void>} */
    this.fns = [];
    this.disposed = false;
  }

  /** @param {()=>void} fn */
  add(fn) {
    if (this.disposed) { fn(); return fn; }
    this.fns.push(fn);
    return fn;
  }

  /** 常用组合：注册事件监听并自动解绑 */
  listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    return this.add(() => target.removeEventListener(type, handler, options));
  }

  /** 注册定时器并自动清除 */
  interval(fn, ms) {
    const id = setInterval(fn, ms);
    return this.add(() => clearInterval(id));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (let i = this.fns.length - 1; i >= 0; i--) {
      try { this.fns[i](); } catch (err) { console.warn('[reader] 清理失败', err); }
    }
    this.fns = [];
  }
}

export class Registry {
  /** @param {any} ctx */
  constructor(ctx) {
    this.ctx = ctx;
    /** @type {Map<string, any>} */
    this.defs = new Map();
    /** @type {Map<string, Disposable>} */
    this.active = new Map();
  }

  /** @param {{id:string, deps?:string[], lazy?:boolean, activate:(ctx:any)=>any}} feature */
  register(feature) {
    if (!feature || !feature.id) throw new Error('feature 必须有 id');
    if (this.defs.has(feature.id)) throw new Error('重复注册 feature：' + feature.id);
    this.defs.set(feature.id, feature);
    return this;
  }

  /**
   * 按依赖拓扑排序后依次激活。
   * 依赖缺失时只跳过该功能并告警，不让整个阅读器起不来。
   */
  async activateAll() {
    const order = this._topoOrder();
    for (const id of order) {
      const def = this.defs.get(id);
      if (!def || def.lazy) continue;
      await this._activateOne(def);
    }
  }

  /**
   * 按需激活（供 lazy 功能在触发条件满足时调用）。
   * @param {string} id
   */
  async activate(id) {
    const def = this.defs.get(id);
    if (!def) return null;
    if (this.active.has(id)) return this.active.get(id);
    // 依赖先激活
    for (const dep of def.deps || []) {
      if (!this.active.has(dep)) await this.activate(dep);
    }
    return this._activateOne(def);
  }

  /** @param {any} def */
  async _activateOne(def) {
    if (this.active.has(def.id)) return this.active.get(def.id);
    try {
      const result = await def.activate(this.ctx);
      const disposable = result instanceof Disposable ? result : new Disposable();
      this.active.set(def.id, disposable);
      return disposable;
    } catch (err) {
      console.error('[reader] 功能激活失败：' + def.id, err);
      return null;
    }
  }

  /** @returns {string[]} */
  _topoOrder() {
    const out = [];
    const state = new Map();

    const visit = (id, trail) => {
      if (state.get(id) === 2) return;
      if (state.get(id) === 1) {
        console.warn('[reader] 检测到循环依赖：' + trail.concat(id).join(' → '));
        return;
      }
      const def = this.defs.get(id);
      if (!def) {
        console.warn('[reader] 依赖的功能未注册：' + id);
        return;
      }
      state.set(id, 1);
      for (const dep of def.deps || []) visit(dep, trail.concat(id));
      state.set(id, 2);
      out.push(id);
    };

    for (const id of this.defs.keys()) visit(id, []);
    return out;
  }

  async disposeAll() {
    const entries = Array.from(this.active.entries()).reverse();
    for (const [, d] of entries) d.dispose();
    this.active.clear();
  }
}
