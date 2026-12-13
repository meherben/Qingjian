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
 * 全书搜索。
 *
 * @param {object} opts
 * @param {Array<{index:number}>} opts.chapters 按阅读顺序
 * @param {(index:number)=>Promise<string>} opts.getText 取某章纯文本
 * @param {string} opts.query
 * @param {number} [opts.limit]
 * @returns {Promise<Array<{chapter:number, ordinal:number, before:string, match:string, after:string}>>}
 */
export async function searchChapters({ chapters, getText, query, limit = 300 }) {
  const q = String(query || '').trim();
  if (!q) return [];
  const needle = q.toLowerCase();

  const hits = [];
  for (const ch of chapters) {
    if (hits.length >= limit) break;

    let text;
    try {
      text = await getText(ch.index);
    } catch {
      continue; // 单章解压失败不该让整次搜索失败
    }

    const hay = text.toLowerCase();
    let from = 0;
    let ordinal = 0;

    for (;;) {
      if (hits.length >= limit) break;
      const at = hay.indexOf(needle, from);
      if (at < 0) break;

      hits.push({
        chapter: ch.index,
        ordinal,
        before: text.slice(Math.max(0, at - 32), at).replace(/\n/g, ' '),
        match: text.slice(at, at + q.length),
        after: text.slice(at + q.length, at + q.length + 48).replace(/\n/g, ' '),
      });

      ordinal++;
      from = at + Math.max(1, q.length);
    }
  }

  return hits;
}
