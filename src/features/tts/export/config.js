/**
 * 整本音频导出的配置辅助：服务商清单、凭证检查、音色/语速选项和配置比对。
 * 只做纯数据判断，不依赖 DOM 或 IndexedDB。
 */
import { PROVIDERS } from '../providers/index.js';

/** 整本导出仅支持的三个服务商（火山引擎不参与导出） */
export const EXPORT_PROVIDERS = Object.freeze(['edge', 'tencent', 'aliyun']);

export const EXPORT_LABELS = Object.freeze({
  edge: 'Edge-TTS',
  tencent: '腾讯云',
  aliyun: '阿里云',
});

export const PROVIDER_HINTS = Object.freeze({
  edge: '微软 Edge 在线语音，免费、无需填写凭证；转换期间请保持网络畅通。',
  tencent: '腾讯云语音合成（TC3 签名），读取「设置 → 朗读」里的 SecretId / SecretKey / Region。',
  aliyun: '阿里云智能语音交互，读取「设置 → 朗读」里的 AppKey 与 Token（或 AccessKey）。',
});

export const TEST_TEXT = '你好，这是青简整本音频导出测试。';
export const IDLE_TEST_TEXT = '用当前凭据和当前音色合成一句测试文本';
/** 导出任务/章节记录格式版本；旧版本数据缺少该字段，不会被当成已完成章节复用 */
export const EXPORT_FORMAT_VERSION = 2;

const STANDARD_RATES = [-0.5, -0.4, -0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6];

export function providerDef(id) {
  return PROVIDERS[id] || PROVIDERS.edge;
}

export function providerFullLabel(id) {
  const def = providerDef(id);
  return def.fullLabel || def.label || String(id || '');
}

export function providerHint(id) {
  return PROVIDER_HINTS[id] || '';
}

export function idleTestStatus() {
  return { cls: '', text: IDLE_TEST_TEXT };
}

/** 当前服务商的音色列表；把设置里保存的自定义音色补进选项 */
export function voicesFor(providerId, settings) {
  const def = providerDef(providerId);
  const list = def.voices.slice();
  const s = settings || {};
  if (providerId === s.ttsProvider && s.ttsVoice && !list.some((v) => v.id === s.ttsVoice)) {
    list.push({ id: s.ttsVoice, label: s.ttsVoice + '（当前设置）' });
  }
  return list;
}

/** 服务商默认音色；若设置里正好是该服务商则沿用设置中的音色 */
export function defaultVoiceFor(providerId, settings) {
  const s = settings || {};
  const def = providerDef(providerId);
  if (s.ttsProvider === providerId && s.ttsVoice) return s.ttsVoice;
  return def.defaultVoice || (def.voices[0] && def.voices[0].id) || '';
}

/** 缺少凭证时返回可直接展示的提示；齐备时返回空字符串 */
export function missingCredentials(providerId, settings) {
  const s = settings || {};
  if (providerId === 'tencent') {
    const hasId = !!String(s.ttsTencentSecretId || '').trim();
    const hasKey = !!String(s.ttsTencentSecretKey || '').trim();
    if (!hasId || !hasKey) return '请先在「设置 → 朗读」填写腾讯云 SecretId / SecretKey。';
  }
  if (providerId === 'aliyun') {
    const hasAppKey = !!String(s.ttsAliAppKey || '').trim();
    const hasToken = !!String(s.ttsAliToken || '').trim();
    const hasAccessKey = !!String(s.ttsAliAccessKeyId || '').trim()
      && !!String(s.ttsAliAccessKeySecret || '').trim();
    if (!hasAppKey || (!hasToken && !hasAccessKey)) {
      return '请先在「设置 → 朗读」填写阿里云 AppKey 及 Token（或 AccessKey ID / Secret）。';
    }
  }
  return '';
}

/** 语速下拉选项；包含标准档位以及设置里可能存在的非标准当前值 */
export function rateOptionsFor(rate) {
  const current = Number(rate) || 0;
  const list = STANDARD_RATES.slice();
  if (!list.some((r) => Math.abs(r - current) < 1e-9)) {
    list.push(current);
    list.sort((a, b) => a - b);
  }
  return list;
}

/** 任务配置比对键（决定能否继续上次任务） */
export function configKey(config) {
  if (!config) return '';
  const chapters = Array.isArray(config.chapters)
    ? config.chapters.slice().sort((a, b) => a - b)
    : [];
  return JSON.stringify({
    provider: config.provider,
    voice: config.voice,
    rate: Number(config.rate) || 0,
    volume: config.volume == null ? 1 : Number(config.volume),
    pitch: Number(config.pitch) || 0,
    skipNotes: config.skipNotes !== false,
    chapters,
  });
}