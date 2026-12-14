/**
 * Edge 朗读提供方（微软 Read Aloud 接口）。
 *
 * 这是三个提供方里音质最好的一个，但也是最脆弱的：
 * 握手需要 Sec-MS-GEC 令牌 + 特定 UA + 特定 Origin，任何一项变动都会 403。
 * 所以它被设计成"可以随时失败"：失败时提示用户并跳过该句，不影响阅读。
 *
 * 播放策略：按句合成，整句 mp3 拿到后一次性播放，同时用词边界元数据驱动高亮。
 * 不做流式播放，因为 MSE 不支持 mp3，而 Web Audio 逐块解码会引入额外的抖动。
 */

import { secMsGecV2, TRUSTED_TOKEN } from '../secgec.js';
import { cacheKey } from '../cache.js';

const BASE = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const CHROMIUM_VERSION = '143.0.3650.75';
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';

/**
 * 每句首尾的淡入淡出时长（秒）。
 *
 * 破音的来源不是合成质量，而是拼接方式：一句 mp3 播完时波形还在非零振幅上，
 * 下一句立刻从零开始，中间那一下硬切就是"啪"的一声；
 * 停止、跳句时把正在发声的 <audio> 直接 pause / 清 src 也一样。
 * 12ms 淡入、35ms 淡出短到听不出音量变化，但足以把跳变抚平。
 */
const FADE_IN = 0.012;
const FADE_OUT = 0.035;

export const EDGE_VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 女 · 中文' },
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊 · 女 · 中文' },
  { id: 'zh-CN-YunxiNeural', label: '云希 · 男 · 中文' },
  { id: 'zh-CN-YunjianNeural', label: '云健 · 男 · 中文' },
  { id: 'zh-CN-YunyangNeural', label: '云扬 · 男 · 中文' },
  { id: 'zh-TW-HsiaoChenNeural', label: '曉臻 · 女 · 台湾' },
  { id: 'en-US-AriaNeural', label: 'Aria · 女 · English' },
  { id: 'en-US-GuyNeural', label: 'Guy · 男 · English' },
];

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)).replace(/-/g, '');

/** 服务端要求这个时间格式，用 Date.toString() 恰好一致 */
const stamp = () => new Date().toString();

/**
 * @param {string} s
 */
function escapeXml(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * @param {string} headers
 * @param {string} name
 */
function getHeader(headers, name) {
  const lower = name.toLowerCase();
  for (const line of headers.split('\r\n')) {
    const c = line.indexOf(':');
    if (c > 0 && line.slice(0, c).trim().toLowerCase() === lower) return line.slice(c + 1).trim();
  }
  return '';
}

/** @param {string} text */
function splitFrame(text) {
  const i = text.indexOf('\r\n\r\n');
  if (i < 0) return { headers: text, body: '' };
  return { headers: text.slice(0, i), body: text.slice(i + 4) };
}

export class EdgeProvider {
  /**
   * @param {{cache?: import('../cache.js').TtsCache|null}} [opt]
   */
  constructor({ cache = null } = {}) {
    this.id = 'edge';
    this.caps = { wordBoundary: true, offline: false, voices: EDGE_VOICES };
    this.ws = null;
    this.configSent = false;
    /** @type {Map<string, any>} */
    this.pending = new Map();
    /**
     * 合成结果的内存层。只用来合并"同一句被并发请求"和消掉读盘延迟，
     * 真正的持久化在 this.store（IndexedDB）。
     * @type {Map<string, Promise<any>>}
     */
    this.memo = new Map();
    /** @type {import('../cache.js').TtsCache|null} */
    this.store = cache;
    this.connecting = null;
    this.currentAudio = null;
    /** 全流程共用一个 AudioContext：每句新建会反复重采样，反而更不稳 */
    /** @type {AudioContext|null} */
    this.ac = null;
    /** 解码后的音频，按 cacheKey 存；只留最近几句，防止长读堆内存 */
    /** @type {Map<string, AudioBuffer>} */
    this.buffers = new Map();
    /** 正在通过 Web Audio 发声的那一句如何静音（由句柄注册） */
    /** @type {(() => void)|null} */
    this.activeSilence = null;
    /** 解码失败的句子改用 <audio>，这里记一笔避免每次都重试解码 */
    /** @type {Set<string>} */
    this.undecodable = new Set();
  }

  async init() {
    await this.connect();
  }

  async connect() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;

    this.connecting = new Promise((resolve, reject) => {
      const token = secMsGecV2();
      const url = `${BASE}?TrustedClientToken=${TRUSTED_TOKEN}`
        + `&ConnectionId=${uuid()}`
        + `&Sec-MS-GEC=${encodeURIComponent(token)}`
        + `&Sec-MS-GEC-Version=2-${CHROMIUM_VERSION}`;

      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';

      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* noop */ }
        reject(new Error('朗读服务连接超时'));
      }, 10000);

      ws.onopen = () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('朗读服务连接失败（403 通常意味着令牌算法已过期）'));
      };

      ws.onmessage = (ev) => this._onMessage(ev);

      ws.onclose = () => {
        this.ws = null;
        this.configSent = false;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('朗读连接已断开'));
        }
        this.pending.clear();
      };
    }).finally(() => { this.connecting = null; });

    await this.connecting;
    await this._sendConfig();
  }

  async _sendConfig() {
    if (this.configSent || !this.ws) return;
    const payload = `X-Timestamp:${stamp()}\r\n`
      + 'Content-Type:application/json; charset=utf-8\r\n'
      + 'Path:speech.config\r\n\r\n'
      + '{"context":{"synthesis":{"audio":{"metadataoptions":'
      + '{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"},'
      + `"outputFormat":"${OUTPUT_FORMAT}"}}}}`;
    this.ws.send(payload);
    this.configSent = true;
  }

  /** @param {MessageEvent} ev */
  _onMessage(ev) {
    if (typeof ev.data === 'string') {
      const { headers, body } = splitFrame(ev.data);
      const path = getHeader(headers, 'Path');
      const rid = getHeader(headers, 'X-RequestId');

      if (path === 'audio.metadata') {
        const req = this.pending.get(rid);
        if (req) this._collectMetadata(req, body);
        return;
      }
      if (path === 'turn.end') {
        const req = this.pending.get(rid);
        if (req) this._finish(rid, req);
        return;
      }
      return;
    }

    const buf = new Uint8Array(ev.data);
    if (buf.length < 2) return;
    const hlen = (buf[0] << 8) | buf[1];
    const headers = new TextDecoder('utf-8').decode(buf.subarray(2, 2 + hlen));
    const path = getHeader(headers, 'Path');
    const rid = getHeader(headers, 'X-RequestId');

    if (path === 'turn.end') {
      const req = this.pending.get(rid);
      if (req) this._finish(rid, req);
      return;
    }
    if (path !== 'audio') return;

    const req = this.pending.get(rid);
    if (req) req.chunks.push(buf.slice(2 + hlen));
  }

  /**
   * @param {any} req
   * @param {string} body
   */
  _collectMetadata(req, body) {
    try {
      const json = JSON.parse(body);
      for (const item of json.Metadata || []) {
        if (item.Type !== 'WordBoundary') continue;
        const d = item.Data || {};
        req.boundaries.push({
          // 单位是 100 纳秒，除以 10000 得到毫秒
          t: (d.Offset || 0) / 10000,
          d: (d.Duration || 0) / 10000,
          text: (d.text && d.text.Text) || '',
        });
      }
    } catch { /* 元数据坏了不影响音频 */ }
  }

  /**
   * @param {string} rid
   * @param {any} req
   */
  _finish(rid, req) {
    this.pending.delete(rid);
    clearTimeout(req.timer);
    req.resolve({
      blob: new Blob(req.chunks, { type: 'audio/mpeg' }),
      boundaries: req.boundaries,
    });
  }

  /**
   * 合成一句。命中缓存直接返回，不再往返服务端。
   * @param {string} text
   * @param {{voice:string, rate:number}} opts
   */
  synthesize(text, opts) {
    const key = cacheKey(opts.voice, opts.rate, text);
    const hit = this.memo.get(key);
    if (hit) return hit;

    const task = (async () => {
      if (this.store) {
        const cached = await this.store.get(key, text).catch(() => null);
        if (cached && cached.blob && cached.blob.size > 0) return cached;
      }

      const result = await this._request(text, opts);

      if (this.store) {
        this.store
          .put(key, { text, voice: opts.voice, rate: opts.rate, blob: result.blob, boundaries: result.boundaries })
          .catch(() => { /* 缓存写失败不影响这次朗读 */ });
      }
      return result;
    })();

    this.memo.set(key, task);
    task.catch(() => this.memo.delete(key));
    // 内存层只留最近几句，防止长时间朗读把 Blob 全攒在堆上
    if (this.memo.size > 8) {
      const first = this.memo.keys().next().value;
      if (first !== key) this.memo.delete(first);
    }
    return task;
  }

  /**
   * 真正走一次服务端合成。
   * @param {string} text
   * @param {{voice:string, rate:number}} opts
   */
  async _request(text, opts) {
    await this.connect();
    await this._sendConfig();

    const rid = uuid();
    const ratePct = Math.round((opts.rate || 0) * 100);
    const rateStr = (ratePct >= 0 ? '+' : '') + ratePct + '%';
    const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>`
      + `<voice name='${opts.voice}'><prosody pitch='+0Hz' rate='${rateStr}' volume='+0%'>`
      + escapeXml(text)
      + '</prosody></voice></speak>';

    const frame = `X-RequestId:${rid}\r\n`
      + 'Content-Type:application/ssml+xml\r\n'
      + `X-Timestamp:${stamp()}Z\r\n`
      + 'Path:ssml\r\n\r\n' + ssml;

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new Error('朗读合成超时'));
      }, 25000);
      this.pending.set(rid, { chunks: [], boundaries: [], resolve, reject, timer });
    });

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('朗读连接已断开');
    this.ws.send(frame);
    return promise;
  }

  /**
   * 预取下一句，让句与句之间没有等待。
   * @param {string} text
   * @param {{voice:string, rate:number}} opts
   */
  warm(text, opts) {
    this.synthesize(text, opts).catch(() => { /* 预取失败留给正式请求重试 */ });
  }

  /**
   * @param {string} text
   * @param {{voice:string, rate:number, onWord?:(charIndex:number, word:string)=>void}} opts
   * @returns 播放句柄，音频准备好后由调用方显式开始播放。
   */
  async speak(text, opts) {
    const { blob, boundaries } = await this.synthesize(text, opts);
    if (blob.size === 0) throw new Error('朗读服务返回空音频');

    // 优先 Web Audio：只有这条路上才做得了首尾淡入淡出。
    // 解码失败（极少数畸形 mp3）就退回 <audio>，功能不受影响。
    const buffer = await this._decode(blob, cacheKey(opts.voice, opts.rate || 0, text));
    if (buffer) return this._playBuffer(buffer, text, opts, boundaries);
    return this._playElement(blob, text, opts, boundaries);
  }

  /**
   * 退路：直接用 <audio> 播。
   * 功能完全一样，代价是句与句、停止时会有轻微接缝声。
   * @param {Blob} blob
   * @param {string} text
   * @param {any} opts
   * @param {Array<{t:number,text:string}>} boundaries
   */
  _playElement(blob, text, opts, boundaries) {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audio.preload = 'auto';
    this.currentAudio = audio;

    let spoken = -1;
    /** 词在原文里的搜索起点。必须单调前进，否则重复词会一直亮第一个 */
    let searchFrom = 0;
    let raf = 0;
    let stopped = false;
    let playAttempt = 0;

    const tick = () => {
      if (stopped) return;
      const ms = audio.currentTime * 1000;

      // 推进到"已经开始播"的最后一个词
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

    // 取消时必须主动 resolve，否则播放循环会永远等在这一句上，
    // "下一句"和"停止"都会变成无响应。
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
          // 快速按下暂停时，浏览器会中断尚未完成的 play()，这不是播放失败。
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

  /** 全流程共用一个 AudioContext，创建失败就返回 null（调用方退回 <audio>） */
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
   * mp3 → AudioBuffer，按 cacheKey 记忆最近 8 句。
   * @param {Blob} blob
   * @param {string} key
   * @returns {Promise<AudioBuffer|null>} null 表示这句只能用 <audio> 播
   */
  async _decode(blob, key) {
    const hit = this.buffers.get(key);
    if (hit) {
      // 挪到队尾，维持"最近用过的 8 句"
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
      // 真的解不开就记住，别每读一次都白试一遍
      this.undecodable.add(key);
      if (this.undecodable.size > 64) this.undecodable.clear();
      return null;
    }
  }

  /**
   * 用 Web Audio 播一句。
   *
   * 和 <audio> 的差别只有两点，但正是这两点决定了有没有破音：
   *   1. 每句开头 12ms 淡入、结尾 35ms 淡出，波形不会在非零振幅上被硬切；
   *   2. 停止和跳句也走同一套淡出，而不是直接 pause + 清 src。
   * 另外暂停/继续用"记住偏移 + 新建 source"实现，节拍比来回 play() 稳。
   *
   * @param {AudioBuffer} buffer
   * @param {string} text
   * @param {{voice:string, rate:number, onWord?:(charIndex:number, word:string)=>void}} opts
   * @param {Array<{t:number, text:string}>} boundaries
   */
  _playBuffer(buffer, text, opts, boundaries) {
    const ac = this._audioContext();
    /** @type {AudioBufferSourceNode|null} */
    let src = null;
    const gain = ac.createGain();
    gain.gain.value = 0;
    gain.connect(ac.destination);

    const total = buffer.duration;
    let stopped = false;
    let playing = false;
    /** 已经播过的秒数，暂停后从这里接上 */
    let offset = 0;
    let startedAt = 0;
    let raf = 0;
    let spoken = -1;
    /** 词在原文里的搜索起点。必须单调前进，否则重复词会一直亮第一个 */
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

    /** 把正在发声的 source 用 10ms 淡出收掉。不 settle，留着让调用方决定后续 */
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

    // 取消时必须主动 resolve，否则播放循环会永远等在这一句上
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

    /** 从音频内部 from 秒处开始播 */
    /** @param {number} from */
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
        // 首次播放时上下文可能还是 suspended，等它真的跑起来再排期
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
    if (this.ws) { try { this.ws.close(); } catch { /* noop */ } }
    this.ws = null;
  }
}
