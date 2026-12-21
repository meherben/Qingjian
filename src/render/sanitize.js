/**
 * 章节内容清洗。
 *
 * 书是外部输入，必须当作不可信内容处理：EPUB 里可以塞 <script>、可以引用远程图片、
 * 可以用 position:fixed 盖住整个视口。清洗不是"顺手做一下"，是安全边界。
 *
 * 输出：
 *   fragment  可直接塞进 Shadow DOM 的节点
 *   blocks    叶子块元素列表（段落粒度），锚点和高亮都以它为单位
 *   title     章节首个标题，用于目录缺失时补名
 */

import { resolvePath } from '../core/epub.js';

const DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet', 'frame', 'frameset',
  'form', 'input', 'button', 'select', 'textarea', 'video', 'audio', 'link', 'meta', 'base',
]);

const BLOCK_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'pre',
  'dd', 'dt', 'section', 'article', 'header', 'footer', 'figure', 'figcaption',
  'td', 'th', 'caption', 'aside',
]);

const DANGEROUS_STYLE = /(position\s*:\s*(fixed|absolute|sticky))|(z-index\s*:\s*-?\d{4,})|(display\s*:\s*none\s*!important)/gi;

/**
 * 朗读时要跳过的东西，用属性标出来而不是删掉。
 *
 * 为什么不直接删：脚注是正文的一部分，读者眼睛需要看到它，
 * 只是"念出来很吵"。所以这里只打标记，由朗读队列决定念不念，
 * 渲染层完全不受影响。
 */
export const SKIP_ATTR = 'data-skip-read';
export const SKIP_SELECTOR = '[' + SKIP_ATTR + ']';

/** epub:type / role 里的语义标记。EPUB3 用前者，DAISY 和部分书用后者。 */
const SKIP_TYPE = /(footnote|endnote|rearnote|noteref|annotation|sidebar|glossdef|glossterm|pagebreak|doc-footnote|doc-endnote|doc-noteref)/i;

/**
 * class 里的语义标记。这里刻意不收裸的 note/notes——
 * 很多书拿 note 当"提示框"用，误判会把正文整段静音。
 */
const SKIP_CLASS = /(^|[\s_-])(footnotes?|endnotes?|noteref|note-ref|footnote-ref|fn\d+|annotation|marginnote|pagebreak|pagenum|page-number)([\s_-]|$)/i;

/**
 * @param {Element} el
 * @returns {boolean}
 */
function shouldSkip(el) {
  if (el.hasAttribute('hidden')) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;

  const type = el.getAttribute('epub:type') || el.getAttribute('role') || '';
  if (type && SKIP_TYPE.test(type)) return true;

  const cls = el.getAttribute('class');
  if (cls && SKIP_CLASS.test(cls)) return true;

  // <aside> 在 EPUB 里九成是脚注/边注；即使没有语义标记也按跳过处理
  if (el.localName.toLowerCase() === 'aside') return true;
  return false;
}

/**
 * 去掉危险属性，保留排版属性。
 * 直接删光 style 会毁掉大量依赖内联样式的书，所以只剔除定位类声明。
 * @param {Element} el
 */
function sanitizeElement(el) {
  const attrs = Array.from(el.attributes);
  for (const a of attrs) {
    const name = a.name.toLowerCase();
    if (name.startsWith('on')) { el.removeAttribute(a.name); continue; }
    if (name === 'src' || name === 'href' || name === 'xlink:href') {
      const v = a.value.trim().toLowerCase();
      if (v.startsWith('javascript:') || v.startsWith('data:text/html')) el.removeAttribute(a.name);
      continue;
    }
    if (name === 'style') {
      const cleaned = a.value.replace(DANGEROUS_STYLE, '');
      if (cleaned.trim()) el.setAttribute('style', cleaned);
      else el.removeAttribute('style');
    }
  }
}

/**
 * 深度遍历，摘掉危险节点，返回需要异步解析的资源列表。
 * @param {Node} node
 * @param {Array<{el:Element, path:string, kind:'img'|'css'}>} resources
 * @param {string} basePath
 */
function walk(node, resources, basePath) {
  const children = Array.from(node.childNodes);
  for (const child of children) {
    if (child.nodeType === Node.COMMENT_NODE) { child.remove(); continue; }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;

    const el = /** @type {Element} */ (child);
    const tag = el.localName.toLowerCase();

    if (DROP_TAGS.has(tag)) { el.remove(); continue; }

    // 先打朗读跳过标记，再处理资源：脚注里的图仍然要正常显示
    if (shouldSkip(el)) el.setAttribute(SKIP_ATTR, '');

    if (tag === 'img' || tag === 'image') {
      const raw = el.getAttribute('src') || el.getAttribute('xlink:href') || el.getAttribute('href') || '';
      if (!raw || /^https?:/i.test(raw)) {
        // 远程图片直接移除：阅读器必须保持离线，不能在渲染时偷偷联网
        el.remove();
        continue;
      }
      if (!/^data:/i.test(raw)) {
        resources.push({ el, path: resolvePath(basePath, raw), kind: 'img' });
      }
      el.removeAttribute('srcset');
      sanitizeElement(el);
      continue;
    }

    sanitizeElement(el);
    walk(el, resources, basePath);
  }
}

/**
 * 收集叶子块元素：自身是块级标签，且内部没有其他块级后代。
 * 这样 <div><p>a</p><p>b</p></div> 得到两个块，而不是一个。
 * @param {Element} root
 * @returns {Element[]}
 */
export function collectBlocks(root) {
  /** @type {Element[]} */
  const out = [];
  /** @param {Element} el */
  const visit = (el) => {
    for (const child of Array.from(el.children)) {
      const tag = child.localName.toLowerCase();
      if (!BLOCK_TAGS.has(tag)) { visit(child); continue; }
      const hasBlockChild = Array.from(child.children).some((c) => BLOCK_TAGS.has(c.localName.toLowerCase()));
      if (hasBlockChild) visit(child);
      else out.push(child);
    }
  };
  visit(root);
  return out;
}

/**
 * @param {object} opts
 * @param {string} opts.html
 * @param {string} opts.basePath 章节文件路径，用于解析相对资源
 * @param {(path:string)=>Promise<string|null>} opts.resolveResource 返回 blob URL
 */
export async function buildChapter({ html, basePath, resolveResource }) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const body = doc.body || doc.documentElement;

  /** @type {Array<{el:Element, path:string, kind:string}>} */
  const resources = [];
  walk(body, resources, basePath);

  // 资源解析并发做，单张图失败不影响整章
  await Promise.all(resources.map(async (r) => {
    try {
      const url = await resolveResource(r.path);
      if (url) {
        r.el.setAttribute('src', url);
        if (r.el.localName.toLowerCase() === 'image') r.el.setAttribute('href', url);
      } else {
        r.el.remove();
      }
    } catch {
      r.el.remove();
    }
  }));

  // 标题必须在搬移节点之前取，否则只能靠克隆整章来找，白白多一份内存
  const heading = body.querySelector('h1, h2, h3, h4, h5, h6, title');
  const title = heading ? heading.textContent.replace(/\s+/g, ' ').trim().slice(0, 80) : '';

  const fragment = document.createDocumentFragment();
  while (body.firstChild) fragment.appendChild(body.firstChild);

  return { fragment, title };
}
