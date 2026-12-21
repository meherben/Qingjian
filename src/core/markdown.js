/**
 * Markdown 解析：把一份 .md 文件变成"一本书"。
 *
 * 为什么自己写而不是引依赖：这是一个没有构建步骤的扩展，装不上任何第三方包；
 * 而阅读器真正需要的 Markdown 又恰好是很小的一部分——标题、段落、列表、引用、
 * 代码块、表格，加上一点点行内强调。为这点需求塞一个 100 KB 的通用解析器不划算。
 *
 * 支持的子集（刻意小，但覆盖 GitHub / Obsidian / Typora 的日常写法）：
 *   块级：# 标题（ATX）· 段落 · ``` 与 ~~~ 围栏代码 · > 引用 · - 与 1. 列表（可嵌套）·
 *         --- 分隔线 · 管道表格 · YAML front matter（只取 title/author/language/date）
 *   行内：`code` · **粗** · *斜* · ~~删除~~ · ==高亮== · [文字](链接) · ![说明](图片) ·
 *         <https://自动链接> · 反斜杠转义
 *
 * 不支持的：setext 标题（=== 下划线）、脚注、HTML 混排、引用嵌套。
 * 不支持的写法一律按普通文本输出，不会吞内容——"降级成可读文字"比"解析失败"好。
 */

/** HTML 特殊字符转义表 */
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * @param {string} str
 * @returns {string}
 */
function esc(str) {
  return str.replace(/[&<>"']/g, (c) => ESC[c]);
}

/** 中日韩字符：用来决定软换行处要不要补空格 */
const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

/**
 * 行内格式。
 *
 * 顺序是有讲究的：先把转义和代码片段"钉"成占位符，再整体转义，
 * 然后才跑链接/强调正则——否则 `\*` 会被强调规则吃掉，
 * 而代码里的 `*x*` 会被斜体规则改写。
 *
 * @param {string} text
 * @returns {string}
 */
function inline(text) {
  if (!text) return '';
  /** @type {string[]} */
  const held = [];
  const hold = (html) => {
    held.push(html);
    return '\u0001' + (held.length - 1) + '\u0001';
  };

  // 1. 反斜杠转义：\* \_ \[ 之类，先钉住，后面不再解析
  let s = text.replace(/\\([\\`*_{}[\]()#+\-.!~<>|])/g, (_, ch) => hold(esc(ch)));

  // 2. 代码片段：内部一律不解析，且去掉首尾各一个空格（CommonMark 的规矩）
  s = s.replace(/(`+)([\s\S]*?)\1/g, (_, __, code) =>
    hold('<code>' + esc(code.replace(/^ ([\s\S]*) $/, '$1')) + '</code>'));

  // 3. 图片与链接：在整体转义之前解析，才能正确处理 title 和 URL 中的括号
  const unsafeUrl = (url) => /^\s*(?:javascript|vbscript|data:text\/html)/i.test(url);
  const parseDest = (src, pos) => {
    let i = pos;
    while (i < src.length && /\s/.test(src[i])) i++;
    let url = '';
    if (src[i] === '<') {
      const close = src.indexOf('>', i + 1);
      if (close < 0) return null;
      url = src.slice(i + 1, close);
      i = close + 1;
    } else {
      let depth = 0;
      while (i < src.length) {
        const ch = src[i];
        if (/\s/.test(ch)) break;
        if (ch === '(') depth++;
        else if (ch === ')') {
          if (depth === 0) break;
          depth--;
        }
        url += ch;
        i++;
      }
    }
    while (i < src.length && /\s/.test(src[i])) i++;
    let title = '';
    if (src[i] === '"' || src[i] === "'") {
      const quote = src[i++];
      const close = src.indexOf(quote, i);
      if (close < 0) return null;
      title = src.slice(i, close);
      i = close + 1;
      while (i < src.length && /\s/.test(src[i])) i++;
    }
    if (src[i] !== ')') return null;
    return { url, title, end: i + 1 };
  };

  {
    const re = /(!?)\[([^\]]*)\]\(/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      const parsed = parseDest(s, re.lastIndex);
      if (!parsed) continue;
      const isImage = m[1] === '!';
      const label = m[2];
      const html = isImage
        ? (unsafeUrl(parsed.url)
          ? esc(label)
          : '<img src="' + esc(parsed.url) + '" alt="' + esc(label) + '"'
            + (parsed.title ? ' title="' + esc(parsed.title) + '"' : '') + '>')
        : (unsafeUrl(parsed.url)
          ? esc(label)
          : (() => {
            const external = /^[a-z][a-z0-9+.-]*:/i.test(parsed.url);
            return '<a href="' + esc(parsed.url) + '"'
              + (parsed.title ? ' title="' + esc(parsed.title) + '"' : '')
              + (external ? ' target="_blank" rel="noreferrer"' : '')
              + '>' + esc(label) + '</a>';
          })());
      out += s.slice(last, m.index) + hold(html);
      last = parsed.end;
      re.lastIndex = parsed.end;
    }
    out += s.slice(last);
    s = out;
  }

  // 4. 剩下的文本整体转义，占位符不受影响
  s = esc(s);

  // 5. 自动链接。此时 < > 已经是实体，所以匹配 &lt; &gt;
  s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (_, url) =>
    hold('<a href="' + url + '" target="_blank" rel="noreferrer">' + url + '</a>'));

  // 6. 强调。先三连再双连，单星号要求两侧不是字母，避免 2*3*4 被当成斜体
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?=[^*\w]|$)/g, '$1<em>$2</em>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^_\w])_([^_\s][^_]*?)_(?=[^_\w]|$)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/==([^=]+)==/g, '<mark>$1</mark>');

  // 7. 还原占位符。占位符里不含新的占位符，所以一遍就够
  return s.replace(/\u0001(\d+)\u0001/g, (_, i) => held[Number(i)]);
}

/**
 * ATX 标题。要求 # 后面有空白，`#话题` 不算标题。
 * @param {string} line
 */
function heading(line) {
  const m = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
  if (!m) return null;
  const text = m[2].trim();
  return text ? { level: m[1].length, text } : null;
}

/** @param {string} line */
function isFence(line) {
  return /^ {0,3}(?:`{3,}|~{3,})/.test(line);
}

/** @param {string} line */
function isRule(line) {
  return /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
}

/** @param {string} line */
function isQuote(line) {
  return /^ {0,3}>/.test(line);
}

/**
 * 列表项。缩进用空格数衡量（Tab 折成 4 个空格）。
 * @param {string} line
 */
function listItem(line) {
  return /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/.exec(line);
}

/**
 * 表格分隔行：| --- | :--: |
 * @param {string} line
 */
function isTableSep(line) {
  return !!line && /^[\s|:-]+$/.test(line) && line.includes('-') && line.includes('|');
}

/** @param {string} line */
function tableCells(line) {
  const body = line.replace(/^\s*\|/, '').replace(/\|\s*$/, '');
  return body.split('|').map((c) => inline(c.trim()));
}

/**
 * 列表解析。缩进变化决定层级，用栈维护"当前打开的层级"。
 *
 * 这里不用递归套递归：Markdown 的列表语法本身就允许
 * "上一层项还没结束就开始下一层"，栈正好对应这种状态。
 *
 * @param {string[]} lines
 * @param {number} start
 * @returns {{html:string, next:number}}
 */
function parseList(lines, start) {
  /** @type {Array<{indent:number, ordered:boolean, items:Array<{html:string, kids:any[]}>}>} */
  const stack = [];
  /** @type {any} */
  let first = null;
  let i = start;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // 列表中间的空行：后面还是列表项就跳过，否则列表到此为止
      if (i + 1 < lines.length && listItem(lines[i + 1])) { i++; continue; }
      break;
    }
    const m = listItem(line);
    if (!m) break;

    const indent = m[1].replace(/\t/g, '    ').length;
    const ordered = /\d/.test(m[2]);

    while (stack.length && indent < stack[stack.length - 1].indent) stack.pop();

    let level = stack[stack.length - 1];
    // 同一缩进但换了标记（- 换成 1.）在 Markdown 里是"另起一个列表"，
    // 这里直接结束当前列表，由外层主循环再开一个新的
    if (level && indent === level.indent && level.ordered !== ordered) break;

    if (!level || indent > level.indent) {
      const node = { indent, ordered, items: [] };
      if (level) {
        const parentItems = level.items;
        parentItems[parentItems.length - 1].kids.push(node);
      } else {
        first = node;
      }
      stack.push(node);
      level = node;
    }
    level.items.push({ html: inline(m[3]), kids: [] });
    i++;
  }

  /**
   * @param {{ordered:boolean, items:Array<{html:string, kids:any[]}>}} node
   * @returns {string}
   */
  const render = (node) => {
    const tag = node.ordered ? 'ol' : 'ul';
    const body = node.items
      .map((it) => '<li>' + it.html + it.kids.map(render).join('') + '</li>')
      .join('');
    return '<' + tag + '>' + body + '</' + tag + '>';
  };

  return { html: first ? render(first) : '', next: i };
}

/**
 * 段落内的软换行怎么合并。
 *
 * 中文写作习惯是"一句话一行"，英文习惯是"整段一行"。前者的行尾换行不该变成空格，
 * 否则中文段落里会到处出现多余空隙；后者又必须补空格，否则单词会粘连。
 * 所以按换行两侧的字符决定。行尾两个以上空格是硬换行，输出 <br>。
 *
 * @param {string[]} parts 已经去掉行尾空白的行
 * @param {boolean[]} hard 每行是否硬换行
 */
function joinParagraph(parts, hard) {
  let out = parts[0];
  for (let k = 1; k < parts.length; k++) {
    if (hard[k - 1]) { out += '<br>' + parts[k]; continue; }
    // 判断相邻字符时要剥掉两侧的标记：行尾可能是 ** 或 </strong>，行首可能是 * 或 <em>
    const prev = out.replace(/<[^>]+>$/, '').replace(/[*_~=`]+$/, '').slice(-1);
    const next = parts[k].replace(/^<[^>]+>/, '').replace(/^[*_~=`]+/, '').charAt(0);
    out += (CJK.test(prev) && CJK.test(next)) ? parts[k] : ' ' + parts[k];
  }
  return out;
}

/**
 * 块级解析。逐行扫描，每轮吃掉一整块。
 * @param {string} src
 * @returns {string}
 */
export function mdToHtml(src) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  /** @type {string[]} */
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) { i++; continue; }

    // ── 围栏代码 ──
    const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*([\w+#.-]*)[ \t]*$/.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const len = fence[1].length;
      const lang = fence[2];
      const close = new RegExp('^ {0,3}' + (marker === '`' ? '`' : '~') + '{' + len + ',}[ \\t]*$');
      const body = [];
      i++;
      while (i < lines.length && !close.test(lines[i])) { body.push(lines[i]); i++; }
      if (i < lines.length) i++; // 吃掉收尾围栏
      out.push('<pre' + (lang ? ' data-lang="' + esc(lang) + '"' : '') + '><code>' + esc(body.join('\n')) + '</code></pre>');
      continue;
    }

    // ── 分隔线 ──
    if (isRule(line)) { out.push('<hr>'); i++; continue; }

    // ── 标题 ──
    const h = heading(line);
    if (h) {
      const tag = 'h' + h.level;
      out.push('<' + tag + '>' + inline(h.text) + '</' + tag + '>');
      i++;
      continue;
    }

    // ── 引用：整体剥掉 > 前缀后递归，块里还能有标题和列表 ──
    if (isQuote(line)) {
      const body = [];
      while (i < lines.length && isQuote(lines[i])) {
        body.push(lines[i].replace(/^ {0,3}>[ \t]?/, ''));
        i++;
      }
      out.push('<blockquote>' + mdToHtml(body.join('\n')) + '</blockquote>');
      continue;
    }

    // ── 管道表格 ──
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = tableCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(tableCells(lines[i]));
        i++;
      }
      out.push(
        '<table><thead><tr>' + head.map((c) => '<th>' + c + '</th>').join('') + '</tr></thead>' +
        '<tbody>' + rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody>' +
        '</table>'
      );
      continue;
    }

    // ── 列表 ──
    if (listItem(line)) {
      const list = parseList(lines, i);
      out.push(list.html);
      i = list.next;
      continue;
    }

    // ── 段落：吃到空行或下一个块的起点 ──
    const parts = [];
    /** @type {boolean[]} */
    const hard = [];
    while (i < lines.length && lines[i].trim()) {
      const raw = lines[i];
      if (parts.length && (isFence(raw) || isRule(raw) || heading(raw) || isQuote(raw) || listItem(raw))) break;
      parts.push(raw.replace(/[ \t]+$/, ''));
      hard.push(/ {2,}$/.test(raw));
      i++;
    }
    if (!parts.length) { i++; continue; }
    out.push('<p>' + inline(joinParagraph(parts, hard)) + '</p>');
  }

  return out.join('\n');
}

/**
 * 拆 YAML front matter。只认几个对阅读器有意义的字段，其余原样忽略。
 * @param {string} text
 * @returns {{meta:any, body:string}}
 */
export function splitFrontMatter(text) {
  const src = String(text).replace(/\r\n?/g, '\n');
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  if (!m) return { meta: {}, body: src };

  /** @type {any} */
  const meta = {};
  for (const line of m[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (!value) continue;
    if (key === 'title') meta.title = value;
    else if (key === 'author' || key === 'creator') meta.author = value;
    else if (key === 'language' || key === 'lang') meta.language = value;
    else if (key === 'date') meta.date = value;
  }
  return { meta, body: src.slice(m[0].length) };
}

/**
 * 按标题切成章节。
 *
 * 策略：有 # 就按 # 切；没有 # 但有 ## 就按 ## 切；一个标题都没有就整篇一章。
 * 切点之前的内容（书名页、前言）单独成一章，不给标题，由调用方补。
 *
 * @param {string} text
 * @returns {Array<{title:string, text:string}>}
 */
export function splitMarkdownChapters(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');

  // 代码围栏里的 # 只是注释，不是标题
  /** @type {Array<{level:number, text:string, line:number}>} */
  const heads = [];
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        continue;
      }
      if (ch === fenceChar && len >= fenceLen && /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(line)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const h = heading(line);
    if (h) heads.push({ level: h.level, text: h.text, line: i });
  }

  let level = 0;
  if (heads.some((h) => h.level === 1)) level = 1;
  else if (heads.some((h) => h.level === 2)) level = 2;

  /** @type {Array<{title:string, text:string}>} */
  const chapters = [];
  const marks = level ? heads.filter((h) => h.level === level) : [];

  if (!marks.length) {
    const body = lines.join('\n').trim();
    if (body) chapters.push({ title: '', text: body });
    return chapters;
  }

  if (marks[0].line > 0) {
    const pre = lines.slice(0, marks[0].line).join('\n').trim();
    if (pre) chapters.push({ title: '', text: pre });
  }

  marks.forEach((h, k) => {
    const end = k + 1 < marks.length ? marks[k + 1].line : lines.length;
    chapters.push({
      title: h.text.replace(/[*`~_]/g, '').trim(),
      text: lines.slice(h.line, end).join('\n').trim(),
    });
  });

  return chapters;
}

/**
 * 文件名 → 书名。去掉扩展名和常见的"书名 - 作者"里的噪音。
 * @param {string} name
 */
export function titleFromName(name) {
  if (!name) return '';
  return name
    .replace(/^.*[\\/]/, '')
    .replace(/\.(md|markdown|mdown|mkd|txt)$/i, '')
    .replace(/[_]+/g, ' ')
    .trim();
}

/**
 * 生成一本书。
 *
 * 章节 href 用虚构的 markdown/chNNNN.xhtml：后面 worker 靠 href 取正文，
 * 沿用 EPUB 那套约定，主线程和渲染层一行都不用改。
 *
 * @param {string} text
 * @param {string} [fileName]
 * @returns {{meta:any, chapters:any[], toc:any[], pages:Map<string,string>}}
 */
export function buildMarkdownBook(text, fileName = '') {
  const { meta: fm, body } = splitFrontMatter(text);
  const parts = splitMarkdownChapters(body);
  const fallback = titleFromName(fileName) || fm.title || '未命名';

  /** @type {Map<string,string>} */
  const pages = new Map();
  /** @type {any[]} */
  const chapters = [];
  /** @type {any[]} */
  const toc = [];

  parts.forEach((part, i) => {
    const href = 'markdown/ch' + String(i + 1).padStart(4, '0') + '.xhtml';
    const label = part.title || (i === 0 ? fallback : '第 ' + (i + 1) + ' 节');
    pages.set(href, mdToHtml(part.text));
    chapters.push({ index: i, id: 'md' + i, href, mediaType: 'application/xhtml+xml' });
    toc.push({ label, chapterIndex: i, depth: 0, fragment: '' });
  });

  if (!chapters.length) chapters.push({ index: 0, id: 'md0', href: 'markdown/ch0001.xhtml', mediaType: 'application/xhtml+xml' });
  if (!pages.size) pages.set('markdown/ch0001.xhtml', '<p></p>');
  if (!toc.length) toc.push({ label: fallback, chapterIndex: 0, depth: 0, fragment: '' });

  return {
    meta: {
      title: fm.title || fallback,
      creator: fm.author || '',
      language: fm.language || 'zh-CN',
      identifier: '',
      publisher: '',
      date: fm.date || '',
      coverHref: '',
    },
    chapters,
    toc,
    pages,
  };
}
