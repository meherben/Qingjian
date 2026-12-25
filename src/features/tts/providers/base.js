/**
 * 通用朗读提供方基类。
 *
 * 所有提供方只负责 `_request(text, opts)`：把一句话变成 mp3/音频 Blob；
 * 缓存、预取、解码、Web Audio 播放与首尾淡入淡出都在这里，
 * 这样换云服务不需要重写播放链路。
 */
import { cacheKey, ttsExtras } from '../cache.js';
import { isSpeakableText, estimateSilenceMs, silentMp3 } from '../silence.js';

const FADE_IN = 0.012;
const FADE_OUT = 0.035;

export class HttpTtsProvider {
  constructor({ id = 'http', cache = null, getSettings = null, voices = [] } = {}) {
    this.id = id;
    this.caps = { wordBoundary: false, offline: false, voices };
    this.voices = voices;
    this.getSettings = typeof getSettings === 'function' ? getSettings : () => ({});
    this.store = cache;
    /** @type {Map<string, Promise<any>>} */
    this.memo = new Map();
    this.currentAudio = null;
    this.buffers = new Map();
    this.activeSilence = null;
    /** @type {AudioContext|null} */
    this.ac = null;
    this.undecodable = new Set();
  }

  /** 子类可覆盖，校验凭据；默认不做任何事 */
  async init() { await this.validate(); }

  async validate() {}

  /**
   * 真正发起一次远端合成。子类必须实现，返回 { blob, boundaries }。
   * @param {string} text
   * @param {{voice:string, rate:number}} opts
   * @returns {Promise<{blob:Blob, boundaries:any[]}>}
   */
  async _request() { throw new Error('未实现朗读请求'); }

  /**
   * 合成一句。命中内存或 IndexedDB 缓存直接返回，不再往返服务端。
   * @param {string} text
   * @param {{voice:string, rate:number}} opts
   */
  synthesize(text, opts) {
    const key = cacheKey(this.id, opts.voice, opts.rate, text, ttsExtras(opts));
    const hit = this.memo.get(key);
    if (hit) return hit;

    const task = (async () => {
      // 纯标点、符号、装饰线等没有可朗读字形：各服务都会返回空音频，
      // 这里直接生成一段静音占位，既不报错也不丢句（导出与实时朗读共用）。
      if (!isSpeakableText(text)) {
        return {
          blob: silentMp3(estimateSilenceMs(text), this.id === 'edge' ? 24000 : 16000),
          boundaries: [],
        };
      }

      if (this.store) {
        const cached = await this.store.get(key, text).catch(() => null);
        if (cached && cached.blob && cached.blob.size > 0) return cached;
      }

      const result = await this._request(text, opts);
      if (!result || !result.blob || !result.blob.size) throw new Error('朗读服务返回空音频');

      if (this.store) {
        this.store
          .put(key, {
            text,
            voice: opts.voice,
            rate: opts.rate,
            blob: result.blob,
            boundaries: result.boundaries || [],
          })
          .catch(() => { /* 缓存写失败不影响这次朗读 */ });
      }
      return { blob: result.blob, boundaries: result.boundaries || [] };
    })();

    this.memo.set(key, task);
    task.catch(() => this.memo.delete(key));
    if (this.memo.size > 8) {
      const first = this.memo.keys().next().value;
      if (first !== key) this.memo.delete(first);
    }
    return task;
  }

  /**
   * 设置面板的“测试”按钮：用当前凭据和音色真实合成一句短文本。
   * 不走缓存、不播放，只验证服务是否可用并返回音频大小。
   * @param {{voice?:string, rate?:number, text?:string, volume?:number, pitch?:number}} [opts]
   */
  async test(opts = {}) {
    await this.validate();
    const voice = opts.voice || (this.voices[0] && this.voices[0].id);
    if (!voice) throw new Error('没有可用音色');
    const text = opts.text || '你好，这是青简朗读测试。';
    const result = await this._request(text, { voice, rate: Number(opts.rate) || 0, volume: opts.volume == null ? 1 : Number(opts.volume), pitch: opts.pitch == null ? 0 : Number(opts.pitch) });
    if (!result || !result.blob || !result.blob.size) throw new Error('朗读测试返回空音频');
    return result;
  }

  /** 预取下一句，让句与句之间没有等待。 */
  warm(text, opts) {
    this.synthesize(text, opts).catch(() => { /* 预取失败留给正式请求重试 */ });
  }

  /** @param {string} text @param {{voice:string,rate:number,onWord?:Function}} opts */
  async speak(text, opts) {
    const { blob, boundaries } = await this.synthesize(text, opts);
    if (!blob || blob.size === 0) throw new Error('朗读服务返回空音频');

    // 优先 Web Audio：只有这条路上才做得了首尾淡入淡出。
    // 解码失败（极少数畸形 mp3）就退回 <audio>，功能不受影响。
    const buffer = await this._decode(blob, cacheKey(this.id, opts.voice, opts.rate || 0, text, ttsExtras(opts)));
    if (buffer) return this._playBuffer(buffer, text, opts, boundaries);
    return this._playElement(blob, text, opts, boundaries);
  }

  /** 退路：直接用 <audio> 播。 */
  _playElement(blob, text, opts, boundaries) {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audio.preload = 'auto';
    this.currentAudio = audio;

    let spoken = -1;
    let searchFrom = 0;
    let raf = 0;
    let stopped = false;
    let playAttempt = 0;

    const tick = () => {
      if (stopped) return;
      const ms = audio.currentTime * 1000;

      let next = spoken;
      while (next + 1 < boundaries.length && boundaries[next + 1].t <= ms) next++;
      if (next !== spoken) {
        spoken = next;
        const b = boundaries[spoken];
        if (b && b.text && opts.onWord) {
          let at = text.indexOf(b.text, searchFrom);
          if (at < 0) at = text.indexOf(b.text);
          if (at >= 0) {
            searchFrom = at + b.text.length;
            opts.onWord(at, b.text);
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };

    let settle = () => {};
    const done = new Promise((resolve, reject) => {
      let finished = false;
      settle = (err) => {
        if (finished) return;
        finished = true;
        stopped = true;
        cancelAnimationFrame(raf);
        URL.revokeObjectURL(url);
        if (err) reject(err);
        else resolve();
      };
      audio.onended = () => settle();
      audio.onerror = () => settle(new Error('音频播放失败'));
    });

    return {
      done,
      pause: () => {
        playAttempt++;
        audio.pause();
        cancelAnimationFrame(raf);
      },
      resume: () => {
        if (stopped) return;
        const attempt = ++playAttempt;
        audio.play().then(() => {
          if (stopped || attempt !== playAttempt) return;
          cancelAnimationFrame(raf);
          raf = requestAnimationFrame(tick);
        }).catch((err) => {
          if (!stopped && attempt === playAttempt) settle(err);
        });
      },
      cancel: () => {
        audio.pause();
        audio.src = '';
        settle();
      },
    };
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
   * mp3 -> AudioBuffer，按 cacheKey 记忆最近 8 句。
   * @param {Blob} blob
   * @param {string} key
   * @returns {Promise<AudioBuffer|null>}
   */
  async _decode(blob, key) {
    const hit = this.buffers.get(key);
    if (hit) {
      this.buffers.delete(key);
      this.buffers.set(key, hit);
      return hit;
    }
    if (this.undecodable.has(key)) return null;

    const ac = this._audioContext();
    if (!ac) return null;
    try {
      const buffer = await ac.decodeAudioData(await blob.arrayBuffer());
      this.buffers.set(key, buffer);
      for (const k of this.buffers.keys()) {
        if (this.buffers.size <= 8) break;
        this.buffers.delete(k);
      }
      return buffer;
    } catch {
      this.undecodable.add(key);
      if (this.undecodable.size > 64) this.undecodable.clear();
      return null;
    }
  }

  /**
   * 用 Web Audio 播一句。
   * @param {AudioBuffer} buffer
   * @param {string} text
   * @param {{voice:string, rate:number, onWord?:(charIndex:number, word:string)=>void}} opts
   * @param {Array<{t:number, text:string}>} boundaries
   */
  _playBuffer(buffer, text, opts, boundaries) {
    const ac = this._audioContext();
    let src = null;
    const gain = ac.createGain();
    gain.gain.value = 0;
    gain.connect(ac.destination);

    const total = buffer.duration;
    let stopped = false;
    let playing = false;
    let offset = 0;
    let startedAt = 0;
    let raf = 0;
    let spoken = -1;
    let searchFrom = 0;

    const elapsed = () => (playing ? Math.min(total, offset + (ac.currentTime - startedAt)) : offset);

    const tick = () => {
      if (stopped || !playing) return;
      const ms = elapsed() * 1000;

      let next = spoken;
      while (next + 1 < boundaries.length && boundaries[next + 1].t <= ms) next++;
      if (next !== spoken) {
        spoken = next;
        const b = boundaries[spoken];
        if (b && b.text && opts.onWord) {
          let at = text.indexOf(b.text, searchFrom);
          if (at < 0) at = text.indexOf(b.text);
          if (at >= 0) {
            searchFrom = at + b.text.length;
            opts.onWord(at, b.text);
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };

    const silence = () => {
      const node = src;
      src = null;
      playing = false;
      cancelAnimationFrame(raf);
      if (!node) return;
      node.onended = null;
      const t = ac.currentTime;
      try {
        gain.gain.cancelScheduledValues(t);
        gain.gain.setValueAtTime(gain.gain.value, t);
        gain.gain.linearRampToValueAtTime(0, t + 0.01);
      } catch { /* 上下文已关闭 */ }
      try { node.stop(t + 0.02); } catch { /* 已经停了 */ }
    };
    this.activeSilence = silence;

    let settle = () => {};
    const done = new Promise((resolve, reject) => {
      let finished = false;
      settle = (err) => {
        if (finished) return;
        finished = true;
        stopped = true;
        cancelAnimationFrame(raf);
        if (this.activeSilence === silence) this.activeSilence = null;
        try { gain.disconnect(); } catch { /* noop */ }
        if (err) reject(err);
        else resolve();
      };
    });

    const startAt = (from) => {
      if (stopped) return;
      offset = Math.max(0, Math.min(from, total - 0.05));
      const begin = ac.currentTime;
      const end = begin + Math.max(0.06, total - offset);

      const node = ac.createBufferSource();
      node.buffer = buffer;
      node.connect(gain);
      node.onended = () => { if (!stopped && node === src) settle(); };

      const g = gain.gain;
      g.cancelScheduledValues(begin);
      g.setValueAtTime(0, begin);
      g.linearRampToValueAtTime(1, begin + FADE_IN);
      g.setValueAtTime(1, Math.max(begin + FADE_IN, end - FADE_OUT));
      g.linearRampToValueAtTime(0, end);

      node.start(begin, offset);
      node.stop(end + 0.02);
      src = node;
      startedAt = begin;
      playing = true;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(tick);
    };

    return {
      done,
      pause: () => {
        if (!playing) return;
        offset = elapsed();
        silence();
      },
      resume: () => {
        if (stopped || playing) return;
        const go = () => { if (!stopped) startAt(offset); };
        if (ac.state === 'suspended') ac.resume().then(go).catch(() => settle());
        else go();
      },
      cancel: () => {
        silence();
        settle();
      },
    };
  }

  stop() {
    if (this.currentAudio) {
      this.currentAudio.pause();
      this.currentAudio = null;
    }
    if (this.activeSilence) {
      try { this.activeSilence(); } catch { /* noop */ }
      this.activeSilence = null;
    }
  }

  dispose() {
    this.stop();
    this.memo.clear();
    this.buffers.clear();
    this.undecodable.clear();
    if (this.ac) {
      try { this.ac.close(); } catch { /* noop */ }
      this.ac = null;
    }
  }
}
