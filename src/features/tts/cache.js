/**
 * TTS 音频缓存。
 *
 * 为什么值得持久化：同一句话在"重读上一句""换语速再读回来""退出后再打开这本书"
 * 三种场景下都会被重新合成。Edge 每次合成都要一次往返，慢的能到 400ms，
 * 而一句 mp3 只有十几 KB。用磁盘换这 400ms 很划算。
 *
 * 两条设计约束：
 *   1. 必须有硬上限。朗读一本长篇能产生上千个片段，无上限就是磁盘泄漏。
 *   2. 淘汰必须便宜。所以元数据（key/字节数/时间）单独放一个 store，
 *      算总量和找最旧的一条只读元数据，绝不把音频全量读进内存。
 *
 * 淘汰策略是 LRU，但时间戳只在命中后超过 60 秒才回写一次——
 * 每命中一次就写一次 IndexedDB，读一句话就多一次磁盘往返，不值。
 */

import {
  allCacheMeta, getCacheBlob, putCacheBlob, putCacheMeta, dropCacheEntry,
} from '../../platform/db.js';

const MB = 1024 * 1024;

/** 单条音频超过预算的这个比例就不缓存，避免一句话把整个额度吃掉 */
const SINGLE_LIMIT_RATIO = 0.25;
/** 淘汰时留出的余量：清到 85%，避免下一次写入立刻又触发淘汰 */
const PRUNE_TARGET_RATIO = 0.85;
/** 命中后多久才值得回写一次访问时间 */
const TOUCH_INTERVAL = 60 * 1000;

/**
 * FNV-1a 32 位，跑两遍不同初值拼成 64 位。
 * 用作缓存键足够了：真撞了还有 text 全量比对兜底。
 * @param {string} s
 * @returns {string}
 */
function hashText(s) {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a ^= c;
    a = Math.imul(a, 0x01000193) >>> 0;
    b ^= c + i;
    b = Math.imul(b, 0x85ebca6b) >>> 0;
  }
  return (a.toString(36) + b.toString(36));
}

/**
 * 缓存键。把提供方、音色、语速、文本长度都编进去，换任一维度都不会误命中。
 * @param {string} provider
 * @param {string} voice
 * @param {number} rate
 * @param {string} text
 */
export function cacheKey(provider, voice, rate, text, extras = '') {
  return provider + '|' + voice + '|' + Math.round((rate || 0) * 100) + '|' + text.length + '|' + hashText(text) + (extras ? '|' + extras : '');
}

/** 音量/音高非默认时编入缓存键，避免不同音质参数误命中 */
export function ttsExtras(opts) {
  const v = Number(opts && opts.volume);
  const p = Number(opts && opts.pitch);
  const hasV = Number.isFinite(v) && Math.abs(v - 1) > 0.001;
  const hasP = Number.isFinite(p) && Math.abs(p) > 0.001;
  if (!hasV && !hasP) return '';
  return 'v' + (Number.isFinite(v) ? v.toFixed(2) : '1') + 'p' + (Number.isFinite(p) ? p.toFixed(1) : '0');
}

export class TtsCache {
  /**
   * @param {{budgetBytes?:number, maxMemory?:number}} [opt]
   */
  constructor({ budgetBytes = 64 * MB, maxMemory = 8 } = {}) {
    this.budget = Math.max(4 * MB, budgetBytes);
    this.maxMemory = maxMemory;

    /** 本次会话的内存层：key → {blob, boundaries}。只为省掉同一句话的重复读盘 */
    this.memory = new Map();
    /** @type {Map<string, {bytes:number, at:number}>|null} */
    this.index = null;
    this.total = 0;
    /** @type {Promise<any>|null} */
    this.loading = null;
  }

  /** @param {number} bytes */
  setBudget(bytes) {
    const next = Math.max(4 * MB, bytes || 0);
    if (next === this.budget) return;
    this.budget = next;
    if (this.total > this.budget) this.prune().catch(() => { /* noop */ });
  }

  /** 首次访问时才把索引读进来，构造本身不碰 IO */
  async ensureIndex() {
    if (this.index) return this.index;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const map = new Map();
      let total = 0;
      try {
        const rows = await allCacheMeta();
        for (const r of rows) {
          map.set(r.key, r);
          total += r.bytes || 0;
        }
      } catch {
        // 数据库还没升级到这个版本，当作空缓存
      }
      this.index = map;
      this.total = total;
      return map;
    })();
    return this.loading;
  }

  /**
   * @param {string} key
   * @param {string} text 用于校验哈希没有撞车
   * @returns {Promise<{blob:Blob, boundaries:any[]}|null>}
   */
  async get(key, text) {
    const mem = this.memory.get(key);
    if (mem) {
      // 内存层也要过一遍撞车检查，否则哈希一旦撞了，
      // 走内存这条路就会把别人的音频念出来
      if (typeof text === 'string' && mem.text && mem.text !== text) return null;
      // 命中就挪到队尾，维持 LRU 顺序
      this.memory.delete(key);
      this.memory.set(key, mem);
      // 内存命中也得刷新时间戳，否则"刚听过的句子"在淘汰时
      // 仍按老时间排队，会被误当成最久未用的删掉
      this.touch(key);
      return { blob: mem.blob, boundaries: mem.boundaries };
    }

    // 先查元数据：没登记就直接当未命中，省掉一次 blob 读盘
    const index = await this.ensureIndex();
    const meta = index.get(key);
    if (!meta) return null;
    // 两个不同句子撞了同一个哈希，宁可重新合成也不能念错
    if (typeof text === 'string' && meta.text && meta.text !== text) return null;

    let rec = null;
    try {
      rec = await getCacheBlob(key);
    } catch {
      return null;
    }
    if (!rec || !rec.blob) {
      // 元数据在、音频没了：把孤儿记录清掉，别让它一直占着额度
      index.delete(key);
      this.total -= meta.bytes || 0;
      dropCacheEntry(key).catch(() => { /* noop */ });
      return null;
    }

    const out = { blob: rec.blob, boundaries: rec.boundaries || [] };
    this.remember(key, { ...out, text: meta.text });
    this.touch(key);
    return out;
  }

  /**
   * @param {string} key
   * @param {{text:string, voice:string, rate:number, blob:Blob, boundaries:any[]}} entry
   */
  async put(key, entry) {
    const blob = entry.blob;
    if (!blob || !blob.size) return;
    if (blob.size > this.budget * SINGLE_LIMIT_RATIO) return;

    const index = await this.ensureIndex();
    const now = Date.now();
    const meta = {
      key,
      text: entry.text,
      voice: entry.voice,
      rate: entry.rate,
      bytes: blob.size,
      at: now,
    };
    try {
      await putCacheBlob(key, blob, entry.boundaries || []);
      await putCacheMeta(meta);
    } catch {
      return;
    }

    const prev = index.get(key);
    if (prev) this.total -= prev.bytes || 0;
    index.set(key, meta);
    this.total += blob.size;
    this.remember(key, { blob, boundaries: entry.boundaries || [], text: entry.text });

    if (this.total > this.budget) await this.prune();
  }

  /** 命中后刷新访问时间。内存里立刻生效，落盘最多 60 秒一次 */
  touch(key) {
    if (!this.index) return;
    const meta = this.index.get(key);
    if (!meta) return;
    const now = Date.now();
    meta.at = now;
    if (now - (meta.savedAt || 0) < TOUCH_INTERVAL) return;
    meta.savedAt = now;
    putCacheMeta({ ...meta }).catch(() => { /* noop */ });
  }

  /** 内存层按插入顺序淘汰，最多留 maxMemory 条 */
  remember(key, value) {
    this.memory.delete(key);
    this.memory.set(key, value);
    while (this.memory.size > this.maxMemory) {
      const first = this.memory.keys().next().value;
      this.memory.delete(first);
    }
  }

  /** 超出预算就按最久未用淘汰到 85% */
  async prune() {
    const index = await this.ensureIndex();
    if (this.total <= this.budget) return;
    const target = Math.floor(this.budget * PRUNE_TARGET_RATIO);

    const entries = Array.from(index.entries()).sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    for (const [key, meta] of entries) {
      if (this.total <= target) break;
      index.delete(key);
      this.memory.delete(key);
      this.total -= meta.bytes || 0;
      try {
        await dropCacheEntry(key);
      } catch { /* 删不掉就算了，下次还会被挑出来 */ }
    }
  }

  /** @returns {Promise<{count:number, bytes:number, budget:number}>} */
  async stats() {
    await this.ensureIndex();
    return { count: this.index ? this.index.size : 0, bytes: this.total, budget: this.budget };
  }

  async clear() {
    await this.ensureIndex();
    const keys = Array.from(this.index ? this.index.keys() : []);
    this.memory.clear();
    if (this.index) this.index.clear();
    this.total = 0;
    for (const key of keys) {
      try {
        await dropCacheEntry(key);
      } catch { /* noop */ }
    }
  }
}
