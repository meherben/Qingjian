/**
 * 火山引擎（豆包语音）语音合成提供方。
 *
 * 只支持豆包语音合成大模型 3.0：
 *   POST https://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming
 *   鉴权：新版豆包语音控制台 API Key（X-Api-Key）
 *   响应：JSONL 事件流（ready / audio / alignment / final / error）
 */

import { HttpTtsProvider } from './base.js';
import { uuid, base64ToBytes } from './util.js';

const V30_ENDPOINT = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const V30_MODEL_ID = 'doubao-seed-tts-3.0';

export const VOLC_VOICES = [
  // 通用场景
  { id: 'multi_female_tuanzi_v3_uranus_bigtts', label: '团子 · 女 · 3.0' },
  { id: 'multi_male_taocheng_v3_uranus_bigtts', label: '小天 · 男 · 3.0' },
  { id: 'multi_male_m191_v3_uranus_bigtts', label: '云舟 · 男 · 3.0' },
  { id: 'multi_female_zhixingnv_v3_uranus_bigtts', label: '知性女声 · 女 · 3.0' },
  { id: 'multi_female_xinlingjitang_v3_uranus_bigtts', label: '心灵鸡汤 · 女 · 3.0' },
  { id: 'multi_female_wenrouxiaoya_v3_uranus_bigtts', label: '温柔小雅 · 女 · 3.0' },
  { id: 'multi_male_youyoujunzi_v3_uranus_bigtts', label: '悠悠君子 · 男 · 3.0' },
  { id: 'multi_female_wenroushunv_v3_uranus_bigtts', label: '温柔淑女 · 女 · 3.0' },
  { id: 'multi_male_yangguangqingnian_v3_uranus_bigtts', label: '阳光青年 · 男 · 3.0' },
  // 有声阅读
  { id: 'multi_male_qingcang_v3_uranus_bigtts', label: '擎苍 · 男 · 3.0（有声阅读）' },
  { id: 'multi_male_xuanyijieshuo_v3_uranus_bigtts', label: '悬疑解说 · 男 · 3.0（有声阅读）' },
  { id: 'multi_male_shenyeboke_v3_uranus_bigtts', label: '深夜播客 · 男 · 3.0（有声阅读）' },
  { id: 'multi_female_xiaoxue_v3_uranus_bigtts', label: '儿童绘本 · 女 · 3.0（有声阅读）' },
  { id: 'multi_female_shaoergushi_v3_uranus_bigtts', label: '少儿故事 · 女 · 3.0（有声阅读）' },
  // 视频配音
  { id: 'multi_female_tvbnv_v3_uranus_bigtts', label: 'TVB女声 · 女 · 3.0（视频配音）' },
  { id: 'multi_male_yizhipiannan_v3_uranus_bigtts', label: '译制片男 · 男 · 3.0（视频配音）' },
  { id: 'multi_female_qiaopinv_v3_uranus_bigtts', label: '俏皮女声 · 女 · 3.0（视频配音）' },
  { id: 'multi_male_sunwukong_v3_uranus_bigtts', label: '猴哥 · 男 · 3.0（视频配音）' },
  { id: 'multi_female_peiqi_v3_uranus_bigtts', label: '佩奇猪 · 女 · 3.0（视频配音）' },
  { id: 'multi_male_ruyayichen_v3_uranus_bigtts', label: '儒雅逸辰 · 男 · 3.0（视频配音）' },
  { id: 'multi_female_mizai_v3_uranus_bigtts', label: '黑猫侦探社咪仔 · 女 · 3.0（视频配音）' },
  { id: 'multi_male_liangsangmengzai_v3_uranus_bigtts', label: '亮嗓萌仔 · 男 · 3.0（视频配音）' },
  { id: 'multi_female_liuchangnv_v3_uranus_bigtts', label: '流畅女声 · 女 · 3.0（视频配音）' },
  { id: 'multi_male_lanyinmianbao_v3_uranus_bigtts', label: '懒音绵宝 · 男 · 3.0（视频配音）' },
  // 客服 / 教学 / 陪聊
  { id: 'multi_female_kefunvsheng_v3_uranus_bigtts', label: '暖阳女声 · 女 · 3.0（客服）' },
  { id: 'multi_female_huoliyingxiao_nv_v3_uranus_bigtts', label: '活力小满 · 女 · 3.0（客服）' },
  { id: 'multi_female_wenroucuishou_lingling_v3_uranus_bigtts', label: '外呼凌凌 · 女 · 3.0（客服）' },
  { id: 'multi_female_jietingkefu_wanjun_v3_uranus_bigtts', label: '客服婉君 · 女 · 3.0（客服）' },
  { id: 'multi_female_yingxiaokefu_xiaonan_v3_uranus_bigtts', label: '营销小楠 · 女 · 3.0（客服）' },
  { id: 'multi_female_yingyujiaoxue_v3_uranus_bigtts', label: 'Tina老师 · 女 · 3.0（教学）' },
  { id: 'multi_female_chunribu_v3_uranus_bigtts', label: '春日部姐姐 · 女 · 3.0（陪聊）' },
  { id: 'multi_female_xiaohe_taiwan_v3_uranus_bigtts', label: '小何 · 女 · 3.0（陪聊）' },
  { id: 'multi_male_kailangdidi_v3_uranus_bigtts', label: '开朗弟弟 · 男 · 3.0（陪聊）' },
  // 方言
  { id: 'multi_female_changshadialectfemalevoicedb_1_v3_uranus_bigtts', label: '长沙小湘 · 女 · 3.0（长沙话）' },
  { id: 'multi_male_cantonesemalevoicedb_3_v3_uranus_bigtts', label: '粤语小滨 · 男 · 3.0（粤语）' },
  { id: 'multi_female_henandialectfemalevoicedb_1_v3_uranus_bigtts', label: '豫州小妮 · 女 · 3.0（河南话）' },
  { id: 'multi_female_sichuandialectfemalevoicedb_3_v3_uranus_bigtts', label: '安逸川妹 · 女 · 3.0（四川话）' },
  { id: 'multi_female_cantonesefemalevoicedb_4_v3_uranus_bigtts', label: '粤语小洁 · 女 · 3.0（粤语）' },
];

/**
 * 读取当前设置里的火山引擎凭据。
 * @param {any} s
 */
export function volcConfig(s) {
  return {
    apiKey: String((s && s.ttsVolcApiKey) || '').trim(),
  };
}

const FATAL_CODES = new Set([
  'invalid_api_key', 'missing_api_key', 'invalid_authorization_header', 'unauthorized',
  'insufficient_credits', 'forbidden', 'insufficient_permissions', 'voice_access_denied',
  'model_access_denied', 'voice_not_found', 'model_not_found', 'unsupported_model', 'invalid_voice_id',
]);

function makeError(message, { status = 0, code = '', fatal = false } = {}) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.fatal = fatal;
  return err;
}

function volcHint() {
  return '（请确认填写的是新版豆包语音控制台 API Key，并已在控制台开通「豆包语音合成模型 3.0」、账号有权使用该音色）';
}

/** 是否为已经移除的 1.0 / 2.0 音色 ID */
function isLegacyVoice(voice) {
  const v = String(voice || '');
  if (/_v3_uranus_bigtts$/i.test(v)) return false;
  return /(_moon_bigtts|_mars_bigtts|_uranus_bigtts)$/i.test(v) || /^BV\d+_/i.test(v);
}

export class VolcengineProvider extends HttpTtsProvider {
  constructor(opt = {}) {
    super({ ...opt, id: 'volcengine', voices: VOLC_VOICES });
    this.caps = { wordBoundary: false, offline: false, voices: VOLC_VOICES };
  }

  async validate() {
    const c = volcConfig(this.getSettings());
    if (!c.apiKey) {
      throw new Error('请先在设置中填写火山引擎新版控制台的 API Key');
    }
  }

  async _request(text, opts) {
    const c = volcConfig(this.getSettings());
    const voice = String((opts && opts.voice) || '').trim();
    if (!c.apiKey) {
      throw makeError('火山引擎 3.0 朗读失败：请先在设置中填写新版豆包语音控制台 API Key', { fatal: true });
    }
    if (!voice) {
      throw makeError('火山引擎 3.0 朗读失败：未选择音色', { fatal: true });
    }
    if (isLegacyVoice(voice)) {
      throw makeError('火山引擎仅支持豆包语音合成大模型 3.0，请重新选择 3.0 音色（如「团子 · 女 · 3.0」）', { fatal: true });
    }

    const url = V30_ENDPOINT + '/' + encodeURIComponent(voice) + '/streaming';
    const speed = Math.min(2, Math.max(0.5, 1 + (Number(opts.rate) || 0)));
    const volRaw = Number(opts.volume);
    const volume = Number.isFinite(volRaw) ? Math.min(2, Math.max(0.1, volRaw)) : 1;
    const pitchRaw = Number(opts.pitch);
    const pitch = Number.isFinite(pitchRaw) ? Math.min(12, Math.max(-12, pitchRaw)) : 0;
    const body = {
      text,
      model_id: V30_MODEL_ID,
      output_format: {
        format: 'mp3',
        sample_rate: 24000,
        bit_rate: 64000,
      },
      voice_settings: {
        speed: Math.round(speed * 100) / 100,
        volume: Math.round(volume * 100) / 100,
        pitch: Math.round(pitch * 10) / 10,
      },
      enable_subtitle: false,
      enable_inline_tag: false,
      enable_markdown_filter: false,
    };

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': c.apiKey,
          'X-Request-Id': uuid(),
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw makeError('火山引擎 3.0 请求失败：' + ((err && err.message) || err));
    }

    const rawText = await res.text();
    if (!res.ok) {
      let data = null;
      try { data = JSON.parse(rawText); } catch { /* 可能不是 JSON */ }
      const e = (data && data.error) ? data.error : (data || {});
      const code = e && e.code ? String(e.code) : '';
      const msg = (e && (e.message || e.code)) ? String(e.message || e.code) : rawText.slice(0, 160);
      const fatal = res.status === 401 || res.status === 402 || res.status === 403 || res.status === 404
        || FATAL_CODES.has(code);
      throw makeError(
        '火山引擎 3.0 朗读失败（HTTP ' + res.status + (code ? ' · code ' + code : '') + '）：' + msg
          + (fatal ? '。' + volcHint() : ''),
        { status: res.status, code, fatal }
      );
    }

    const chunks = [];
    let total = 0;
    let streamError = null;
    let finished = false;

    for (const rawLine of rawText.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line === '[DONE]') continue;
      if (line.startsWith('data:')) line = line.slice(5).trim();
      if (!line) continue;
      let obj = null;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.event === 'error') {
        streamError = obj.error || obj;
      } else if (obj.event === 'audio') {
        if (typeof obj.audio === 'string' && obj.audio) {
          const bytes = base64ToBytes(obj.audio);
          chunks.push(bytes);
          total += bytes.length;
        }
      } else if (obj.event === 'final') {
        if (obj.is_final !== false) finished = true;
      }
    }

    if (streamError) {
      const code = streamError.code ? String(streamError.code) : '';
      const msg = streamError.message || streamError.code || '未知错误';
      const fatal = FATAL_CODES.has(code);
      throw makeError(
        '火山引擎 3.0 朗读失败（code ' + (code || 'unknown') + '）：' + msg + (fatal ? '。' + volcHint() : ''),
        { status: res.status, code, fatal }
      );
    }
    if (!total) {
      throw makeError('火山引擎 3.0 朗读返回空音频' + (finished ? '' : '（流未正常结束）'), { status: res.status });
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of chunks) {
      merged.set(part, offset);
      offset += part.length;
    }
    return { blob: new Blob([merged], { type: 'audio/mpeg' }), boundaries: [] };
  }
}
