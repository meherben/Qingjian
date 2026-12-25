/**
 * 离线音频播放引擎（连续整章播放）。
 *
 * 发声交给原生 <audio>：整章连续播放，句边界只由时钟驱动高亮，不再逐句切片，
 * 因此句间没有切点、淡入淡出和吞尾音；变速用 Chromium 原生 preservesPitch，保音高。
 *
 * 内存策略：打开一次就整本读入内存（Blob + objectURL + 预载 <audio>），不做 LRU，
 * 切章/跳句都在内存里完成；换书或切走离线模式时整体释放。
 *
 * 音量与音质：每个 <audio> 经 MediaElementSource 接入 WebAudio 图：
 *   章节响度增益（懒分析并持久化） -> [人声增强：高通 + 轻压缩] -> 用户音量 -> 限幅 -> 输出。
 * 如果 WebAudio 不可用则退回 <audio> 直接输出。
 */

import { getOfflineBook, listOfflineChapters, updateOfflineChapterExtras } from './store.js';
import { analyzeSamples, refineSeekStarts } from './analysis.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export class OfflineAudioEngine {
  /** @param {{bookId:string}} opt */
  constructor({ bookId }) {
    this.bookId = bookId;
    /** @type {Map<number, any>} chapterIndex -> entry */
    this.entries = new Map();
    this.exportedRate = 0;
    this.exportedVolume = 1;

    /** @type {AudioContext|null} */
    this.ac = null;
    /** @type {any|null} */
    this.graph = null;
    this._graphFailed = false;

    this.volume = 1;
    this.rateFactor = 1;
    this.enhance = false;

    /** @type {any|null} 当前正在播/暂停的章节条目 */
    this.current = null;
    this.paused = true;
    /** 停播后保留的最后位置（章节时间戳坐标 ms） */
    this.lastMs = 0;

    /** @type {Promise<void>|null} */
    this._loadPromise = null;
    /** @type {Set<Function>} */
    this._progressCbs = new Set();

    /** @type {any[]} */
    this._analysisQueue = [];
    this._analysisRunning = false;
    /** @type {OfflineAudioContext|null} */
    this._analysisAc = null;

    /** @type {{el:HTMLAudioElement, ended:Function, error:Function}|null} */
    this._handlers = null;
    /** @type {Function|null} */
    this._onEnded = null;
    /** @type {Function|null} */
    this._onError = null;
    this._enhTimer = 0;
    this.disposed = false;
  }

  // ── 整本预载 ──────────────────────────────────────────

  /**
   * 确保整本离线音频已读入内存并预建好所有 <audio>。
   * 第一次调用决定预载优先级（当前章、下一章、上一章、其余）。
   * @param {number} [currentIndex]
   * @param {(done:number,total:number)=>void} [onProgress]
   */
  ensureReady(currentIndex = 0, onProgress) {
    if (this._loadPromise) {
      if (typeof onProgress === 'function') {
        if (this.entries.size) {
          try { onProgress(this.entries.size, this.entries.size); } catch { /* noop */ }
        } else {
          this._progressCbs.add(onProgress);
        }
      }
      return this._loadPromise;
    }
    if (typeof onProgress === 'function') this._progressCbs.add(onProgress);
    this._loadPromise = this._loadBook(currentIndex)
      .catch((err) => { this._loadPromise = null; throw err; })
      .finally(() => { this._progressCbs.clear(); });
    return this._loadPromise;
  }

  _emitProgress(done, total) {
    for (const cb of this._progressCbs) {
      try { cb(done, total); } catch { /* noop */ }
    }
  }

  async _loadBook(currentIndex) {
    const book = await getOfflineBook(this.bookId).catch(() => null);
    this.exportedRate = Number(book && book.tts && book.tts.rate) || 0;
    this.exportedVolume = book && book.tts && book.tts.volume != null ? Number(book.tts.volume) : 1;
    const recs = await listOfflineChapters(this.bookId).catch(() => []);
    const valid = (Array.isArray(recs) ? recs : [])
      .filter((r) => r && r.blob && r.timestamps)
      .sort((a, b) => (Number(a.chapterIndex) || 0) - (Number(b.chapterIndex) || 0));

    for (const rec of valid) {
      const idx = Number(rec.chapterIndex);
      const url = (typeof URL !== 'undefined' && URL.createObjectURL) ? URL.createObjectURL(rec.blob) : '';
      const sentences = Array.isArray(rec.timestamps.sentences) ? rec.timestamps.sentences : [];
      const entry = {
        chapterIndex: idx,
        title: rec.title || rec.timestamps.title || '',
        blob: rec.blob,
        url,
        timestamps: rec.timestamps,
        durationMs: Number(rec.timestamps.durationMs) || Number(rec.durationMs)
          || (sentences.length ? Number(sentences[sentences.length - 1].endMs) || 0 : 0),
        exportedRate: this.exportedRate,
        analysis: rec.analysis || null,
        seekStarts: Array.isArray(rec.seekStarts) ? rec.seekStarts : null,
        seekMap: null,
        el: null,
        sourceNode: null,
        gainNode: null,
        _attachFailed: false,
        _scale: undefined,
        _analyzing: false,
      };
      this.entries.set(idx, entry);
    }

    if (this.disposed) return;

    const order = [];
    const add = (i) => { if (this.entries.has(i) && !order.includes(i)) order.push(i); };
    if (Number.isInteger(currentIndex)) {
      add(currentIndex);
      add(currentIndex + 1);
      add(currentIndex - 1);
    }
    for (const idx of this.entries.keys()) add(idx);

    const total = order.length;
    let done = 0;
    for (const idx of order) {
      if (this.disposed) return;
      const e = this.entries.get(idx);
      this._createAudioEl(e);
      done++;
      this._emitProgress(done, total);
      if (done % 8 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  }

  _createAudioEl(entry) {
    if (!entry || entry.el) return entry && entry.el;
    if (typeof document === 'undefined' || !document.createElement) return null;
    try {
      const el = document.createElement('audio');
      el.preload = 'auto';
      el.src = entry.url;
      this._setPreservesPitch(el);
      try { el.load(); } catch { /* noop */ }
      entry.el = el;
      return el;
    } catch {
      return null;
    }
  }

  _setPreservesPitch(el) {
    try {
      el.preservesPitch = true;
      el.webkitPreservesPitch = true;
      el.mozPreservesPitch = true;
    } catch { /* noop */ }
  }

  // ── 查询 ────────────────────────────────────────────

  hasChapter(chapterIndex) {
    return this.entries.has(chapterIndex);
  }

  chapterCount() {
    return this.entries.size;
  }

  /** @param {number} chapterIndex */
  timestampsFor(chapterIndex) {
    const e = this.entries.get(chapterIndex);
    return e ? e.timestamps : null;
  }

  /** @param {number} chapterIndex */
  getEntry(chapterIndex) {
    return this.entries.get(chapterIndex) || null;
  }

  /** 某句实际起播点（已按波形吸附到静音谷）；没分析过就用 startMs */
  seekMsFor(chapterIndex, startMs) {
    const e = this.entries.get(chapterIndex);
    const raw = Number(startMs) || 0;
    if (!e) return raw;
    if (!e.seekMap) {
      const map = new Map();
      const sentences = (e.timestamps && e.timestamps.sentences) || [];
      for (let i = 0; i < sentences.length; i++) {
        const s = sentences[i];
        const key = Math.round(Number(s.startMs) || 0);
        const ref = Array.isArray(e.seekStarts) && Number.isFinite(e.seekStarts[i]) ? e.seekStarts[i] : key;
        map.set(key, ref);
      }
      e.seekMap = map;
    }
    const hit = e.seekMap.get(Math.round(raw));
    return hit == null ? raw : hit;
  }

  // ── 音频图 ──────────────────────────────────────────

  primeAudio() {
    if (this.disposed) return null;
    const g = this._ensureGraph();
    if (this.ac && this.ac.state === 'suspended') {
      try { const p = this.ac.resume(); if (p && p.catch) p.catch(() => {}); } catch { /* noop */ }
    }
    return g;
  }

  _ensureGraph() {
    if (this.graph) return this.graph;
    if (this._graphFailed) return null;
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) { this._graphFailed = true; return null; }
    try {
      const ac = new Ctor({ latencyHint: 'playback' });
      const input = ac.createGain();
      const master = ac.createGain();
      master.gain.value = this.volume;
      const limiter = ac.createDynamicsCompressor();
      limiter.threshold.value = -1.5;
      limiter.knee.value = 0;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.2;
      const hp = ac.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 75;
      hp.Q.value = 0.707;
      const comp = ac.createDynamicsCompressor();
      comp.threshold.value = -24;
      comp.knee.value = 12;
      comp.ratio.value = 2.5;
      comp.attack.value = 0.008;
      comp.release.value = 0.2;
      master.connect(limiter);
      limiter.connect(ac.destination);
      this.ac = ac;
      this.graph = { input, master, limiter, hp, comp };
      this._wireInput();
      return this.graph;
    } catch {
      this._graphFailed = true;
      this.ac = null;
      this.graph = null;
      return null;
    }
  }

  _wireInput() {
    const g = this.graph;
    if (!g) return;
    try { g.input.disconnect(); } catch { /* noop */ }
    try { g.hp.disconnect(); } catch { /* noop */ }
    try { g.comp.disconnect(); } catch { /* noop */ }
    if (this.enhance) {
      g.input.connect(g.hp);
      g.hp.connect(g.comp);
      g.comp.connect(g.master);
    } else {
      g.input.connect(g.master);
    }
  }

  _attach(entry) {
    if (!entry || !entry.el || entry.sourceNode) return;
    if (entry._attachFailed) return;
    const g = this._ensureGraph();
    if (!g) { entry._attachFailed = true; return; }
    try {
      const src = this.ac.createMediaElementSource(entry.el);
      const cg = this.ac.createGain();
      cg.gain.value = this._chapterGain(entry);
      src.connect(cg);
      cg.connect(g.input);
      entry.sourceNode = src;
      entry.gainNode = cg;
    } catch {
      entry._attachFailed = true;
      entry.sourceNode = null;
      entry.gainNode = null;
    }
    this._applyOutput(entry);
  }

  _chapterGain(entry) {
    const a = entry && entry.analysis;
    return a && Number.isFinite(a.gain) && a.gain > 0 ? a.gain : 1;
  }

  _applyOutput(entry) {
    if (!entry || !entry.el) return;
    const gain = this._chapterGain(entry);
    if (entry.gainNode && this.ac) {
      try { entry.gainNode.gain.setTargetAtTime(gain, this.ac.currentTime, 0.05); } catch {
        try { entry.gainNode.gain.value = gain; } catch { /* noop */ }
      }
      try { entry.el.volume = 1; } catch { /* noop */ }
    } else {
      try { entry.el.volume = clamp(gain * this.volume, 0, 1); } catch { /* noop */ }
    }
  }

  _applyMaster() {
    if (this.graph && this.ac) {
      try { this.graph.master.gain.setTargetAtTime(this.volume, this.ac.currentTime, 0.02); } catch { /* noop */ }
    }
  }

  // ── 播放控制 ────────────────────────────────────────

  _cleanupHandlers() {
    const h = this._handlers;
    if (!h) return;
    this._handlers = null;
    try { h.el.removeEventListener('ended', h.ended); } catch { /* noop */ }
    try { h.el.removeEventListener('error', h.error); } catch { /* noop */ }
  }

  _bindHandlers(e) {
    this._cleanupHandlers();
    const el = e.el;
    const ended = () => {
      if (this.current !== e || this.disposed) return;
      this._cleanupHandlers();
      this.paused = true;
      const dur = Number(e.timestamps && e.timestamps.durationMs) || e.durationMs || 0;
      if (dur > 0) this.lastMs = dur;
      const cb = this._onEnded;
      if (cb) { try { cb(); } catch (err) { console.warn('[reader] 离线音频章节结束回调失败', err); } }
    };
    const error = () => {
      if (this.current !== e || this.disposed) return;
      const me = el.error;
      const msg = me ? ('音频错误 ' + (me.code || '') + (me.message ? '：' + me.message : '')) : '音频播放失败';
      this.paused = true;
      this._reportError(new Error(msg));
    };
    el.addEventListener('ended', ended);
    el.addEventListener('error', error);
    this._handlers = { el, ended, error };
  }

  _reportError(err) {
    const cb = this._onError;
    if (cb) { try { cb(err); } catch { /* noop */ } }
  }

  _waitMetadata(e) {
    const el = e.el;
    if (!el) return Promise.reject(new Error('音频不可用'));
    if (el.readyState >= 1 && Number.isFinite(el.duration)) return Promise.resolve();
    if (el.error) return Promise.reject(new Error('音频加载失败'));
    return new Promise((resolve, reject) => {
      let timer = 0;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        el.removeEventListener('loadedmetadata', onMeta);
        el.removeEventListener('error', onErr);
      };
      const onMeta = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); reject(new Error('音频加载失败')); };
      el.addEventListener('loadedmetadata', onMeta);
      el.addEventListener('error', onErr);
      timer = setTimeout(() => { cleanup(); resolve(); }, 4000);
    });
  }

  _scale(e) {
    if (e._scale != null) return e._scale;
    const declaredMs = Number(e.timestamps && e.timestamps.durationMs) || e.durationMs || 0;
    const actual = e.el && e.el.duration;
    if (declaredMs > 0 && Number.isFinite(actual) && actual > 0) {
      e._scale = actual / (declaredMs / 1000);
      return e._scale;
    }
    return 1;
  }

  _readMs(e) {
    if (!e || !e.el) return this.lastMs || 0;
    const t = e.el.currentTime;
    if (!Number.isFinite(t)) return this.lastMs || 0;
    const sc = this._scale(e) || 1;
    return (t / sc) * 1000;
  }

  _applyRate(e) {
    const el = e && e.el;
    if (!el) return;
    this._setPreservesPitch(el);
    try { el.playbackRate = this.rateFactor; } catch { /* noop */ }
  }

  _stopActive() {
    this._cleanupHandlers();
    const e = this.current;
    if (e && e.el) {
      const ms = this._readMs(e);
      if (Number.isFinite(ms) && ms >= 0) this.lastMs = ms;
      try { e.el.pause(); } catch { /* noop */ }
    }
    this.current = null;
  }

  /**
   * 从某章某毫秒开始整章连续播放。
   * @param {{chapterIndex:number,startMs?:number,rateFactor?:number,onEnded?:Function,onError?:Function}} opt
   */
  async play({ chapterIndex, startMs = 0, rateFactor, onEnded, onError } = {}) {
    if (this.disposed) throw new Error('离线音频引擎已释放');
    await this.ensureReady(chapterIndex);
    if (this.disposed) return;
    const e = this.entries.get(chapterIndex);
    if (!e || !e.el) {
      const err = new Error('本章没有离线音频');
      err.code = 'NO_CHAPTER';
      throw err;
    }
    this._stopActive();
    this.current = e;
    this.paused = false;
    this._onEnded = typeof onEnded === 'function' ? onEnded : null;
    this._onError = typeof onError === 'function' ? onError : null;
    if (Number.isFinite(Number(rateFactor))) this.rateFactor = clamp(Number(rateFactor), 0.25, 4);

    const el = e.el;
    this._bindHandlers(e);
    this._ensureGraph();
    this._attach(e);
    this._applyRate(e);
    this._applyOutput(e);
    this._applyMaster();

    await this._waitMetadata(e);
    if (this.current !== e || this.disposed) return;

    const durMs = Number(e.timestamps && e.timestamps.durationMs) || e.durationMs || 0;
    const sc = this._scale(e);
    const elDur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (durMs / 1000) * sc;
    const targetMs = Math.max(0, Number(startMs) || 0);
    const sec = Math.max(0, Math.min(Math.max(0, elDur - 0.02), (targetMs / 1000) * sc));
    try { el.currentTime = sec; } catch { /* noop */ }
    this.lastMs = durMs > 0 ? Math.min(targetMs, durMs) : targetMs;

    if (this.ac && this.ac.state === 'suspended') {
      try { await this.ac.resume(); } catch { /* noop */ }
    }
    try {
      await el.play();
    } catch (err) {
      if (this.current !== e || this.disposed) return;
      this.paused = true;
      throw err;
    }
    if (this.current !== e || this.disposed) return;
    this._kickAnalyze(chapterIndex);
    this._kickAnalyze(chapterIndex + 1);
    if (e.analysis) this._applyOutput(e);
  }

  pause() {
    const e = this.current;
    if (!e || !e.el || this.paused) return;
    const ms = this._readMs(e);
    if (Number.isFinite(ms)) this.lastMs = ms;
    this.paused = true;
    try { e.el.pause(); } catch { /* noop */ }
  }

  async resume() {
    const e = this.current;
    if (!e || !e.el || this.disposed) return;
    this.paused = false;
    if (this.ac && this.ac.state === 'suspended') {
      try { await this.ac.resume(); } catch { /* noop */ }
    }
    if (this.current !== e || this.disposed) return;
    try {
      await e.el.play();
    } catch (err) {
      if (this.current === e && !this.disposed) {
        this.paused = true;
        this._reportError(err);
      }
    }
  }

  stop() {
    this._stopActive();
    this.paused = true;
  }

  /** 跳到章节内某毫秒（章节时间戳坐标），保持暂停/播放状态 */
  seekToMs(ms) {
    const e = this.current;
    if (!e || !e.el) return;
    const durMs = Number(e.timestamps && e.timestamps.durationMs) || e.durationMs || 0;
    const target = clamp(Number(ms) || 0, 0, durMs > 0 ? durMs : Number.MAX_SAFE_INTEGER);
    const sc = this._scale(e);
    const elDur = Number.isFinite(e.el.duration) && e.el.duration > 0 ? e.el.duration : (durMs / 1000) * sc;
    const sec = Math.max(0, Math.min(Math.max(0, elDur - 0.02), (target / 1000) * sc));
    try { e.el.currentTime = sec; } catch { /* noop */ }
    this.lastMs = target;
    if (!this.paused && e.el.paused) {
      try {
        const p = e.el.play();
        if (p && p.catch) p.catch((err) => this._reportError(err));
      } catch (err) { this._reportError(err); }
    }
  }

  /** 当前播放位置（章节时间戳坐标 ms）；停播后返回最后位置 */
  currentTimeMs() {
    const e = this.current;
    if (e && e.el) {
      const ms = this._readMs(e);
      if (Number.isFinite(ms)) this.lastMs = ms;
    }
    return this.lastMs || 0;
  }

  durationMs() {
    const e = this.current;
    if (!e) return 0;
    return Number(e.timestamps && e.timestamps.durationMs) || e.durationMs || 0;
  }

  isPaused() {
    return !!this.paused;
  }

  getRateFactor() {
    return this.rateFactor;
  }

  setRate(factor) {
    this.rateFactor = clamp(Number(factor) || 1, 0.25, 4);
    if (this.current) this._applyRate(this.current);
  }

  setVolume(v) {
    this.volume = clamp(Number(v) || 1, 0.01, 4);
    if (this.graph && this.ac) {
      try { this.graph.master.gain.setTargetAtTime(this.volume, this.ac.currentTime, 0.02); } catch { /* noop */ }
      if (this.current) this._applyOutput(this.current);
    } else if (this.current) {
      this._applyOutput(this.current);
    }
  }

  setEnhance(on) {
    on = !!on;
    if (this.enhance === on) return;
    this.enhance = on;
    if (!this.graph || !this.ac) return;
    // 还没开始播就立即改线，不用做淡出淡入
    if (!this.current) {
      this._wireInput();
      return;
    }
    const ac = this.ac;
    const g = this.graph;
    const t = ac.currentTime;
    try {
      g.master.gain.cancelScheduledValues(t);
      g.master.gain.setTargetAtTime(0.0001, t, 0.008);
    } catch { /* noop */ }
    if (this._enhTimer) clearTimeout(this._enhTimer);
    this._enhTimer = setTimeout(() => {
      this._enhTimer = 0;
      if (this.disposed || !this.graph || !this.ac) return;
      this._wireInput();
      const tt = this.ac.currentTime;
      try {
        g.master.gain.cancelScheduledValues(tt);
        g.master.gain.setTargetAtTime(this.volume, tt, 0.015);
      } catch { /* noop */ }
    }, 35);
  }

  // ── 响度分析与起播点精修 ────────────────────────────

  _kickAnalyze(index) {
    if (this.disposed) return;
    const e = this.entries.get(index);
    if (!e || !e.blob || e.analysis || e._analyzing) return;
    e._analyzing = true;
    this._analysisQueue.push(e);
    this._pumpAnalysis();
  }

  async _pumpAnalysis() {
    if (this._analysisRunning) return;
    this._analysisRunning = true;
    try {
      while (!this.disposed && this._analysisQueue.length) {
        const e = this._analysisQueue.shift();
        try { await this._analyzeEntry(e); } catch { /* 分析失败不影响播放 */ }
        e._analyzing = false;
      }
    } finally {
      this._analysisRunning = false;
    }
  }

  _analysisContext() {
    if (this._analysisAc) return this._analysisAc;
    const Ctor = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!Ctor) return null;
    try { this._analysisAc = new Ctor(1, 1, 24000); } catch { this._analysisAc = null; }
    return this._analysisAc;
  }

  async _analyzeEntry(e) {
    const ac = this._analysisContext();
    if (!ac) return;
    const buf = await ac.decodeAudioData(await e.blob.arrayBuffer());
    if (this.disposed) return;
    const data = buf.getChannelData(0);
    const sr = buf.sampleRate || 24000;
    const sentences = (e.timestamps && e.timestamps.sentences) || [];
    const declaredMs = Number(e.timestamps && e.timestamps.durationMs) || e.durationMs || 0;
    const actualMs = buf.duration * 1000;
    const sc = declaredMs > 0 && actualMs > 0 ? actualMs / declaredMs : 1;
    const analysis = analyzeSamples(data, sr);
    const seekStarts = refineSeekStarts(data, sr, sentences, sc);
    e.analysis = analysis;
    e.seekStarts = seekStarts;
    e.seekMap = null;
    if (this.current === e) {
      if (e.gainNode && this.ac) {
        try { e.gainNode.gain.setTargetAtTime(analysis.gain, this.ac.currentTime, 0.12); } catch { /* noop */ }
      } else if (e.el) {
        try { e.el.volume = clamp(analysis.gain * this.volume, 0, 1); } catch { /* noop */ }
      }
    }
    updateOfflineChapterExtras(this.bookId, e.chapterIndex, { analysis, seekStarts }).catch(() => {});
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this._enhTimer) { clearTimeout(this._enhTimer); this._enhTimer = 0; }
    this._cleanupHandlers();
    this._onEnded = null;
    this._onError = null;
    this._analysisQueue = [];
    this._progressCbs.clear();
    const e = this.current;
    if (e && e.el) { try { e.el.pause(); } catch { /* noop */ } }
    this.current = null;
    this.paused = true;
    for (const entry of this.entries.values()) {
      try { if (entry.el) { entry.el.pause(); entry.el.removeAttribute('src'); try { entry.el.load(); } catch { /* noop */ } } } catch { /* noop */ }
      try { if (entry.sourceNode) entry.sourceNode.disconnect(); } catch { /* noop */ }
      try { if (entry.gainNode) entry.gainNode.disconnect(); } catch { /* noop */ }
      if (entry.url) { try { URL.revokeObjectURL(entry.url); } catch { /* noop */ } entry.url = ''; }
      entry.el = null;
      entry.sourceNode = null;
      entry.gainNode = null;
    }
    this.entries.clear();
    this.graph = null;
    try { if (this.ac) this.ac.close(); } catch { /* noop */ }
    this.ac = null;
    try { if (this._analysisAc && this._analysisAc.close) this._analysisAc.close(); } catch { /* noop */ }
    this._analysisAc = null;
    this._loadPromise = null;
  }
}