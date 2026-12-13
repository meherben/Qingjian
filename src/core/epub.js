/**
 * EPUB 结构解析：container.xml → OPF → spine / manifest / TOC。
 *
 * 只解析"结构"，不解析正文。正文按章惰性读取，一本书 500 章也不会在打开时付代价。
 */

import { parseXml, findEl, findAll, textOf, attrOf } from './xml.js';

/**
 * 拼接相对路径。EPUB 内部 href 是相对 OPF 所在目录的。
 * @param {string} base 当前文件路径（不含前导斜杠）
 * @param {string} rel
 */
export function resolvePath(base, rel) {
  let r = rel;
  const hash = r.indexOf('#');
  const frag = hash >= 0 ? r.slice(hash) : '';
  if (hash >= 0) r = r.slice(0, hash);
  try { r = decodeURIComponent(r); } catch { /* 保留原样 */ }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(r)) return r + frag;

  const segs = [];
  const baseDir = base.includes('/') ? base.slice(0, base.lastIndexOf('/')) : '';
  const start = r.startsWith('/') ? '' : baseDir;
  for (const part of (start ? start + '/' + r : r).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') segs.pop();
    else segs.push(part);
  }
  return segs.join('/') + frag;
}

/**
 * @param {string} p
 */
function stripFragment(p) {
  const i = p.indexOf('#');
  return i < 0 ? p : p.slice(0, i);
}

/**
 * 解析 nav 文档里的 ol/li 结构（EPUB3）。
 * @param {any} navEl
 * @param {(href:string)=>number} toIndex
 * @param {number} depth
 * @param {Array<{label:string, chapterIndex:number, depth:number, fragment:string}>} out
 */
function walkNavList(navEl, toIndex, depth, out) {
  for (const ol of navEl.children.filter((c) => c.local === 'ol')) {
    for (const li of ol.children.filter((c) => c.local === 'li')) {
      const a = li.children.find((c) => c.local === 'a' || c.local === 'span');
      if (a) {
        const label = textOf(a).replace(/\s+/g, ' ').trim();
        const href = attrOf(a, 'href') || '';
        const idx = href ? toIndex(href) : -1;
        if (label) out.push({ label, chapterIndex: idx, depth, fragment: href.includes('#') ? href.slice(href.indexOf('#')) : '' });
      }
      walkNavList(li, toIndex, depth + 1, out);
    }
  }
}

/**
 * 解析 NCX 的 navMap（EPUB2）。
 * @param {any} node
 * @param {(href:string)=>number} toIndex
 * @param {number} depth
 * @param {any[]} out
 */
function walkNavPoints(node, toIndex, depth, out) {
  for (const np of node.children.filter((c) => c.local === 'navPoint')) {
    const labelEl = findEl(np, 'navLabel');
    const contentEl = findEl(np, 'content');
    const label = labelEl ? textOf(labelEl).replace(/\s+/g, ' ').trim() : '';
    const src = contentEl ? (attrOf(contentEl, 'src') || '') : '';
    const idx = src ? toIndex(src) : -1;
    if (label) out.push({ label, chapterIndex: idx, depth, fragment: src.includes('#') ? src.slice(src.indexOf('#')) : '' });
    walkNavPoints(np, toIndex, depth + 1, out);
  }
}

/**
 * @param {Awaited<ReturnType<import('./zip.js').openZip>>} zip
 */
export async function parseEpub(zip) {
  if (!zip.has('META-INF/container.xml')) throw new Error('缺少 META-INF/container.xml，不是标准 EPUB');

  const container = parseXml(await zip.readText('META-INF/container.xml'));
  const rootfile = findEl(container, 'rootfile');
  const opfPath = rootfile ? attrOf(rootfile, 'full-path') : '';
  if (!opfPath) throw new Error('container.xml 中找不到 rootfile');
  if (!zip.has(opfPath)) throw new Error('OPF 文件不存在：' + opfPath);

  const opf = parseXml(await zip.readText(opfPath));

  const pkg = findEl(opf, 'package');
  const metadata = findEl(pkg || opf, 'metadata') || findEl(opf, 'metadata');

  const pick = (local) => {
    const el = metadata ? metadata.children.find((c) => c.local === local) : null;
    return el ? textOf(el).replace(/\s+/g, ' ').trim() : '';
  };

  const title = pick('title') || '未命名';
  const creator = pick('creator');
  const language = pick('language') || 'zh-CN';
  const identifier = pick('identifier');
  const publisher = pick('publisher');
  const date = pick('date');

  const manifestEl = findEl(pkg || opf, 'manifest');
  /** @type {Map<string, {id:string, href:string, mediaType:string, properties:string}>} */
  const manifest = new Map();
  if (manifestEl) {
    for (const item of manifestEl.children.filter((c) => c.local === 'item')) {
      const id = attrOf(item, 'id');
      const href = attrOf(item, 'href');
      if (!id || !href) continue;
      manifest.set(id, {
        id,
        href: resolvePath(opfPath, href),
        mediaType: attrOf(item, 'media-type') || '',
        properties: attrOf(item, 'properties') || '',
      });
    }
  }

  // 封面：优先 EPUB3 的 cover-image，退回 EPUB2 的 <meta name="cover" content="id">
  let coverHref = '';
  for (const item of manifest.values()) {
    if (item.properties.split(/\s+/).includes('cover-image')) { coverHref = item.href; break; }
  }
  if (!coverHref && metadata) {
    for (const meta of metadata.children.filter((c) => c.local === 'meta')) {
      if ((attrOf(meta, 'name') || '').toLowerCase() === 'cover') {
        const ref = attrOf(meta, 'content');
        if (ref && manifest.has(ref)) coverHref = manifest.get(ref).href;
        break;
      }
    }
  }

  // spine：真正决定阅读顺序
  const spineEl = findEl(pkg || opf, 'spine');
  const spineAttr = spineEl ? attrOf(spineEl, 'toc') : '';
  /** @type {Array<{index:number, id:string, href:string, mediaType:string}>} */
  const chapters = [];
  if (spineEl) {
    for (const ref of spineEl.children.filter((c) => c.local === 'itemref')) {
      if ((attrOf(ref, 'linear') || 'yes').toLowerCase() === 'no') continue;
      const idref = attrOf(ref, 'idref');
      const item = idref ? manifest.get(idref) : null;
      if (!item) continue;
      chapters.push({ index: chapters.length, id: item.id, href: item.href, mediaType: item.mediaType });
    }
  }
  if (chapters.length === 0) throw new Error('spine 为空，这本书没有可读内容');

  const hrefToIndex = new Map();
  chapters.forEach((c) => hrefToIndex.set(stripFragment(c.href), c.index));

  /** @param {string} href 相对当前文档的 href */
  const makeToIndex = (baseDoc) => (href) => {
    const abs = stripFragment(resolvePath(baseDoc, href));
    return hrefToIndex.has(abs) ? hrefToIndex.get(abs) : -1;
  };

  /** @type {Array<{label:string, chapterIndex:number, depth:number, fragment:string}>} */
  let toc = [];

  // EPUB3 nav
  const navItem = Array.from(manifest.values()).find((i) => i.properties.split(/\s+/).includes('nav'));
  if (navItem && zip.has(navItem.href)) {
    try {
      const navDoc = parseXml(await zip.readText(navItem.href));
      const toIndex = makeToIndex(navItem.href);
      const navs = findAll(navDoc, 'nav');
      const tocNav = navs.find((n) => (attrOf(n, 'type') || '').split(/\s+/).includes('toc')) || navs[0];
      if (tocNav) walkNavList(tocNav, toIndex, 0, toc);
    } catch { /* nav 坏了不影响阅读，退到 NCX */ }
  }

  // EPUB2 NCX
  if (toc.length === 0) {
    let ncxItem = spineAttr ? manifest.get(spineAttr) : null;
    if (!ncxItem) ncxItem = Array.from(manifest.values()).find((i) => i.mediaType === 'application/x-dtbncx+xml');
    if (ncxItem && zip.has(ncxItem.href)) {
      try {
        const ncx = parseXml(await zip.readText(ncxItem.href));
        const map = findEl(ncx, 'navMap');
        if (map) walkNavPoints(map, makeToIndex(ncxItem.href), 0, toc);
      } catch { /* 同上 */ }
    }
  }

  toc = toc.filter((t) => t.chapterIndex >= 0);

  return {
    meta: { title, creator, language, identifier, publisher, date, coverHref },
    chapters,
    toc,
    opfPath,
  };
}
