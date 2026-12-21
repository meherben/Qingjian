/**
 * 阿里云智能语音交互（NLS）语音合成提供方。
 *
 * 合成接口：GET {endpoint}/stream/v1/tts?appkey=...&token=...&text=...&format=mp3
 * Token 获取：https://nls-meta.cn-shanghai.aliyuncs.com/ CreateToken（RPC 签名 HMAC-SHA1）
 *
 * 支持两种配置方式：
 *   1. 直接填写控制台/接口取得的 Token（简单，但会过期）；
 *   2. 填写 AccessKeyId + AccessKeySecret，由扩展在本地签名换取 Token 并缓存到过期前。
 */

import { HttpTtsProvider } from './base.js';
import { uuid } from './util.js';

const TOKEN_URL = 'https://nls-meta.cn-shanghai.aliyuncs.com/';
const encoder = new TextEncoder();

export const ALIYUN_VOICES = [
  { id: 'xiaoyun', label: '小云 · 女' },
  { id: 'xiaogang', label: '小刚 · 男' },
  { id: 'xiaomei', label: '小美 · 女' },
  { id: 'xiaomeng', label: '小梦 · 女' },
  { id: 'xiaomo', label: '小墨 · 男' },
];

export const ALIYUN_ENDPOINTS = [
  { id: 'https://nls-gateway-cn-shanghai.aliyuncs.com', label: '华东2（上海）' },
  { id: 'https://nls-gateway-cn-beijing.aliyuncs.com', label: '华北2（北京）' },
];

/** @param {any} s */
export function aliyunConfig(s) {
  return {
    appKey: String((s && s.ttsAliAppKey) || '').trim(),
    token: String((s && s.ttsAliToken) || '').trim(),
    accessKeyId: String((s && s.ttsAliAccessKeyId) || '').trim(),
    accessKeySecret: String((s && s.ttsAliAccessKeySecret) || '').trim(),
    endpoint: String((s && s.ttsAliEndpoint) || ALIYUN_ENDPOINTS[0].id).replace(/\/+$/, ''),
  };
}

/** Alibaba Cloud POP percentEncode */
export function percentEncode(str) {
  return encodeURIComponent(String(str))
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
}

/**
 * 生成 CreateToken 的带签名请求 URL。
 * @param {string} accessKeyId
 * @param {string} accessKeySecret
 */
export async function buildAliyunTokenUrl(accessKeyId, accessKeySecret) {
  const params = {
    AccessKeyId: accessKeyId,
    Action: 'CreateToken',
    Format: 'JSON',
    RegionId: 'cn-shanghai',
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: uuid(),
    SignatureVersion: '1.0',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: '2019-02-28',
  };
  const canonicalized = Object.keys(params).sort()
    .map((k) => percentEncode(k) + '=' + percentEncode(params[k]))
    .join('&');
  const stringToSign = 'GET&%2F&' + percentEncode(canonicalized);
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(accessKeySecret + '&'), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(stringToSign));
  let bin = '';
  const bytes = new Uint8Array(sig);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const signature = btoa(bin);
  return TOKEN_URL + '?Signature=' + percentEncode(signature) + '&' + canonicalized;
}

/**
 * 调 CreateToken 接口换取 Token。
 * @returns {Promise<{id:string, expireAt:number}>}
 */
export async function createAliyunToken(accessKeyId, accessKeySecret) {
  const url = await buildAliyunTokenUrl(accessKeyId, accessKeySecret);
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error('阿里云 Token 请求失败：' + ((err && err.message) || err));
  }
  let data = null;
  try { data = await res.json(); } catch { /* 下面统一报错 */ }
  if (!res.ok || !data || !data.Token || !data.Token.Id) {
    const msg = data && (data.Message || data.Code) ? (data.Message || data.Code) : ('HTTP ' + res.status);
    const err = new Error('阿里云 Token 获取失败：' + msg);
    err.fatal = res.status === 401 || res.status === 403 || /invalid|forbidden|unauthorized|accesskey/i.test(String(msg));
    throw err;
  }
  return { id: String(data.Token.Id), expireAt: Number(data.Token.ExpireTime) || 0 };
}

export class AliyunProvider extends HttpTtsProvider {
  constructor(opt = {}) {
    super({ ...opt, id: 'aliyun', voices: ALIYUN_VOICES });
    this.caps = { wordBoundary: false, offline: false, voices: ALIYUN_VOICES };
    this.aliToken = null;
  }

  async validate() {
    const c = aliyunConfig(this.getSettings());
    if (!c.appKey) throw new Error('请先在设置中填写阿里云 AppKey');
    if (!c.token && !(c.accessKeyId && c.accessKeySecret)) {
      throw new Error('请填写阿里云 Token，或填写 AccessKey ID/Secret 自动换取 Token');
    }
  }

  async _getToken() {
    const c = aliyunConfig(this.getSettings());
    if (!c.appKey) throw new Error('请先在设置中填写阿里云 AppKey');
    if (c.accessKeyId && c.accessKeySecret) {
      const sig = c.accessKeyId + '|' + c.accessKeySecret;
      const now = Math.floor(Date.now() / 1000);
      if (this.aliToken && this.aliToken.sig === sig && now < this.aliToken.expireAt - 120) {
        return this.aliToken.id;
      }
      const t = await createAliyunToken(c.accessKeyId, c.accessKeySecret);
      this.aliToken = { id: t.id, expireAt: t.expireAt, sig };
      return t.id;
    }
    if (c.token) return c.token;
    throw new Error('请填写阿里云 Token，或填写 AccessKey ID/Secret 自动换取 Token');
  }

  async _request(text, opts) {
    const c = aliyunConfig(this.getSettings());
    if (!c.appKey) throw new Error('请先在设置中填写阿里云 AppKey');

    const speechRate = Math.round(Math.max(-500, Math.min(500, (Number(opts.rate) || 0) * 500)));
    const volRaw = Number(opts.volume);
    const volume = Number.isFinite(volRaw) ? Math.min(2, Math.max(0, volRaw)) : 1;
    const pitchRaw = Number(opts.pitch);
    const pitch = Number.isFinite(pitchRaw) ? Math.min(12, Math.max(-12, pitchRaw)) : 0;
    const baseParams = {
      appkey: c.appKey,
      text,
      format: 'mp3',
      sample_rate: '16000',
      volume: String(Math.round(volume * 50)),
      speech_rate: String(speechRate),
      pitch_rate: String(Math.round(pitch * 40)),
      voice: opts.voice,
    };

    const buildUrl = (token) => {
      const all = { ...baseParams, token };
      const q = Object.keys(all).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(all[k])).join('&');
      return c.endpoint + '/stream/v1/tts?' + q;
    };

    const usingAk = !!(c.accessKeyId && c.accessKeySecret);
    let token = await this._getToken();
    let res;
    try {
      res = await fetch(buildUrl(token));
    } catch (err) {
      throw new Error('阿里云朗读请求失败：' + ((err && err.message) || err));
    }

    // 自动获取的 Token 可能刚好失效：清缓存再换一次
    if (!res.ok && usingAk) {
      this.aliToken = null;
      try {
        token = await this._getToken();
        res = await fetch(buildUrl(token));
      } catch (err) {
        throw new Error('阿里云朗读请求失败：' + ((err && err.message) || err));
      }
    }

    const fail = (msg, status) => {
      const err = new Error('阿里云朗读失败（HTTP ' + status + '）：' + msg);
      err.fatal = status === 401 || status === 403
        || /token|appkey|forbidden|unauthorized|invalid|expired|鉴权/i.test(String(msg));
      return err;
    };
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      let data = null;
      try { data = await res.json(); } catch { /* noop */ }
      const msg = data ? (data.message || data.Message || data.status || data.Code) : ('HTTP ' + res.status);
      throw fail(msg, res.status);
    }
    if (!res.ok) throw fail('HTTP ' + res.status, res.status);

    const blob = await res.blob();
    if (!blob.size) throw new Error('阿里云朗读返回空音频');
    return { blob: new Blob([blob], { type: 'audio/mpeg' }), boundaries: [] };
  }

  dispose() {
    this.aliToken = null;
    super.dispose();
  }
}
