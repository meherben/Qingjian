/**
 * 把一份 .md 文件伪装成"一本书"。
 *
 * 阅读器的正文管线是围绕 EPUB 长出来的：Worker 打开 -> parseEpub 拿到 spine ->
 * 按 href 惰性读章节 -> 主线程清洗渲染。这条管线上真正被依赖的接口只有三个：
 * has() / readText() / read()。
 *
 * 所以 Markdown 支持不是"再写一条渲染路径"，而是**给同一份接口换一个实现**：
 * 章节在打开时就渲染成 HTML 存在内存里（一份 .md 撑死几 MB），
 * 之后 worker 的 chapter / search 逻辑原样复用，渲染层无感。
 *
 * 代价：资源接口 read() 必然失败——单个 md 文件里本来就没有内嵌图片。
 * 章节里相对路径的图片会被渲染层当作"取不到资源"直接摘掉，不会报错。
 */

import { buildMarkdownBook } from './markdown.js';

/** ZIP 本地文件头。EPUB 一定是 zip，Markdown 一定不是。 */
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

/**
 * @param {ArrayBuffer} buffer
 * @returns {boolean}
 */
export function isZipBuffer(buffer) {
  if (!buffer || buffer.byteLength < 4) return false;
  const head = new Uint8Array(buffer, 0, 4);
  return ZIP_MAGIC.every((b, i) => head[i] === b);
}

/**
 * 解码文本。BOM 要去掉，否则书名会带上一个看不见的字符。
 * @param {ArrayBuffer} buffer
 */
export function decodeText(buffer) {
  let text = new TextDecoder('utf-8').decode(new Uint8Array(buffer));
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

/**
 * 生成一个与 openZip() 同形的对象。
 *
 * 返回值形状：
 *   { book: {meta, chapters, toc, opfPath}, has, readText, read }
 * 其中 book 与 parseEpub() 的返回值字段一致。
 *
 * @param {ArrayBuffer} buffer
 * @param {string} [fileName] 用于在没有内嵌标题时兜底
 */
export function createMarkdownBook(buffer, fileName = '') {
  const { meta, chapters, toc, pages } = buildMarkdownBook(decodeText(buffer), fileName);

  return {
    book: { meta, chapters, toc, opfPath: '' },

    /** @param {string} path */
    has(path) {
      return pages.has(path);
    },

    /**
     * @param {string} path
     * @returns {Promise<string>}
     */
    async readText(path) {
      const html = pages.get(path);
      if (html === undefined) throw new Error('章节不存在：' + path);
      return html;
    },

    /**
     * Markdown 里没有内嵌资源。这里抛错而不是返回空，
     * 是为了让"取不到就摘掉"这条既有逻辑（buildChapter 里 catch -> remove）生效。
     */
    async read() {
      throw new Error('Markdown 文件没有内嵌资源');
    },
  };
}