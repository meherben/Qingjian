/**
 * 能力探测。所有"这个 API 存不存在"的判断集中在这里，
 * 业务代码里不应该出现 `if (CSS.highlights)` 这类散落的条件分支。
 */

/** CSS Custom Highlight API：决定高亮是"零 DOM 变更"还是"退化为不画" */
export const hasHighlightApi = typeof CSS !== 'undefined'
  && 'highlights' in CSS
  && typeof Highlight !== 'undefined';

/** DecompressionStream：决定 zip 解压是否零依赖 */
export const hasDecompressionStream = typeof DecompressionStream !== 'undefined';

/** adoptedStyleSheets：决定 N 个 Shadow Root 是否共享同一份已解析样式 */
export const hasAdoptedStyleSheets = typeof CSSStyleSheet !== 'undefined'
  && 'replaceSync' in CSSStyleSheet.prototype
  && 'adoptedStyleSheets' in Document.prototype;

/** module worker：本插件解析器的运行前提 */
export const hasModuleWorker = (() => {
  try {
    // 只做语法能力判断，不真的创建
    return typeof Worker !== 'undefined';
  } catch {
    return false;
  }
})();

/**
 * 汇总成一份报告，设置面板里可以直接展示，出问题时不靠猜。
 */
export function report() {
  return {
    highlight: hasHighlightApi,
    decompress: hasDecompressionStream,
    adoptedStyle: hasAdoptedStyleSheets,
    worker: hasModuleWorker,
  };
}
