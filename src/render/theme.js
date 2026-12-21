/**
 * 主题与排版。
 *
 * 所有可变项都走 CSS 自定义属性，落在 document.documentElement 上。
 * 自定义属性会穿透 Shadow DOM 继承进去，所以改字号只需要写一个变量，
 * 不需要重建任何章节的样式表——这是"改设置不掉帧"的前提。
 */

import { HIGHLIGHT_CSS } from './highlights.js';

export const THEMES = {
  auto: {
    name: '自动',
    bg: '#ffffff',
    text: '#1b1b1b',
    muted: '#8a8a8a',
    surface: '#f6f6f6',
    border: '#e2e2e2',
    accent: '#2f6fed',
  },
  light: {
    name: '白纸',
    bg: '#ffffff',
    text: '#1b1b1b',
    muted: '#8a8a8a',
    surface: '#f6f6f6',
    border: '#e2e2e2',
    accent: '#2f6fed',
  },
  sepia: {
    name: '羊皮纸',
    bg: '#f5ecd9',
    text: '#3b3226',
    muted: '#8b7f6b',
    surface: '#efe4cd',
    border: '#ddd0b4',
    accent: '#a0703c',
  },
  green: {
    name: '护眼',
    bg: '#e7f0e3',
    text: '#223124',
    muted: '#73836f',
    surface: '#dbe7d5',
    border: '#c7d7bf',
    accent: '#3f7d5a',
  },
  gray: {
    name: '灰',
    bg: '#2b2b2b',
    text: '#c8c8c8',
    muted: '#8a8a8a',
    surface: '#343434',
    border: '#434343',
    accent: '#7aa7ff',
  },
  dark: {
    name: '夜',
    bg: '#121212',
    text: '#b8b8b8',
    muted: '#6f6f6f',
    surface: '#1c1c1c',
    border: '#2a2a2a',
    accent: '#7aa7ff',
  },
};

/** 自动主题跟随系统深浅色 */
export function resolveTheme(key) {
  if (key === 'auto') {
    const dark = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
    return dark ? THEMES.dark : THEMES.light;
  }
  return THEMES[key] || THEMES.light;
}

export const DEFAULT_SETTINGS = {
  theme: 'light',
  fontSize: 18,
  lineHeight: 1.75,
  fontFamily: 'serif',
  /** 自定义 CSS font-family；非空时覆盖上面的预设 */
  customFont: '',
  fontWeight: 400,
  /** 字间距（px） */
  letterSpacing: 0,
  paragraphGap: 0.9,
  indent: 2,
  maxWidth: 720,
  /** 版心左右页边距（px） */
  pageMargin: 28,
  /** 阅读模式：scroll 滚动 | paged 分页 */
  viewMode: 'scroll',
  /** 分页模式每页栏数：1 单栏 | 2 双栏 */
  columns: 1,
  /** 朗读提供方：edge | volcengine | tencent | aliyun */
  ttsProvider: 'edge',
  /** 当前提供方的音色 ID；切换提供方后回到该提供方默认音色 */
  ttsVoice: 'zh-CN-XiaoxiaoNeural',
  ttsRate: 0,
  /** 相对音量（1 = 正常）与音高（半音，0 = 正常） */
  ttsVolume: 1,
  ttsPitch: 0,
  /** 火山引擎（豆包语音） */
  ttsVolcApiKey: '',
  /** 腾讯云语音合成（TC3-HMAC-SHA256） */
  ttsTencentSecretId: '',
  ttsTencentSecretKey: '',
  ttsTencentRegion: 'ap-guangzhou',
  /** 阿里云智能语音交互（NLS） */
  ttsAliAppKey: '',
  ttsAliToken: '',
  ttsAliAccessKeyId: '',
  ttsAliAccessKeySecret: '',
  ttsAliEndpoint: 'https://nls-gateway-cn-shanghai.aliyuncs.com',
  /** 朗读时跳过脚注、注释、页眉页脚这类"看着有用、念出来很吵"的内容 */
  ttsSkipNotes: true,
  /** 音频缓存上限（MB） */
  ttsCacheMB: 64,
  /** 目录是否固定在左侧（固定后跳转不自动收起） */
  tocPinned: false,
};

const FONT_STACKS = {
  serif: 'Georgia, "Songti SC", "SimSun", "Noto Serif CJK SC", serif',
  sans: '-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  kai: '"Kaiti SC", "KaiTi", "STKaiti", serif',
  fangsong: '"FangSong", "STFangsong", "Noto Serif CJK SC", serif',
  mono: 'ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace',
};

/**
 * 章节样式表。整个扩展只创建一次，所有 Shadow Root 共享同一个对象，
 * 因此浏览器只解析一次 CSS。
 * @returns {CSSStyleSheet}
 */
export function createChapterSheet() {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host { display: block; }
    :host(.paged) { overflow: hidden; padding: 14px 0; }

    .stage { width: 100%; }
    .stage.paged {
      overflow: hidden;
      scrollbar-width: none;
    }
    .stage.paged::-webkit-scrollbar { display: none; }

    .content {
      font-family: var(--r-font-family);
      font-size: var(--r-font-size);
      font-weight: var(--r-font-weight, 400);
      letter-spacing: var(--r-letter-spacing, 0px);
      line-height: var(--r-line-height);
      color: var(--r-text);
      word-wrap: break-word;
      overflow-wrap: anywhere;
      hanging-punctuation: allow-end;
    }

    /* 长章块级虚拟化：浏览器跳过视口外块的布局与绘制，滚动仍然保持连续 */
    .content.lazy-blocks > * {
      content-visibility: auto;
      contain-intrinsic-size: auto calc(var(--r-font-size) * var(--r-line-height) * 2.4);
    }
    .content.lazy-blocks > pre,
    .content.lazy-blocks > table,
    .content.lazy-blocks > figure {
      contain-intrinsic-size: auto 260px;
    }

    .content.paged {
      height: 100%;
      column-fill: auto;
      box-sizing: border-box;
    }

    .content p,
    .content div {
      margin: 0 0 calc(var(--r-font-size) * var(--r-para-gap));
      text-indent: calc(var(--r-font-size) * var(--r-indent));
    }
    .content p:last-child { margin-bottom: 0; }

    .content h1, .content h2, .content h3,
    .content h4, .content h5, .content h6 {
      margin: 1.4em 0 0.8em;
      line-height: 1.35;
      text-indent: 0;
      font-weight: 600;
      break-after: avoid;
    }
    .content h1 { font-size: 1.6em; }
    .content h2 { font-size: 1.35em; }
    .content h3 { font-size: 1.15em; }

    .content blockquote {
      margin: 1em 0;
      padding-left: 1em;
      border-left: 3px solid var(--r-border);
      color: var(--r-muted);
      text-indent: 0;
    }
    .content ul, .content ol { margin: 0.8em 0; padding-left: 1.8em; }
    .content li { text-indent: 0; margin: 0.3em 0; }
    .content pre {
      margin: 1em 0; padding: 0.8em; overflow-x: auto;
      background: var(--r-surface); border-radius: 6px;
      font-family: ui-monospace, Consolas, monospace;
      font-size: 0.85em; text-indent: 0;
      white-space: pre-wrap;
    }
    .content code {
      font-family: ui-monospace, Consolas, monospace;
      font-size: 0.9em;
      background: var(--r-surface);
      padding: 0.1em 0.3em;
      border-radius: 3px;
    }
    .content img, .content svg, .content image {
      max-width: 100%; height: auto; display: block;
      margin: 1em auto; text-indent: 0;
      border-radius: 4px;
      cursor: zoom-in;
    }
    .content table {
      max-width: 100%; border-collapse: collapse; margin: 1em 0;
      font-size: 0.92em;
    }
    .content td, .content th { padding: 0.3em 0.6em; border: 1px solid var(--r-border); }
    .content hr { border: 0; border-top: 1px solid var(--r-border); margin: 1.6em 0; }

    .content a { color: var(--r-accent); text-decoration: none; }
    .content a:hover { text-decoration: underline; }
    .content a[href^="#"] { border-bottom: 1px dotted color-mix(in srgb, var(--r-accent) 55%, transparent); }

    ${HIGHLIGHT_CSS}
  `);
  return sheet;
}

let mediaBound = false;
let lastSettings = null;

function applyResolved(s) {
  const theme = resolveTheme(s.theme);
  const root = document.documentElement.style;
  root.setProperty('--r-bg', theme.bg);
  root.setProperty('--r-text', theme.text);
  root.setProperty('--r-muted', theme.muted);
  root.setProperty('--r-surface', theme.surface);
  root.setProperty('--r-border', theme.border);
  root.setProperty('--r-accent', theme.accent);

  root.setProperty('--r-font-size', s.fontSize + 'px');
  root.setProperty('--r-line-height', String(s.lineHeight));
  const custom = String(s.customFont || '').trim();
  root.setProperty('--r-font-family', custom || FONT_STACKS[s.fontFamily] || FONT_STACKS.serif);
  root.setProperty('--r-font-weight', String(s.fontWeight || 400));
  root.setProperty('--r-letter-spacing', (Number(s.letterSpacing) || 0) + 'px');
  root.setProperty('--r-para-gap', String(s.paragraphGap));
  root.setProperty('--r-indent', String(s.indent));
  root.setProperty('--r-max-width', s.maxWidth + 'px');
  root.setProperty('--r-page-margin', (s.pageMargin == null ? 28 : s.pageMargin) + 'px');

  document.documentElement.dataset.theme = s.theme === 'auto' ? (theme === THEMES.dark ? 'dark' : 'light') : s.theme;
  document.documentElement.dataset.themeChoice = s.theme;
}

/**
 * 把设置写进 CSS 变量。这是唯一改变外观的入口。
 * @param {typeof DEFAULT_SETTINGS} s
 */
export function applySettings(s) {
  lastSettings = s;
  applyResolved(s);
  if (!mediaBound && typeof matchMedia === 'function') {
    mediaBound = true;
    try {
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (lastSettings && lastSettings.theme === 'auto') applyResolved(lastSettings);
      });
    } catch { /* noop */ }
  }
}
