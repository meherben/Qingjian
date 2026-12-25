/**
 * 离线音频播放引擎。
 *
 * 把导入的章节音频整章解码成 AudioBuffer（内存充裕，直接整章解码换精确 seek 与零延迟），
 * 再按每句的 startMs/endMs 从同一个 AudioBuffer 上切片播放。
 * 切片播放的句柄接口（done / pause / resume / cancel）与在线朗读提供方一致，
 * 上层朗读循环、高亮、断点续读、定时、Media Session 原样复用。
 */

import { getOfflineChapter, getOfflineBook } from './store.js';

/** 解码后的章节缓存上限：整章 AudioBuffer 体积不小，留最近几章就够来回翻章用 */
const MAX_CACHED_CHAPTERS = 6;

export class OfflineAudioEngine {
  /** @param {{bookId:string}} opt */
  constructor({ bookId }) {
    this.bookId = bookId;
    /** @type {AudioContext|null} */
    this.ac = null;
    /** 已解码章节缓存：chapterIndex → entry */
    this.cache = new Map();
    /** 正在解码的章节 */
    this.pending = new Map();
    /** 当前正在播放的句柄 */
    this.current = null;
  }

  /** @returns {AudioContext|null} */
  _audioContext() {
    if (this.ac) return this.ac;
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) return null;
    try {
      this.ac = new Ctor({ latencyHint: 'playback' });
    } catch {
      return null;
    }
    return this.ac;
  }

  /**
   * 加载并解码一章离线音频；没有导入该章返回 null。
   * @param {number} chapterIndex
   * @returns {Promise<{chapterIndex:number, buffer:AudioBuffer, timestamps:any, durationMs:number, scale:number, exportedRate:number, exportedVolume:number}|null>}
   */
  async loadChapter(chapterIndex) {
    if (this.cache.has(chapterIndex)) {
      const hit = this.cache.get(chapterIndex);
      this.cache.delete(chapterIndex);
      this.cache.set(chapterIndex, hit);
      return hit;
    }
    const inflight = this.pending.get(chapterIndex);
    if (inflight) return inflight;

    const task = (async () => {
      const rec = await getOfflineChapter(this.bookId, chapterIndex).catch(() => null);
      if (!rec || !rec.blob || !rec.timestamps) return null;
      const ac = this._audioContext();
      if (!ac) throw new Error('当前浏览器不支持音频解码');
      const buffer = await ac.decodeAudioData(await rec.blob.arrayBuffer());

      const declared = Number(rec.timestamps.durationMs) || Number(rec.durationMs) || 0;
      const actualMs = buffer.duration * 1000;
      let scale = 1;
      if (declared > 0 && actualMs > 0 && Math.abs(actualMs - declared) / declared > 0.01) {
        scale = actualMs / declared;
      }

      let exportedRate = 0;
      let exportedVolume = 1;
      try {
        const book = await getOfflineBook(this.bookId);
        if (book && book.tts) {
          exportedRate = Number(book.tts.rate) || 0;
          exportedVolume = book.tts.volume == null ? 1 : Number(book.tts.volume);
        }
      } catch { /* 没有概要就按默认语速 */ }

      const entry = {
        chapterIndex,
        buffer,
        timestamps: rec.timestamps,
        durationMs: actualMs,
        scale,
        exportedRate,
        exportedVolume,
      };
      this.cache.set(chapterIndex, entry);
      while (this.cache.size > MAX_CACHED_CHAPTERS) {
        const oldest = this.cache.keys().next().value;
        if (oldest === chapterIndex) break;
        this.cache.delete(oldest);
      }
      return entry;
    })();

    this.pending.set(chapterIndex, task);
    try {
      return await task;
    } finally {
      this.pending.delete(chapterIndex);
    }
  }

  /**
   * 从已解码的章节音频里切出某一句播放。
   * @param {any} entry loadChapter 的返回值
   * @param {{startMs:number,endMs:number}} item 离线队列条目
   * @param {{factor?:number, volume?:number}} [opt] factor = playbackRate（相对导出音频的倍速）
   */
  speak(entry, item, { factor = 1, volume = 1 } = {}) {
    const ac = this._audioContext();
    if (!ac) throw new Error('当前浏览器不支持音频播放');
    const buffer = entry.buffer;
    const scale = entry.scale || 1;

    const startSec = Math.max(0, Math.min(Math.max(0, buffer.duration - 0.005), (Number(item.startMs) * scale) / 1000));
    let endSec = Number.isFinite(item.endMs) ? (Number(item.endMs) * scale) / 1000 : buffer.duration;
    if (!(endSec > startSec)) endSec = startSec + 0.05;
    endSec = Math.max(startSec + 0.02, Math.min(buffer.duration, endSec));

    const rate = Math.max(0.25, Math.min(4, Number(factor) || 1));
    const level = Math.max(0, Math.min(2, volume == null ? 1 : Number(volume)));

    const gain = ac.createGain();
    gain.gain.value = level;
    gain.connect(ac.destination);

    let src = null;
    let offset = startSec;
    let startedAt = 0;
    let playing = false;
    let stopped = false;
    let settle = () => {};
    /** @type {any} */
    let handle = null;

    const done = new Promise((resolve, reject) => {
      let finished = false;
      settle = (err) => {
        if (finished) return;
        finished = true;
        stopped = true;
        playing = false;
        const node = src;
        src = null;
        if (node) {
          node.onended = null;
          try { node.stop(); } catch { /* noop */ }
          try { node.disconnect(); } catch { /* noop */ }
        }
        try { gain.disconnect(); } catch { /* noop */ }
        if (this.current === handle) this.current = null;
        if (err) reject(err);
        else resolve();
      };
    });

    const position = () => {
      if (!playing) return offset;
      const progressed = (ac.currentTime - startedAt) * rate;
      return Math.min(endSec, offset + Math.max(0, progressed));
    };

    const startAt = (from) => {
      if (stopped) return;
      offset = Math.max(startSec, Math.min(from, endSec - 0.01));
      const dur = endSec - offset;
      if (dur <= 0.005) {
        offset = endSec;
        settle();
        return;
      }
      const when = ac.currentTime + 0.005;
      const wall = dur / rate;
      const node = ac.createBufferSource();
      node.buffer = buffer;
      node.playbackRate.value = rate;
      node.connect(gain);
      node.onended = () => {
        if (stopped || node !== src) return;
        src = null;
        playing = false;
        offset = endSec;
        settle();
      };

      // 极短首尾淡入淡出，避免切句处出现咔哒声
      const g = gain.gain;
      const fadeIn = Math.min(0.008, wall * 0.3);
      const fadeOut = Math.min(0.012, wall * 0.3);
      try {
        g.cancelScheduledValues(when);
        g.setValueAtTime(0, when);
        g.linearRampToValueAtTime(level, when + fadeIn);
        g.setValueAtTime(level, Math.max(when + fadeIn, when + wall - fadeOut));
        g.linearRampToValueAtTime(0, when + wall);
      } catch { /* 上下文已关闭 */ }

      node.start(when, offset, dur);
      src = node;
      startedAt = when;
      playing = true;
    };

    handle = {
      done,
      pause: () => {
        if (!playing) return;
        offset = position();
        playing = false;
        const node = src;
        src = null;
        if (node) {
          node.onended = null;
          try { node.stop(); } catch { /* noop */ }
          try { node.disconnect(); } catch { /* noop */ }
        }
      },
      resume: () => {
        if (stopped || playing) return;
        const go = () => { if (!stopped) startAt(offset); };
        if (ac.state === 'suspended') {
          ac.resume().then(go).catch((err) => settle(err));
        } else {
          go();
        }
      },
      cancel: () => { settle(); },
    };
    this.current = handle;
    return handle;
  }

  /** 丢弃某章的已解码缓存 */
  dropChapter(chapterIndex) {
    this.cache.delete(chapterIndex);
  }

  dispose() {
    if (this.current) {
      try { this.current.cancel(); } catch { /* noop */ }
      this.current = null;
    }
    this.cache.clear();
    this.pending.clear();
    if (this.ac) {
      try { this.ac.close(); } catch { /* noop */ }
      this.ac = null;
    }
  }
}