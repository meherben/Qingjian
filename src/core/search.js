/**
 * 正文抽取与全书搜索。
 *
 * 放在 core 而不是 Worker 里，是为了能在 node 里直接跑测试——
 * 搜索的"第几次命中"这个序号，是主线程定位落点的唯一依据，
 * 一旦数错，跳转就会跑到别的段落去。这种逻辑不该只活在浏览器里。
 */

/**
 * 从 HTML 抽纯文本。
 * 不是通用 HTML 解析器，只求把正文捞出来做匹配和摘要：
 * 块级标签换行，行内标签直接拼，实体解码，脚本样式整段丢掉。
 * @param {string} html
 */
export function htmlToText(html) {
  return html
    .replace(/<(script|style|svg|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => {
      const code = Number(d);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n');
}

/**
 * 把用户输入编译成匹配器。
 * regex=true 时按正则解析（非法表达式会抛错）；wholeWord 使用 Unicode 字母数字边界。
 * 普通文本会先转义正则元字符。
 * @param {string} query
 * @param {{regex?:boolean, caseSensitive?:boolean, wholeWord?:boolean}} [opts]
 * @returns {RegExp|null}
 */
export function compileSearch(query, opts = {}) {
  const raw = String(query == null ? '' : query);
  if (!raw) return null;
  const flags = 'gu' + (opts.caseSensitive ? '' : 'i');
  const source = opts.regex ? raw : raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wrapped = opts.wholeWord
    ? '(?<![\\p{L}\\p{N}_])(?:' + source + ')(?![\\p{L}\\p{N}_])'
    : source;
  return new RegExp(wrapped, flags);
}

/**
 * 在一段文本里找出所有命中，返回位置和长度。
 * Worker 与主线程共用同一份实现，保证"本章第几次命中"的序号严格一致。
 * @param {string} text
 * @param {string} query
 * @param {{regex?:boolean, caseSensitive?:boolean, wholeWord?:boolean}} [opts]
 * @returns {Array<{index:number, length:number}>}
 */
export function findMatches(text, query, opts = {}) {
  const src = String(text || '');
  let re;
  try { re = compileSearch(query, opts); } catch { return []; }
  if (!re) return [];
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    if (!m[0].length) { re.lastIndex++; if (re.lastIndex > src.length) break; continue; }
    out.push({ index: m.index, length: m[0].length });
    if (out.length >= 5000) break;
  }
  return out;
}

/**
 * 全书搜索。
 *
 * @param {object} opts
 * @param {Array<{index:number}>} opts.chapters 按阅读顺序
 * @param {(index:number)=>Promise<string>} opts.getText 取某章纯文本
 * @param {string} opts.query
 * @param {number} [opts.limit]
 * @param {boolean} [opts.regex]
 * @param {boolean} [opts.caseSensitive]
 * @param {boolean} [opts.wholeWord]
 * @param {number|null} [opts.scope] 限定章节序号；null/undefined = 全书
 * @returns {Promise<Array<{chapter:number, ordinal:number, before:string, match:string, after:string}>>}
 */
export async function searchChapters({ chapters, getText, query, limit = 300, regex = false, caseSensitive = false, wholeWord = false, scope = null }) {
  const q = String(query || '').trim();
  if (!q) return [];
  const matchOpts = { regex, caseSensitive, wholeWord };
  // 先编译一次，非法正则在解压任何章节之前就报错
  compileSearch(q, matchOpts);

  const hits = [];
  for (const ch of chapters) {
    if (hits.length >= limit) break;
    if (scope != null && ch.index !== scope) continue;

    let text;
    try {
      text = await getText(ch.index);
    } catch {
      continue; // 单章解压失败不该让整次搜索失败
    }

    const found = findMatches(text, q, matchOpts);
    for (let ordinal = 0; ordinal < found.length; ordinal++) {
      if (hits.length >= limit) break;
      const m = found[ordinal];
      const at = m.index;
      const len = m.length;
      hits.push({
        chapter: ch.index,
        ordinal,
        before: text.slice(Math.max(0, at - 32), at).replace(/\n/g, ' '),
        match: text.slice(at, at + len),
        after: text.slice(at + len, at + len + 48).replace(/\n/g, ' '),
      });
    }
  }

  return hits;
}
