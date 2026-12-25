/**
 * 微软 Edge 朗读提供方（Read Aloud 接口）。
 *
 * 握手需要 Sec-MS-GEC 令牌 + 特定 UA + 特定 Origin，任何一项变动都会 403。
 * 音频合成与播放链路复用 HttpTtsProvider，这里只负责 WebSocket 协议与词边界元数据。
 */

import { HttpTtsProvider } from './base.js';
import { secMsGecV2, TRUSTED_TOKEN } from '../secgec.js';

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

/** @param {string} s */
function escapeXml(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** @param {string} headers @param {string} name */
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

export class EdgeProvider extends HttpTtsProvider {
  constructor(opt = {}) {
    super({ ...opt, id: 'edge', voices: EDGE_VOICES });
    this.caps = { wordBoundary: true, offline: false, voices: EDGE_VOICES };
    this.ws = null;
    this.configSent = false;
    /** @type {Map<string, any>} */
    this.pending = new Map();
    this.connecting = null;
  }

  async init() {
    await this.connect();
  }

  async connect() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;

    this.connecting = new Promise((resolve, reject) => {
      const token = secMsGecV2();
      const url = BASE + '?TrustedClientToken=' + TRUSTED_TOKEN
        + '&ConnectionId=' + uuid()
        + '&Sec-MS-GEC=' + encodeURIComponent(token)
        + '&Sec-MS-GEC-Version=2-' + CHROMIUM_VERSION;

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

  /**
   * 主动断开并重建 WebSocket 连接。
   * 空音频、连接被服务端断开或超时后由导出/朗读重试逻辑调用。
   */
  async reconnect() {
    const ws = this.ws;
    this.ws = null;
    this.configSent = false;
    this.connecting = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try { ws.close(); } catch { /* noop */ }
    }
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      try { req.reject(new Error('朗读连接已重置')); } catch { /* noop */ }
    }
    this.pending.clear();
    await this.connect();
  }

  async _sendConfig() {
    if (this.configSent || !this.ws) return;
    const payload = 'X-Timestamp:' + stamp() + '\r\n'
      + 'Content-Type:application/json; charset=utf-8\r\n'
      + 'Path:speech.config\r\n\r\n'
      + '{"context":{"synthesis":{"audio":{"metadataoptions":'
      + '{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"},'
      + '"outputFormat":"' + OUTPUT_FORMAT + '"}}}}';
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

  /** @param {any} req @param {string} body */
  _collectMetadata(req, body) {
    try {
      const json = JSON.parse(body);
      for (const item of json.Metadata || []) {
        if (item.Type !== 'WordBoundary') continue;
        const d = item.Data || {};
        req.boundaries.push({
          t: (d.Offset || 0) / 10000,
          d: (d.Duration || 0) / 10000,
          text: (d.text && d.text.Text) || '',
        });
      }
    } catch { /* 元数据坏了不影响音频 */ }
  }

  /** @param {string} rid @param {any} req */
  _finish(rid, req) {
    this.pending.delete(rid);
    clearTimeout(req.timer);
    req.resolve({
      blob: new Blob(req.chunks, { type: 'audio/mpeg' }),
      boundaries: req.boundaries,
    });
  }

  async _request(text, opts) {
    await this.connect();
    await this._sendConfig();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('朗读连接已断开');

    const rid = uuid();
    const ratePct = Math.round((opts.rate || 0) * 100);
    const rateStr = (ratePct >= 0 ? '+' : '') + ratePct + '%';
    const volRaw = Number(opts.volume);
    const vol = Number.isFinite(volRaw) ? Math.min(2, Math.max(0, volRaw)) : 1;
    const volPct = Math.round((vol - 1) * 100);
    const volStr = (volPct >= 0 ? '+' : '') + volPct + '%';
    const pitchRaw = Number(opts.pitch);
    const pitchHz = Math.round((Number.isFinite(pitchRaw) ? Math.min(12, Math.max(-12, pitchRaw)) : 0) * 10);
    const pitchStr = (pitchHz >= 0 ? '+' : '') + pitchHz + 'Hz';
    const ssml = "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>"
      + "<voice name='" + opts.voice + "'><prosody pitch='" + pitchStr + "' rate='" + rateStr + "' volume='" + volStr + "'>"
      + escapeXml(text)
      + '</prosody></voice></speak>';

    const frame = 'X-RequestId:' + rid + '\r\n'
      + 'Content-Type:application/ssml+xml\r\n'
      + 'X-Timestamp:' + stamp() + 'Z\r\n'
      + 'Path:ssml\r\n\r\n' + ssml;

    let timer = 0;
    let rejectReq = null;
    const promise = new Promise((resolve, reject) => {
      rejectReq = reject;
      timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new Error('朗读合成超时'));
      }, 25000);
      this.pending.set(rid, { chunks: [], boundaries: [], resolve, reject, timer });
    });

    try {
      this.ws.send(frame);
    } catch (err) {
      clearTimeout(timer);
      this.pending.delete(rid);
      rejectReq(err);
    }
    return promise;
  }

  dispose() {
    if (this.ws) {
      try { this.ws.close(); } catch { /* noop */ }
    }
    this.ws = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      try { p.reject(new Error('已关闭')); } catch { /* noop */ }
    }
    this.pending.clear();
    super.dispose();
  }
}
