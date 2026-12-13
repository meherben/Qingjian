/**
 * 极简容错 XML 解析器。
 *
 * 为什么自己写而不是用 DOMParser：
 *   Worker 线程里没有 DOMParser。解析必须离开主线程，所以必须有一个纯 JS 实现。
 *   EPUB 的 container.xml / OPF / NCX / nav 都只是很浅的元素+属性+文本，
 *   不需要完整 XML 规范（无 DTD 校验、无命名空间解析、无 XPath）。
 *
 * 节点形状：
 *   { name, local, attrs, children, text }
 *   - name  原始标签名，如 "dc:title"
 *   - local 去掉命名空间前缀的本地名，如 "title"，匹配时一律用它
 *   - attrs 属性字典，键保留原始写法（如 "epub:type"）
 *   - text  直接文本子节点拼接（不含子元素的文本）
 */

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  copy: '\u00a9', reg: '\u00ae', hellip: '\u2026', mdash: '\u2014', ndash: '\u2013',
  ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019',
};

/** @param {string} s */
export function decodeEntities(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    const v = NAMED_ENTITIES[body.toLowerCase()];
    return v === undefined ? m : v;
  });
}

/** @param {string} name */
function localName(name) {
  const i = name.indexOf(':');
  return i < 0 ? name : name.slice(i + 1);
}

/**
 * 从 start 位置找到标签的收尾 '>'，跳过引号内的内容。
 * 属性值里出现 '>' 是完全合法的（如 href="a>b.html"）。
 * @param {string} src
 * @param {number} start
 */
function findTagEnd(src, start) {
  let quote = '';
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return src.length;
}

/**
 * 解析属性串。形如 ` id="a" href='b' epub:type=toc /`
 * @param {string} s
 */
function parseAttrs(s) {
  /** @type {Record<string,string>} */
  const attrs = {};
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) break;
    let j = i;
    while (j < n && !/[\s=]/.test(s[j])) j++;
    const name = s.slice(i, j);
    if (!name) { i++; continue; }
    i = j;
    while (i < n && /\s/.test(s[i])) i++;
    if (s[i] !== '=') { attrs[name] = ''; continue; }
    i++;
    while (i < n && /\s/.test(s[i])) i++;
    const q = s[i];
    if (q === '"' || q === "'") {
      const end = s.indexOf(q, i + 1);
      attrs[name] = decodeEntities(s.slice(i + 1, end < 0 ? n : end));
      i = end < 0 ? n : end + 1;
    } else {
      let k = i;
      while (k < n && !/\s/.test(s[k])) k++;
      attrs[name] = decodeEntities(s.slice(i, k));
      i = k;
    }
  }
  return attrs;
}

/**
 * 解析 XML 文本，返回一个虚拟根节点（children 为顶层元素）。
 * @param {string} src
 */
export function parseXml(src) {
  /** @type {any} */
  const root = { name: '#root', local: '#root', attrs: {}, children: [], text: '' };
  /** @type {any[]} */
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const n = src.length;
  let i = 0;

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      top().text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i) top().text += decodeEntities(src.slice(i, lt));

    if (src.startsWith('<!--', lt)) {
      const e = src.indexOf('-->', lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const e = src.indexOf(']]>', lt + 9);
      top().text += src.slice(lt + 9, e < 0 ? n : e);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const e = src.indexOf('?>', lt + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (src.startsWith('<!', lt)) {
      // DOCTYPE 可能带内部子集 [...]
      let e = src.indexOf('>', lt + 2);
      const bracket = src.indexOf('[', lt + 2);
      if (bracket >= 0 && e >= 0 && bracket < e) {
        const close = src.indexOf(']', bracket);
        if (close >= 0) e = src.indexOf('>', close);
      }
      i = e < 0 ? n : e + 1;
      continue;
    }

    const gt = findTagEnd(src, lt + 1);
    const raw = src.slice(lt + 1, gt);
    i = gt + 1;

    if (raw[0] === '/') {
      const name = raw.slice(1).trim();
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) { stack.length = k; break; }
      }
      continue;
    }

    const selfClose = raw.endsWith('/');
    const body = selfClose ? raw.slice(0, -1) : raw;
    const m = /^([^\s/>]+)/.exec(body);
    if (!m) continue;

    const name = m[1];
    /** @type {any} */
    const el = {
      name,
      local: localName(name),
      attrs: parseAttrs(body.slice(m[0].length)),
      children: [],
      text: '',
    };
    top().children.push(el);
    if (!selfClose) stack.push(el);
  }

  return root;
}

/**
 * 深度优先找第一个匹配的元素。
 * @param {any} node
 * @param {string} local
 * @param {(el:any)=>boolean} [pred]
 * @returns {any|null}
 */
export function findEl(node, local, pred) {
  if (!node) return null;
  for (const child of node.children || []) {
    if (child.local === local && (!pred || pred(child))) return child;
    const hit = findEl(child, local, pred);
    if (hit) return hit;
  }
  return null;
}

/**
 * 深度优先收集所有匹配的元素。
 * @param {any} node
 * @param {string} local
 * @param {any[]} [out]
 * @returns {any[]}
 */
export function findAll(node, local, out = []) {
  if (!node) return out;
  for (const child of node.children || []) {
    if (child.local === local) out.push(child);
    findAll(child, local, out);
  }
  return out;
}

/**
 * 元素内所有文本（含后代）。
 * @param {any} node
 * @returns {string}
 */
export function textOf(node) {
  if (!node) return '';
  let s = node.text || '';
  for (const child of node.children || []) s += textOf(child);
  return s;
}

/**
 * 取属性，忽略命名空间前缀差异。
 * @param {any} el
 * @param {string} localAttr
 */
export function attrOf(el, localAttr) {
  if (!el || !el.attrs) return undefined;
  if (localAttr in el.attrs) return el.attrs[localAttr];
  for (const k of Object.keys(el.attrs)) {
    if (localName(k) === localAttr) return el.attrs[k];
  }
  return undefined;
}
