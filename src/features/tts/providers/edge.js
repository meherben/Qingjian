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

  stop() {
    if (this.currentAudio) {
      this.currentAudio.pause();
      this.currentAudio = null;
    }
  }

  dispose() {
    this.stop();
    this.memo.clear();
    if (this.ws) { try { this.ws.close(); } catch { /* noop */ } }
    this.ws = null;
  }
}
