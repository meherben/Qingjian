/**
 * 腾讯云语音合成提供方（基础语音合成 TextToVoice）。
 *
 * 接口：POST https://tts.tencentcloudapi.com
 * 鉴权：TC3-HMAC-SHA256（使用 SecretId / SecretKey 在本地用 Web Crypto 签名）
 * 返回：JSON，Response.Audio 为 base64 编码的 mp3 音频。
 */

import { HttpTtsProvider } from './base.js';
import { uuid, base64ToBlob, bytesToHex } from './util.js';

const HOST = 'tts.tencentcloudapi.com';
const SERVICE = 'tts';
const ACTION = 'TextToVoice';
const VERSION = '2019-08-23';
const CONTENT_TYPE = 'application/json; charset=utf-8';
const encoder = new TextEncoder();

export const TENCENT_VOICES = [
  { id: '1001', label: '智瑜' },
  { id: '1002', label: '智聆' },
  { id: '1003', label: '智美' },
  { id: '1004', label: '智云' },
  { id: '1010', label: '智华' },
  { id: '10510000', label: '智逍遥' },
];

/** @param {string} s */
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(s));
  return bytesToHex(buf);
}

/**
 * @param {string|Uint8Array} key
 * @param {string} msg
 * @returns {Promise<Uint8Array>}
 */
async function hmacSha256(key, msg) {
  const rawKey = typeof key === 'string' ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    'raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(msg));
  return new Uint8Array(sig);
}

/** @param {any} s */
export function tencentConfig(s) {
  return {
    secretId: String((s && s.ttsTencentSecretId) || '').trim(),
    secretKey: String((s && s.ttsTencentSecretKey) || '').trim(),
    region: String((s && s.ttsTencentRegion) || 'ap-guangzhou').trim() || 'ap-guangzhou',
  };
}

/**
 * 把阅读器的 rate（相对 1.0 的增减量，如 0.2 = 1.2 倍）映射到腾讯云 Speed。
 * 腾讯云：0=1.0x，1≈1.2x，2≈1.5x，6=2.5x；负数 -1≈0.8x，-2=0.6x。
 * @param {number} rate
 */
export function tencentSpeed(rate) {
  const r = Number(rate) || 0;
  const mult = 1 + r;
  const sp = mult >= 1 ? (mult - 1) * 4 : (mult - 1) * 5;
  return Math.round(Math.max(-2, Math.min(6, sp)) * 100) / 100;
}

/**
 * 生成 TC3-HMAC-SHA256 的 Authorization 头。
 * @param {{secretId:string, secretKey:string, payload:string, timestamp:number}} opt
 */
export async function tencentAuthorization({ secretId, secretKey, payload, timestamp }) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const payloadHash = await sha256Hex(payload);
  const canonicalHeaders = 'content-type:' + CONTENT_TYPE + '\n' + 'host:' + HOST + '\n';
  const signedHeaders = 'content-type;host';
  const canonicalRequest = 'POST\n/\n\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + payloadHash;
  const credentialScope = date + '/' + SERVICE + '/tc3_request';
  const stringToSign = 'TC3-HMAC-SHA256\n' + timestamp + '\n' + credentialScope + '\n' + (await sha256Hex(canonicalRequest));

  const secretDate = await hmacSha256('TC3' + secretKey, date);
  const secretService = await hmacSha256(secretDate, SERVICE);
  const secretSigning = await hmacSha256(secretService, 'tc3_request');
  const signature = bytesToHex(await hmacSha256(secretSigning, stringToSign));

  return {
    authorization: 'TC3-HMAC-SHA256 Credential=' + secretId + '/' + credentialScope
      + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
    date,
  };
}

export class TencentProvider extends HttpTtsProvider {
  constructor(opt = {}) {
    super({ ...opt, id: 'tencent', voices: TENCENT_VOICES });
    this.caps = { wordBoundary: false, offline: false, voices: TENCENT_VOICES };
  }

  async validate() {
    const c = tencentConfig(this.getSettings());
    if (!c.secretId || !c.secretKey) throw new Error('请先在设置中填写腾讯云 SecretId 和 SecretKey');
  }

  async _request(text, opts) {
    const c = tencentConfig(this.getSettings());
    if (!c.secretId || !c.secretKey) throw new Error('请先在设置中填写腾讯云 SecretId 和 SecretKey');

    const voiceType = parseInt(String(opts.voice), 10);
    if (!Number.isFinite(voiceType)) throw new Error('腾讯云音色 ID 必须是数字：' + opts.voice);

    const volRaw = Number(opts.volume);
    const volume = Number.isFinite(volRaw) ? Math.min(2, Math.max(0, volRaw)) : 1;
    const timestamp = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({
      Text: text,
      SessionId: uuid(),
      Volume: Math.max(-10, Math.min(10, Math.round((volume - 1) * 10))),
      Speed: tencentSpeed(opts.rate),
      VoiceType: voiceType,
      Codec: 'mp3',
      SampleRate: 16000,
      ProjectId: 0,
      ModelType: 1,
    });

    const { authorization } = await tencentAuthorization({
      secretId: c.secretId,
      secretKey: c.secretKey,
      payload,
      timestamp,
    });

    let res;
    try {
      res = await fetch('https://' + HOST, {
        method: 'POST',
        headers: {
          'Content-Type': CONTENT_TYPE,
          'Authorization': authorization,
          'X-TC-Action': ACTION,
          'X-TC-Timestamp': String(timestamp),
          'X-TC-Version': VERSION,
          'X-TC-Region': c.region,
        },
        body: payload,
      });
    } catch (err) {
      throw new Error('腾讯云朗读请求失败：' + ((err && err.message) || err));
    }

    let data = null;
    try { data = await res.json(); } catch { /* 下面统一报错 */ }
    const r = data && data.Response;

    const fail = (code, msg) => {
      const err = new Error('腾讯云朗读失败' + (code ? '（' + code + '）' : '') + '：' + msg);
      err.fatal = res.status === 401 || res.status === 403
        || /AuthFailure|Unauthorized|InvalidCredential|Signature|SecretId|Permission/i.test(String(code) + ' ' + msg);
      return err;
    };
    if (!res.ok || !r) {
      throw fail(r && r.Error ? r.Error.Code : '', r && r.Error ? (r.Error.Message || r.Error.Code) : ('HTTP ' + res.status));
    }
    if (r.Error) throw fail(r.Error.Code || '', r.Error.Message || r.Error.Code || '未知错误');
    if (!r.Audio) throw new Error('腾讯云朗读返回空音频');

    return { blob: base64ToBlob(r.Audio, 'audio/mpeg'), boundaries: [] };
  }
}
