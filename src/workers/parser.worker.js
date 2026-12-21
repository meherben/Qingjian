/**
 * 解析 Worker。
 *
 * 这个文件承担整本书的解压、结构解析、全文搜索——全部是 CPU 密集且可中断的工作。
 * 放在这里而不是主线程，是为了让"打开一本 10 MB 的书"这件事不产生任何 long task。
 *
 * 注意：Worker 里没有 DOMParser，所以 OPF/NCX 的解析走 core/xml.js 的纯 JS 实现。
 * 章节正文只以字符串形式交给主线程，主线程用 Range.createContextualFragment 解析单章。
 */

import { openZip } from '../core/zip.js';
import { parseEpub } from '../core/epub.js';
import { createMarkdownBook, isZipBuffer } from '../core/md-book.js';
import { htmlToText, searchChapters } from '../core/search.js';

/** @type {Awaited<ReturnType<typeof openZip>>|null} */
let zip = null;
/** @type {Awaited<ReturnType<typeof parseEpub>>|null} */
let book = null;

/** 章节纯文本缓存：搜索时反复解压同一章是纯粹的浪费 */
/** @type {Map<number, string>} */
const textCache = new Map();

/**
 * @param {number} index
 */
async function chapterText(index) {
  const hit = textCache.get(index);
  if (hit !== undefined) return hit;
  if (!book) throw new Error('尚未打开书籍');
  const ch = book.chapters[index];
  if (!ch) throw new Error('章节不存在：' + index);
  const text = htmlToText(await zip.readText(ch.href));
  textCache.set(index, text);
  return text;
}

/**
 * @param {MessageEvent} ev
 */
self.onmessage = async (ev) => {
  const { id, type } = ev.data || {};
  const reply = (result, transfer) => self.postMessage({ id, ok: true, result }, transfer || []);
  const fail = (error) => self.postMessage({ id, ok: false, error: String((error && error.message) || error) });

  try {
    switch (type) {
      case 'open': {
        // EPUB 是 zip，Markdown 是纯文本——靠魔数区分，不信任扩展名
        if (isZipBuffer(ev.data.buffer)) {
          zip = await openZip(ev.data.buffer);
          book = await parseEpub(zip);
        } else {
          const md = createMarkdownBook(ev.data.buffer, ev.data.name || '');
          zip = md;
          book = md.book;
        }
        textCache.clear();
        reply({
          meta: book.meta,
          chapters: book.chapters.map((c) => ({ index: c.index, href: c.href })),
          toc: book.toc,
        });
        break;
      }

      case 'chapter': {
        if (!book) throw new Error('尚未打开书籍');
        const ch = book.chapters[ev.data.index];
        if (!ch) throw new Error('章节不存在：' + ev.data.index);
        reply({ html: await zip.readText(ch.href), basePath: ch.href });
        break;
      }

      case 'resource': {
        const data = await zip.read(ev.data.path);
        const out = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        reply(out, [out]);
        break;
      }

      case 'search': {
        if (!book) throw new Error('尚未打开书籍');
        const opt = ev.data.opts || {};
        reply(await searchChapters({
          chapters: book.chapters,
          getText: chapterText,
          query: ev.data.query,
          limit: ev.data.limit || 300,
          regex: !!opt.regex,
          caseSensitive: !!opt.caseSensitive,
          wholeWord: !!opt.wholeWord,
          scope: opt.scope == null ? null : Number(opt.scope),
        }));
        break;
      }

      default:
        throw new Error('未知消息类型：' + type);
    }
  } catch (err) {
    fail(err);
  }
};
