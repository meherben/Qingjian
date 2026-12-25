/**
 * 离线音频导入：把「转音频」导出的整本 ZIP，或单章 WAV + JSON
 * 解析并写入离线音频库。
 *
 * 追求效率：整包读进内存直接解析（不流式），时间戳与音频一次性入库。
 */

import { openZip } from '../../../core/zip.js';
import { normalizeWords } from '../word-timing.js';
import {
  getOfflineBook,
  putOfflineBook,
  putOfflineChapter,
  offlineChapterKey,
} from './store.js';

function audioMime(name) {
  if (/\.wav$/i.test(name)) return 'audio/wav';
  if (/\.mp3$/i.test(name)) return 'audio/mpeg';
  if (/\.m4a$/i.test(name)) return 'audio/mp4';
  return 'application/octet-stream';
}

const normTitle = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

function baseName(path) {
  const s = String(path || '').replace(/\\/g, '/');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function stripExt(name) {
  return baseName(name).replace(/\.[^.]+$/, '');
}

/** audio/001-xxx.mp3 → timestamps/001-xxx.json */
function deriveTimestampsName(audioPath) {
  return 'timestamps/' + stripExt(audioPath) + '.json';
}

/** timestamps/001-xxx.json → audio/001-xxx.mp3 */
function deriveAudioName(tsPath) {
  return 'audio/' + stripExt(tsPath) + '.mp3';
}

/** 统一成播放器友好的句级时间戳（丢弃无时间的坏条目，顺序按 startMs 排） */
export function normalizeSentences(raw) {
  const out = [];
  for (const s of Array.isArray(raw) ? raw : []) {
    if (!s) continue;
    const startMs = Number(s.startMs);
    const endMs = Number(s.endMs);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const a = Math.max(0, Math.round(startMs));
    const b = Math.max(a + 1, Math.round(endMs));
    const text = String(s.text == null ? '' : s.text);
    const sentence = {
      index: out.length,
      block: Number(s.block) || 0,
      start: Number(s.start) || 0,
      end: Number(s.end) || 0,
      startMs: a,
      endMs: b,
      text,
    };
    const words = normalizeWords(s.words, sentence);
    if (words.length) sentence.words = words;
    out.push(sentence);
  }
  out.sort((x, y) => x.startMs - y.startMs);
  for (let i = 0; i < out.length; i++) out[i].index = i;
  return out;
}

function mismatchError(title) {
  const err = new Error('音频包属于《' + (title || '未知书籍') + '》，与当前打开的书不一致');
  err.code = 'BOOK_MISMATCH';
  err.bookTitle = title || '';
  return err;
}

/** 书籍身份是否对得上：id 优先，其次书名（改名后仍能自动关联） */
function checkBookIdentity(info, target) {
  if (!info) return true;
  const zid = String(info.id || '').trim();
  const zt = normTitle(info.title);
  const tt = normTitle(target.title);
  if (zid && zid === target.bookId) return true;
  if (zt && tt && zt === tt) return true;
  return false;
}

/**
 * 逐章写入：覆盖同章旧文件，同步更新书籍概要。
 * @param {string} bookId
 * @param {Array<any>} records 待写入的章节记录
 * @param {{title?:string, creator?:string, provider?:any, tts?:any, exportedAt?:string, audioFormat?:string}} meta
 */
async function commitChapters(bookId, records, meta = {}) {
  if (!records.length) throw new Error('没有可导入的章节');
  const existing = await getOfflineBook(bookId).catch(() => null);
  const bookRec = existing || {
    bookId,
    title: meta.title || '',
    creator: meta.creator || '',
    chapters: [],
    totalBytes: 0,
  };
  const chMap = new Map((bookRec.chapters || []).map((c) => [c.index, c]));
  let bytesDelta = 0;
  for (const rec of records) {
    await putOfflineChapter(rec);
    const old = chMap.get(rec.chapterIndex);
    const oldBytes = old ? Number(old.bytes) || 0 : 0;
    bytesDelta += (Number(rec.bytes) || 0) - oldBytes;
    chMap.set(rec.chapterIndex, {
      index: rec.chapterIndex,
      title: rec.title,
      audioName: rec.audioName,
      durationMs: rec.durationMs,
      sentenceCount: rec.sentenceCount,
      bytes: Number(rec.bytes) || 0,
    });
  }
  bookRec.chapters = Array.from(chMap.values()).sort((a, b) => a.index - b.index);
  bookRec.totalBytes = Math.max(0, (Number(bookRec.totalBytes) || 0) + bytesDelta);
  if (meta.title && !bookRec.title) bookRec.title = meta.title;
  if (meta.creator && !bookRec.creator) bookRec.creator = meta.creator;
  if (meta.provider) bookRec.provider = meta.provider;
  if (meta.tts) bookRec.tts = meta.tts;
  if (meta.exportedAt) bookRec.exportedAt = meta.exportedAt;
  if (meta.audioFormat) bookRec.audioFormat = meta.audioFormat;
  bookRec.importedAt = Date.now();
  bookRec.updatedAt = Date.now();
  await putOfflineBook(bookRec);
  return bookRec;
}

/**
 * 导入整本导出的 ZIP（book.json + audio/* + timestamps/*）。
 * @param {File|Blob} file
 * @param {{bookId:string, title:string, creator?:string}} target 当前打开的书
 * @param {{allowMismatch?:boolean}} [opt]
 * @returns {Promise<{imported:number, skipped:Array<{index:number,reason:string}>, bookTitle:string}>}
 */
export async function importZipFile(file, target, { allowMismatch = false } = {}) {
  if (!file) throw new Error('没有选择文件');
  const buf = await file.arrayBuffer();
  let zip;
  try {
    zip = await openZip(buf);
  } catch (err) {
    throw new Error('ZIP 解析失败：' + String((err && err.message) || err));
  }

  let bookJson = null;
  if (zip.has('book.json')) {
    const text = await zip.readText('book.json');
    try {
      bookJson = JSON.parse(text);
    } catch {
      throw new Error('book.json 不是有效的 JSON');
    }
    if (!bookJson || !String(bookJson.format || '').startsWith('qingjian-audiobook')) {
      throw new Error('book.json 不是青简导出的有声书索引');
    }
  }

  const bookInfo = (bookJson && bookJson.book) || null;
  if (bookJson && !allowMismatch && !checkBookIdentity(bookInfo, target)) {
    throw mismatchError(bookInfo && bookInfo.title);
  }

  /** @type {Array<{index:number,title:string,audio:string,timestamps:string,durationMs:number}>} */
  let chapters = [];
  if (bookJson && Array.isArray(bookJson.chapters)) {
    chapters = bookJson.chapters.map((c) => ({
      index: Number(c.index),
      title: String(c.title || ''),
      audio: String(c.audio || ''),
      timestamps: String(c.timestamps || ''),
      durationMs: Number(c.durationMs) || 0,
    }));
  } else {
    // 没有 book.json（用户只挑了文件夹里的 timestamps 和 audio）：扫描时间戳文件自己拼
    const names = zip.names();
    const tsNames = names.filter((n) => /^timestamps\/[^/]+\.json$/i.test(n)).sort();
    for (const tn of tsNames) {
      try {
        const ts = JSON.parse(await zip.readText(tn));
        const idx = Number(ts.chapterIndex);
        if (!Number.isInteger(idx)) continue;
        let audio = String(ts.audio || '');
        if (!audio || !zip.has(audio)) {
          const alt = deriveAudioName(tn);
          audio = zip.has(alt) ? alt : alt.replace(/\.mp3$/i, '.wav');
        }
        chapters.push({
          index: idx,
          title: String(ts.title || ''),
          audio,
          timestamps: tn,
          durationMs: Number(ts.durationMs) || 0,
        });
      } catch { /* 坏文件跳过 */ }
    }
    chapters.sort((a, b) => a.index - b.index);
  }

  if (!chapters.length) throw new Error('ZIP 里没有找到任何章节');

  const records = [];
  const skipped = [];
  for (const ch of chapters) {
    const idx = ch.index;
    if (!Number.isInteger(idx) || idx < 0) {
      skipped.push({ index: -1, reason: '章节序号无效' });
      continue;
    }
    const tsName = ch.timestamps || deriveTimestampsName(ch.audio);
    const audioName = ch.audio || deriveAudioName(tsName);
    if (!zip.has(audioName) || !zip.has(tsName)) {
      skipped.push({ index: idx, reason: '缺少音频或时间戳文件' });
      continue;
    }
    try {
      const ts = JSON.parse(await zip.readText(tsName));
      const sentences = normalizeSentences(ts.sentences);
      if (!sentences.length) {
        skipped.push({ index: idx, reason: '时间戳没有句子' });
        continue;
      }
      const bytes = await zip.read(audioName);
      const blob = new Blob([bytes], { type: audioMime(audioName) });
      const durationMs = Number(ts.durationMs) || ch.durationMs || sentences[sentences.length - 1].endMs;
      const title = String(ch.title || ts.title || ('第 ' + (idx + 1) + ' 章'));
      const hasWords = sentences.some((s) => Array.isArray(s.words) && s.words.length > 0);
      records.push({
        id: offlineChapterKey(target.bookId, idx),
        bookId: target.bookId,
        chapterIndex: idx,
        title,
        audioName,
        durationMs,
        sentenceCount: sentences.length,
        bytes: blob.size,
        importedAt: Date.now(),
        blob,
        timestamps: {
          format: 'qingjian-audiobook-chapter',
          version: Number(ts.version) || 1,
          wordTiming: ts.wordTiming || (hasWords ? 'provider' : 'none'),
          chapterIndex: idx,
          title,
          audio: audioName,
          durationMs,
          sentenceCount: sentences.length,
          sentences,
        },
      });
    } catch (err) {
      skipped.push({ index: idx, reason: String((err && err.message) || err) });
    }
  }

  const provider = bookJson && bookJson.provider
    ? { id: String(bookJson.provider.id || ''), label: String(bookJson.provider.label || ''), voice: String(bookJson.provider.voice || '') }
    : null;
  const tts = bookJson && bookJson.tts
    ? { rate: Number(bookJson.tts.rate) || 0, volume: bookJson.tts.volume == null ? 1 : Number(bookJson.tts.volume), pitch: Number(bookJson.tts.pitch) || 0 }
    : null;

  await commitChapters(target.bookId, records, {
    title: (bookInfo && bookInfo.title) || target.title || '',
    creator: (bookInfo && bookInfo.creator) || target.creator || '',
    provider: provider || (records.length && !bookJson ? { id: '', label: '导出音频', voice: '' } : null),
    tts: tts || (records.length && !bookJson ? { rate: 0, volume: 1, pitch: 0 } : null),
    exportedAt: (bookJson && bookJson.exportedAt) || '',
    audioFormat: (bookJson && bookJson.audioFormat) || 'mp3',
  });

  return { imported: records.length, skipped, bookTitle: (bookInfo && bookInfo.title) || '' };
}

/** 在选中的一批文件里找与某个 json 配对的音频 */
function findAudioFor(jsonFile, json, audiosByName) {
  const wanted = [];
  if (json && json.audio) wanted.push(baseName(json.audio).toLowerCase());
  const stem = stripExt(jsonFile.name).toLowerCase();
  wanted.push(stem + '.wav', stem + '.mp3');
  const audioField = json && json.chapter && json.chapter.audio;
  if (audioField) wanted.push(baseName(audioField).toLowerCase());
  for (const w of wanted) {
    const hit = audiosByName.get(w);
    if (hit) return hit;
  }
  return null;
}

/**
 * 导入单章 WAV + JSON（可一次选多对）。
 * @param {FileList|File[]} files
 * @param {{bookId:string, title:string, creator?:string}} target
 * @param {{allowMismatch?:boolean}} [opt]
 */
export async function importChapterFiles(files, target, { allowMismatch = false } = {}) {
  const list = Array.from(files || []);
  const jsons = list.filter((f) => /\.json$/i.test(f.name));
  const audios = list.filter((f) => /\.(wav|mp3)$/i.test(f.name));
  if (!jsons.length) throw new Error('请一起选择章节的 .json 时间戳文件');
  if (!audios.length) throw new Error('请同时选择与 .json 配对的 .wav 或 .mp3 音频文件');
  const audiosByName = new Map(audios.map((f) => [f.name.toLowerCase(), f]));

  const records = [];
  const skipped = [];
  let bookInfo = null;
  let metaVoice = null;
  let metaRate = 0;
  let metaVolume = 1;
  let metaPitch = 0;

  for (const jf of jsons) {
    try {
      const json = JSON.parse(await jf.text());
      if (!Array.isArray(json.sentences) || !json.sentences.length) {
        skipped.push({ name: jf.name, reason: '缺少 sentences' });
        continue;
      }
      const idxRaw = json.chapter && json.chapter.index != null ? json.chapter.index : json.chapterIndex;
      const idx = Number(idxRaw);
      if (!Number.isInteger(idx) || idx < 0) {
        skipped.push({ name: jf.name, reason: '缺少章节序号' });
        continue;
      }
      if (json.book && !allowMismatch && !checkBookIdentity(json.book, target)) {
        throw mismatchError(json.book.title);
      }
      const audioFile = findAudioFor(jf, json, audiosByName);
      if (!audioFile) {
        skipped.push({ name: jf.name, reason: '找不到同名 .wav / .mp3 音频' });
        continue;
      }
      const sentences = normalizeSentences(json.sentences);
      if (!sentences.length) {
        skipped.push({ name: jf.name, reason: '时间戳没有句子' });
        continue;
      }
      const bytesBuf = await audioFile.arrayBuffer();
      const blob = new Blob([bytesBuf], { type: audioMime(audioFile.name) });
      const durationMs = Number(json.durationMs) || sentences[sentences.length - 1].endMs;
      const title = String((json.chapter && json.chapter.title) || json.title || ('第 ' + (idx + 1) + ' 章'));
      const hasWords = sentences.some((s) => Array.isArray(s.words) && s.words.length > 0);
      records.push({
        id: offlineChapterKey(target.bookId, idx),
        bookId: target.bookId,
        chapterIndex: idx,
        title,
        audioName: audioFile.name,
        durationMs,
        sentenceCount: sentences.length,
        bytes: blob.size,
        importedAt: Date.now(),
        blob,
        timestamps: {
          format: 'qingjian-audiobook-chapter',
          version: Number(json.version) || 1,
          wordTiming: json.wordTiming || (hasWords ? 'provider' : 'none'),
          chapterIndex: idx,
          title,
          audio: audioFile.name,
          durationMs,
          sentenceCount: sentences.length,
          sentences,
        },
      });
      if (!bookInfo && json.book) bookInfo = json.book;
      if (metaVoice == null && json.voice != null) metaVoice = String(json.voice);
      if (json.rate != null) metaRate = Number(json.rate) || 0;
      if (json.volume != null) metaVolume = json.volume == null ? 1 : Number(json.volume);
      if (json.pitch != null) metaPitch = Number(json.pitch) || 0;
    } catch (err) {
      if (err && err.code === 'BOOK_MISMATCH') throw err;
      skipped.push({ name: jf.name, reason: String((err && err.message) || err) });
    }
  }

  if (!records.length) {
    const why = skipped.length ? '：' + skipped[0].reason : '';
    throw new Error('没有导入任何章节' + why);
  }

  const existing = await getOfflineBook(target.bookId).catch(() => null);
  const provider = {
    id: (existing && existing.provider && existing.provider.id) || '',
    label: (existing && existing.provider && existing.provider.label) || '导出音频',
    voice: metaVoice || (existing && existing.provider && existing.provider.voice) || '',
  };
  await commitChapters(target.bookId, records, {
    title: (bookInfo && bookInfo.title) || target.title || '',
    creator: (bookInfo && bookInfo.creator) || target.creator || '',
    provider,
    tts: { rate: metaRate, volume: metaVolume, pitch: metaPitch },
    audioFormat: /\.wav$/i.test(records[0].audioName) ? 'wav' : 'mp3',
  });

  return { imported: records.length, skipped, bookTitle: (bookInfo && bookInfo.title) || '' };
}