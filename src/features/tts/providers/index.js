/**
 * 朗读提供方注册表。
 *
 * 新增提供方只需实现 HttpTtsProvider 的 _request 与 validate，
 * 再在这里登记 label / voices / 默认音色即可。
 */

import { EdgeProvider, EDGE_VOICES } from './edge.js';
import { VolcengineProvider, VOLC_VOICES } from './volcengine.js';
import { TencentProvider, TENCENT_VOICES } from './tencent.js';
import { AliyunProvider, ALIYUN_VOICES } from './aliyun.js';

export const PROVIDERS = {
  edge: {
    id: 'edge',
    label: 'Edge',
    fullLabel: '微软 Edge（在线）',
    defaultVoice: EDGE_VOICES[0].id,
    voices: EDGE_VOICES,
    create: (opt) => new EdgeProvider(opt),
  },
  volcengine: {
    id: 'volcengine',
    label: '火山引擎',
    fullLabel: '火山引擎（豆包语音）',
    defaultVoice: VOLC_VOICES[0].id,
    voices: VOLC_VOICES,
    create: (opt) => new VolcengineProvider(opt),
  },
  tencent: {
    id: 'tencent',
    label: '腾讯云',
    fullLabel: '腾讯云语音合成',
    defaultVoice: TENCENT_VOICES[0].id,
    voices: TENCENT_VOICES,
    create: (opt) => new TencentProvider(opt),
  },
  aliyun: {
    id: 'aliyun',
    label: '阿里云',
    fullLabel: '阿里云智能语音交互',
    defaultVoice: ALIYUN_VOICES[0].id,
    voices: ALIYUN_VOICES,
    create: (opt) => new AliyunProvider(opt),
  },
  // 离线音频不走在线合成：播放链路在 features/tts/offline/ 与 tts/index.js 里单独分支，
  // 这里登记只是为了设置面板能选中它、控制条能显示音色/状态文案。
  offline: {
    id: 'offline',
    label: '离线音频',
    fullLabel: '离线音频（导出的音频包）',
    defaultVoice: 'offline',
    voices: [{ id: 'offline', label: '导出音频原声' }],
    create: () => { throw new Error('离线音频不使用在线合成提供方'); },
  },
};

/** @param {string} id */
export function getProvider(id) {
  return PROVIDERS[id] || PROVIDERS.edge;
}

export function providerList() {
  return Object.keys(PROVIDERS).map((id) => PROVIDERS[id]);
}

export { EDGE_VOICES, VOLC_VOICES, TENCENT_VOICES, ALIYUN_VOICES };
