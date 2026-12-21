/**
 * 高亮通道管理，基于 CSS Custom Highlight API。
 *
 * 关键收益：高亮是"注册一段 Range"，不插入任何节点。
 * 这意味着朗读时逐词高亮不会触发重排，滚动不会因为高亮而抖动，
 * 而且四个通道（朗读词、朗读句、搜索命中、标注）可以叠加而不互相破坏 Range。
 *
 * 不支持该 API 时降级为"不画"，而不是退回去插 <mark>——
 * 插 <mark> 会打乱 Range 树，让朗读定位和标注偏移全部失准，得不偿失。
 */

import { hasHighlightApi } from '../platform/capability.js';

export class Highlighter {
  constructor() {
    /** @type {Map<string, Highlight>} */
    this.channels = new Map();
  }

  /**
   * 覆盖某个通道的全部 Range。
   * @param {string} name
   * @param {Range[]} ranges
   */
  set(name, ranges) {
    if (!hasHighlightApi) return false;
    const live = ranges.filter(Boolean);
    if (live.length === 0) {
      CSS.highlights.delete(name);
      this.channels.delete(name);
      return true;
    }
    const hl = new Highlight(...live);
    CSS.highlights.set(name, hl);
    this.channels.set(name, hl);
    return true;
  }

  /** @param {string} name */
  clear(name) {
    if (!hasHighlightApi) return;
    CSS.highlights.delete(name);
    this.channels.delete(name);
  }

  clearAll() {
    for (const name of Array.from(this.channels.keys())) this.clear(name);
  }
}

/**
 * 章节样式表里必须包含的高亮伪元素规则。
 * 这些规则要放进 Shadow DOM 的 adoptedStyleSheets，
 * 因为 Range 位于该树内，伪元素样式也只能在该树内生效。
 */
export const HIGHLIGHT_CSS = `
::highlight(r-word) {
  background-color: var(--r-hl-word, rgba(255, 176, 32, 0.45));
  color: inherit;
}
::highlight(r-sentence) {
  background-color: var(--r-hl-sentence, rgba(255, 176, 32, 0.14));
  color: inherit;
}
::highlight(r-search) {
  background-color: var(--r-hl-search, rgba(80, 150, 255, 0.35));
  color: inherit;
}
::highlight(r-search-current) {
  background-color: var(--r-hl-search-current, rgba(80, 150, 255, 0.7));
  color: inherit;
}
::highlight(r-note) {
  background-color: var(--r-hl-note, rgba(120, 200, 120, 0.35));
  color: inherit;
}
::highlight(r-note-yellow) { background-color: rgba(255, 214, 70, 0.48); color: inherit; }
::highlight(r-note-green) { background-color: rgba(110, 200, 120, 0.40); color: inherit; }
::highlight(r-note-blue) { background-color: rgba(100, 170, 255, 0.40); color: inherit; }
::highlight(r-note-pink) { background-color: rgba(255, 130, 170, 0.40); color: inherit; }
::highlight(r-note-purple) { background-color: rgba(180, 140, 255, 0.40); color: inherit; }
`;

export const CHANNELS = {
  WORD: 'r-word',
  SENTENCE: 'r-sentence',
  SEARCH: 'r-search',
  SEARCH_CURRENT: 'r-search-current',
  NOTE: 'r-note',
  NOTE_YELLOW: 'r-note-yellow',
  NOTE_GREEN: 'r-note-green',
  NOTE_BLUE: 'r-note-blue',
  NOTE_PINK: 'r-note-pink',
  NOTE_PURPLE: 'r-note-purple',
};

/** 标注颜色 ID 与对应高亮通道 */
export const NOTE_COLORS = {
  yellow: { label: '黄', channel: 'r-note-yellow', css: 'rgba(255, 214, 70, 0.48)' },
  green: { label: '绿', channel: 'r-note-green', css: 'rgba(110, 200, 120, 0.40)' },
  blue: { label: '蓝', channel: 'r-note-blue', css: 'rgba(100, 170, 255, 0.40)' },
  pink: { label: '粉', channel: 'r-note-pink', css: 'rgba(255, 130, 170, 0.40)' },
  purple: { label: '紫', channel: 'r-note-purple', css: 'rgba(180, 140, 255, 0.40)' },
};
