/**
 * 有声书归档：安全文件命名、章节标题、book.json 与章节时间戳 JSON 生成。
 */

/**
 * 清理章节/书名中的非法文件名字符。
 * @param {string} input
 * @param {string} [fallback]
 */
export function sanitizeFilePart(input, fallback = '未命名') {
  const cleaned = String(input || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 48)
    .trim();
  return cleaned || fallback;
}

/**
 * 章节标题：优先目录项 label，其次“第 N 章”。
 * @param {any} book
 * @param {number} index
 */
export function getChapterTitle(book, index) {
  const toc = Array.isArray(book && book.toc) ? book.toc : [];
  const entry = toc.find((t) => t && Number(t.chapterIndex) === index);
  const raw = entry && entry.label ? String(entry.label) : ('第 ' + (index + 1) + ' 章');
  return raw.replace(/\s+/g, ' ').trim() || ('第 ' + (index + 1) + ' 章');
}

/** 文件名前缀：001-章节名 */
export function chapterBaseName(index, title) {
  return String(index + 1).padStart(3, '0') + '-' + sanitizeFilePart(title, '第' + (index + 1) + '章');
}

/** 章节时间戳 JSON */
export function buildChapterJson(record) {
  return {
    format: 'qingjian-audiobook-chapter',
    version: 2,
    wordTiming: record.wordTiming || 'none',
    chapterIndex: record.chapterIndex,
    title: record.title,
    audio: record.audioName,
    durationMs: record.durationMs,
    sentenceCount: record.sentenceCount,
    sentences: record.sentences || [],
  };
}

/** 整本书总索引 book.json */
export function buildBookJson({ book, config, providerLabel, chapters, warnings, exportedAt }) {
  const meta = (book && book.meta) || {};
  const totalDurationMs = chapters.reduce((sum, ch) => sum + (Number(ch.durationMs) || 0), 0);
  const wordTiming = chapters.some((ch) => ch && ch.wordTiming === 'provider') ? 'provider' : 'none';
  return {
    format: 'qingjian-audiobook',
    version: 2,
    wordTiming,
    exporter: 'Qingjian',
    exportedAt,
    book: {
      id: (book && book.id) || '',
      title: meta.title || '',
      creator: meta.creator || '',
      language: meta.language || '',
    },
    provider: {
      id: config.provider,
      label: providerLabel,
      voice: config.voice,
    },
    tts: {
      rate: config.rate,
      volume: config.volume,
      pitch: config.pitch,
    },
    audioFormat: 'mp3',
    totalDurationMs,
    chapters: chapters.map((ch) => ({
      index: ch.chapterIndex,
      title: ch.title,
      audio: ch.audioName,
      timestamps: ch.timestampsName,
      durationMs: ch.durationMs,
      sentenceCount: ch.sentenceCount,
    })),
    warnings: Array.isArray(warnings) ? warnings : [],
  };
}