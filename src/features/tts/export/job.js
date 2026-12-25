/**
 * 整本音频导出执行引擎（严格模式：任何一句失败都不跳过）。
 * 按章节逐句合成 → 单句即写分片 → 章节完成合并 MP3 与时间戳 → 最后生成 JSON 与 ZIP。
 * 单句或章节失败时停止任务并保留已合成分片，点击继续即可从失败处重试。
 * 纯标点/符号句由 provider 基类生成静音占位，不会走到失败分支。
 * UI 交互不在这里处理，只通过 hooks 回报进度、日志和下载动作。
 */
import { buildQueue } from '../queue.js';
import { PROVIDERS } from '../providers/index.js';
import { concatMp3, mp3DurationMs } from './mp3.js';
import { zipStore } from './zip.js';
import {
  buildBookJson,
  buildChapterJson,
  chapterBaseName,
  getChapterTitle,
  sanitizeFilePart,
} from './archive.js';
import {
  deleteChunk,
  listChapters,
  listChunks,
  saveChapter,
  saveChunk,
  saveTask,
} from './task-store.js';
import { EXPORT_FORMAT_VERSION, EXPORT_PROVIDERS, providerFullLabel } from './config.js';
import { wordsFromBoundaries, normalizeWords } from '../word-timing.js';

/** 单句最多尝试 6 次（首次 + 5 次重试），仍失败则停止任务而不跳过 */
export const MAX_ATTEMPTS = 6;
const RETRY_DELAYS = [500, 1000, 2000, 3000, 5000];
const SAVE_EVERY_CHUNKS = 5;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function errorText(err) {
  if (err && err.message) return String(err.message);
  return String(err || '未知错误');
}

function shouldReconnect(message) {
  return /空音频|连接|断开|超时|网络|fetch|failed|timeout|closed|reset|403|429|5\d\d/i.test(String(message || ''));
}

function normalizeChapterIndexes(list, count) {
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const index = Number(raw);
    if (Number.isInteger(index) && index >= 0 && index < count) seen.add(index);
  }
  return [...seen].sort((a, b) => a - b);
}

/** 任务对象持久化：更新内存字段并写回 exportTasks */
function createTaskPersister(task) {
  return async (patch = {}) => {
    Object.assign(task, patch, { updatedAt: Date.now() });
    try {
      await saveTask(task);
    } catch (err) {
      console.warn('[export] 保存任务进度失败', err);
    }
  };
}

/** 进度追踪器：负责章节计数、句子计数与百分比换算 */
function createTracker({ book, chapterIdxs, chapterMap, emit, startedAt }) {
  return {
    chapterIndex: chapterIdxs[0],
    title: getChapterTitle(book, chapterIdxs[0]),
    pos: 0,
    done: 0,
    total: 0,
    setChapter(idx, pos) {
      this.chapterIndex = idx;
      this.title = getChapterTitle(book, idx);
      this.pos = pos;
      this.done = 0;
      this.total = 0;
    },
    setTotal(total) {
      this.total = Math.max(0, Number(total) || 0);
    },
    setDone(done) {
      this.done = Math.max(0, Math.min(this.total, Number(done) || 0));
    },
    report(phase, detail = '') {
      const doneChapters = chapterIdxs.filter((i) => chapterMap.has(i)).length;
      const frac = this.total > 0 ? Math.min(1, this.done / this.total) : 0;
      const percent = chapterIdxs.length
        ? Math.min(100, ((doneChapters + frac) / chapterIdxs.length) * 100)
        : 0;
      emit({
        phase,
        detail,
        percent,
        chapterPos: this.pos + 1,
        chapterTotal: chapterIdxs.length,
        chapterIndex: this.chapterIndex,
        chapterTitle: this.title,
        sentenceDone: this.done,
        sentenceTotal: this.total,
        elapsedMs: Date.now() - startedAt,
      });
    },
  };
}

/** 用临时 ChapterView 解析一章并切分为待朗读句子；结束后立即释放 */
async function loadChapterQueue(ctx, chapterIndex, skipNotes) {
  let cv = null;
  try {
    cv = await ctx.view.loadChapterForExport(chapterIndex);
    if (!cv) throw new Error('章节视图不可用');
    return buildQueue(cv, { skipNotes });
  } finally {
    if (cv) {
      try { cv.destroy(); } catch { /* noop */ }
    }
  }
}

/** 读取某章已保存的分句分片，只接受文本与当前句子完全一致的分片 */
async function loadResumeChunks(bookId, chapterIndex, queue) {
  const all = await listChunks(bookId).catch(() => []);
  const map = new Map();
  for (const chunk of all) {
    if (chunk.chapterIndex !== chapterIndex) continue;
    const item = queue[chunk.sentenceIndex];
    if (item && chunk.meta && chunk.meta.text === item.text
      && chunk.meta.formatVersion === EXPORT_FORMAT_VERSION) {
      map.set(chunk.sentenceIndex, chunk);
    }
  }
  return map;
}

/**
 * 并行处理一章内的所有未完成句子。
 * 任何一句在重试耗尽后仍失败，立即设置 fatalError 终止本章；
 * 已合成的分片保留在 IndexedDB，续传时会跳过已完成句子并重试失败句。
 */
async function runChapterWorkers({
  bookId,
  chapterIndex,
  queue,
  chunksMap,
  provider,
  opts,
  control,
  tracker,
  concurrency,
  persist,
  log,
  report,
}) {
  let cursor = 0;
  let fatalError = null;
  let lastSavedCount = chunksMap.size;

  const takeNext = () => {
    while (cursor < queue.length) {
      const index = cursor++;
      if (!chunksMap.has(index)) return index;
    }
    return -1;
  };

  const synthesizeOne = async (sentenceIndex, item) => {
    let lastErr = null;
    const label = '第 ' + (chapterIndex + 1) + ' 章第 ' + (sentenceIndex + 1) + ' 句';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (control.paused || control.cancelled) return 'stopped';
      try {
        const res = await provider.synthesize(item.text, opts);
        if (control.cancelled) return 'stopped';
        if (!res || !res.blob || !res.blob.size) throw new Error('朗读服务返回空音频');
        const durationMs = await mp3DurationMs(res.blob);
        const words = wordsFromBoundaries(res.boundaries, item.text, durationMs);
        const record = {
          id: bookId + ':' + chapterIndex + ':' + sentenceIndex,
          bookId,
          chapterIndex,
          sentenceIndex,
          version: EXPORT_FORMAT_VERSION,
          meta: {
            index: sentenceIndex,
            block: item.block,
            start: item.start,
            end: item.end,
            text: item.text,
            durationMs,
            formatVersion: EXPORT_FORMAT_VERSION,
            wordTiming: words.length ? 'provider' : 'none',
            words,
          },
          blob: res.blob,
        };
        await saveChunk(record);
        chunksMap.set(sentenceIndex, record);
        return 'ok';
      } catch (err) {
        lastErr = err;
        if (err && err.fatal) {
          fatalError = new Error(label + '：' + errorText(err));
          fatalError.fatal = true;
          return 'fatal';
        }
        if (control.paused || control.cancelled) return 'stopped';
        if (attempt < MAX_ATTEMPTS) {
          const msg = errorText(err);
          log(label + '合成失败，正在重试（' + attempt + '/' + MAX_ATTEMPTS + '）：' + msg);
          report(
            '本句重试中…',
            label + '（第 ' + attempt + ' / ' + MAX_ATTEMPTS + ' 次失败）：' + msg,
          );
          if (shouldReconnect(msg) && typeof provider.reconnect === 'function') {
            try { await provider.reconnect(); } catch { /* 下一次尝试会再次连接 */ }
          }
          await sleep(RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)]);
        }
      }
    }
    if (control.paused || control.cancelled) return 'stopped';
    if (!fatalError) {
      fatalError = new Error(
        label + '合成失败：' + errorText(lastErr)
          + '（已停止并保留进度，点击「继续」重试）',
      );
    }
    return 'fatal';
  };

  const worker = async () => {
    while (!control.paused && !control.cancelled && !fatalError) {
      const sentenceIndex = takeNext();
      if (sentenceIndex < 0) return;
      const outcome = await synthesizeOne(sentenceIndex, queue[sentenceIndex]);
      if (outcome === 'stopped' || outcome === 'fatal') return;
      if (outcome === 'ok') {
        tracker.setDone(chunksMap.size);
        report(
          '转换中',
          '第 ' + (tracker.pos + 1) + ' / ' + tracker.chapterTotal + ' 章 · '
            + '第 ' + chunksMap.size + ' / ' + queue.length + ' 句',
        );
        if (chunksMap.size - lastSavedCount >= SAVE_EVERY_CHUNKS) {
          lastSavedCount = chunksMap.size;
          await persist({
            progress: {
              chapterIndex,
              sentenceDone: chunksMap.size,
              sentenceTotal: queue.length,
            },
          });
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return fatalError;
}

/** 合并一章：拼接 MP3、连续计算时间戳、保存章节并清理该章分片 */
async function assembleChapter({ bookId, chapterIndex, title, chunksMap }) {
  const ordered = [...chunksMap.values()].sort((a, b) => a.sentenceIndex - b.sentenceIndex);
  const blob = await concatMp3(ordered.map((c) => c.blob));
  let cursorMs = 0;
  let anyWords = false;
  const sentences = ordered.map((chunk, index) => {
    const durationMs = Math.max(1, Math.round(Number(chunk.meta && chunk.meta.durationMs) || 0));
    const sentenceStart = cursorMs;
    const sentenceEnd = cursorMs + durationMs;
    const text = String(chunk.meta && chunk.meta.text != null ? chunk.meta.text : '');
    const shifted = (Array.isArray(chunk.meta && chunk.meta.words) ? chunk.meta.words : []).map((w) => ({
      ...w,
      startMs: sentenceStart + (Number(w.startMs) || 0),
      endMs: sentenceStart + (Number(w.endMs) || 0),
    }));
    const words = normalizeWords(shifted, { startMs: sentenceStart, endMs: sentenceEnd, text });
    if (words.length) anyWords = true;
    const sentence = {
      index,
      block: chunk.meta.block,
      start: chunk.meta.start,
      end: chunk.meta.end,
      startMs: sentenceStart,
      endMs: sentenceEnd,
      text,
      words,
    };
    cursorMs = sentenceEnd;
    return sentence;
  });
  const baseName = chapterBaseName(chapterIndex, title);
  const record = {
    id: bookId + ':' + chapterIndex,
    bookId,
    chapterIndex,
    title,
    audioName: 'audio/' + baseName + '.mp3',
    timestampsName: 'timestamps/' + baseName + '.json',
    durationMs: cursorMs,
    sentenceCount: sentences.length,
    wordTiming: anyWords ? 'provider' : 'none',
    sentences,
    blob,
    version: EXPORT_FORMAT_VERSION,
    updatedAt: Date.now(),
  };
  await saveChapter(record);

  // 清理该章所有分片（包括文本已变化、未参与合并的旧分片）
  const allChunks = await listChunks(bookId).catch(() => []);
  await Promise.all(
    allChunks
      .filter((c) => c.chapterIndex === chapterIndex)
      .map((c) => deleteChunk(c.id).catch(() => {})),
  );
  return record;
}

/** 打包 ZIP 并触发下载，返回 ZIP 文件名 */
async function packageArchive({ ctx, book, config, chapters, warnings, tracker, report, log, hooks, startedAt }) {
  report('正在生成 JSON 与 ZIP…', '共 ' + chapters.length + ' 章');
  const exportedAt = new Date().toISOString();
  const bookJson = buildBookJson({
    book,
    config,
    providerLabel: providerFullLabel(config.provider),
    chapters,
    warnings,
    exportedAt,
  });
  const entries = [{ name: 'book.json', data: JSON.stringify(bookJson, null, 2) }];
  for (const chapter of chapters) {
    entries.push({ name: chapter.audioName, data: chapter.blob });
    entries.push({
      name: chapter.timestampsName,
      data: JSON.stringify(buildChapterJson(chapter), null, 2),
    });
  }
  const zipBlob = await zipStore(entries);
  const title = (book && book.meta && book.meta.title) || 'book';
  const zipName = sanitizeFilePart(title, 'book') + '-有声书.zip';
  log('正在触发浏览器下载：' + zipName);
  if (typeof hooks.download === 'function') {
    try {
      hooks.download(zipName, zipBlob);
    } catch (err) {
      log('下载触发失败：' + errorText(err));
    }
  }
  return { zipBlob, zipName };
}

/**
 * 执行整本/多章导出任务（严格模式：不跳过任何句子或章节）。
 * @param {object} params
 * @param {any} params.ctx 阅读器上下文（book / api / settings / view）
 * @param {any} params.task 任务对象（config / errors 等）
 * @param {{paused:boolean, cancelled:boolean}} params.control 暂停/取消控制标志
 * @param {{progress?:Function, log?:Function, download?:Function}} [params.hooks]
 * @returns {Promise<{status:'done'|'error'|'paused'|'cancelled', error?:string, zipName?:string, zipBlob?:Blob, chapters?:any[]}>}
 */
export async function runExportJob({ ctx, task, control, hooks = {} }) {
  const bookId = ctx.book.id;
  const book = ctx.book;
  const config = task.config || {};
  const log = (text) => { if (typeof hooks.log === 'function') hooks.log(String(text)); };
  const emit = (info) => { if (typeof hooks.progress === 'function') hooks.progress(info); };
  const persist = createTaskPersister(task);

  let provider = null;
  try {
    if (!EXPORT_PROVIDERS.includes(config.provider)) {
      throw new Error('不支持的语音服务商：' + config.provider);
    }
    const def = PROVIDERS[config.provider];
    if (!def) throw new Error('语音服务商不可用：' + config.provider);

    const totalChapters = Number(ctx.book.chapters && ctx.book.chapters.length)
      || Number(ctx.book.meta && ctx.book.meta.chapterCount)
      || 0;
    const chapterIdxs = normalizeChapterIndexes(config.chapters, totalChapters);
    if (!chapterIdxs.length) return { status: 'error', error: '没有可导出的章节，请检查章节选择。' };

    const opts = {
      voice: config.voice || def.defaultVoice || '',
      rate: Number(config.rate) || 0,
      volume: config.volume == null ? 1 : Number(config.volume),
      pitch: Number(config.pitch) || 0,
    };
    const concurrency = config.provider === 'edge' ? 1 : 2;
    const skipNotes = config.skipNotes !== false;

    // 新格式任务不再产生跳过告警；旧任务由控制器在初始化时清理
    task.version = EXPORT_FORMAT_VERSION;
    task.errors = [];
    log('正在初始化 ' + providerFullLabel(config.provider) + ' 语音服务…');
    emit({ phase: '正在初始化语音服务…', detail: '校验凭证与音色配置', percent: 0 });

    provider = def.create({ cache: ctx.ttsCache || null, getSettings: () => ctx.settings.get() });
    await provider.init();

    const existing = await listChapters(bookId).catch(() => []);
    // 只复用当前格式版本保存的章节，避免旧版带缺失句子的成品被误认为已完成
    const chapterMap = new Map(
      existing
        .filter((record) => record.version === EXPORT_FORMAT_VERSION)
        .filter((record) => chapterIdxs.includes(record.chapterIndex))
        .map((record) => [record.chapterIndex, record]),
    );
    await persist({ status: 'running', error: '', doneChapters: chapterMap.size, version: EXPORT_FORMAT_VERSION });

    const startedAt = Date.now();
    const tracker = createTracker({ book, chapterIdxs, chapterMap, emit, startedAt });
    const report = (phase, detail) => tracker.report(phase, detail);

    for (let pos = 0; pos < chapterIdxs.length; pos++) {
      if (control.cancelled) return { status: 'cancelled' };
      if (control.paused) {
        await persist({
          status: 'paused',
          progress: {
            chapterIndex: tracker.chapterIndex,
            sentenceDone: tracker.done,
            sentenceTotal: tracker.total,
          },
        });
        return { status: 'paused' };
      }

      const chapterIndex = chapterIdxs[pos];
      const title = getChapterTitle(book, chapterIndex);
      tracker.setChapter(chapterIndex, pos);

      const completed = chapterMap.get(chapterIndex);
      if (completed) {
        tracker.setTotal(completed.sentenceCount || 0);
        tracker.setDone(tracker.total);
        tracker.report('已完成章节，准备下一章', '第 ' + (pos + 1) + ' / ' + chapterIdxs.length + ' 章 · ' + title);
        continue;
      }

      let queue;
      try {
        queue = await loadChapterQueue(ctx, chapterIndex, skipNotes);
      } catch (err) {
        const message = '第 ' + (chapterIndex + 1) + ' 章加载失败：' + errorText(err)
          + '（已停止并保留进度）';
        log(message);
        await persist({ status: 'error', error: message });
        return { status: 'error', error: message };
      }

      if (!queue.length) {
        // 空章节（只有图片/分隔符）按零句成品保存，不算跳过，保持章节编号与目录完整
        log('第 ' + (chapterIndex + 1) + ' 章没有可朗读文本，生成空章节记录');
        tracker.setTotal(0);
        const emptyRecord = await assembleChapter({ bookId, chapterIndex, title, chunksMap: new Map() });
        chapterMap.set(chapterIndex, emptyRecord);
        tracker.report('章节完成（空章节）', '第 ' + (pos + 1) + ' / ' + chapterIdxs.length + ' 章 · ' + title);
        await persist({
          status: 'running',
          doneChapters: chapterMap.size,
          progress: { chapterIndex, sentenceDone: 0, sentenceTotal: 0 },
        });
        continue;
      }

      tracker.setTotal(queue.length);
      const chunksMap = await loadResumeChunks(bookId, chapterIndex, queue);
      tracker.setDone(chunksMap.size);
      await persist({
        progress: {
          chapterIndex,
          sentenceDone: chunksMap.size,
          sentenceTotal: queue.length,
        },
      });
      tracker.report(
        chunksMap.size ? '继续转换章节…' : '开始转换章节…',
        '第 ' + (pos + 1) + ' / ' + chapterIdxs.length + ' 章 · ' + title,
      );

      const fatalError = await runChapterWorkers({
        bookId,
        chapterIndex,
        queue,
        chunksMap,
        provider,
        opts,
        control,
        tracker,
        concurrency,
        persist,
        log,
        report,
      });

      if (control.cancelled) return { status: 'cancelled' };
      if (fatalError) {
        const message = errorText(fatalError);
        log('导出已停止：' + message);
        await persist({ status: 'error', error: message });
        return { status: 'error', error: message };
      }
      if (control.paused) {
        await persist({
          status: 'paused',
          progress: {
            chapterIndex,
            sentenceDone: chunksMap.size,
            sentenceTotal: queue.length,
          },
        });
        return { status: 'paused' };
      }
      if (chunksMap.size !== queue.length) {
        const message = '第 ' + (chapterIndex + 1) + ' 章仍有未完成句子（' + chunksMap.size + ' / ' + queue.length
          + '），已停止并保留进度，点击「继续」重试';
        log(message);
        await persist({ status: 'error', error: message });
        return { status: 'error', error: message };
      }

      tracker.report('正在合并章节 MP3…', '第 ' + (pos + 1) + ' / ' + chapterIdxs.length + ' 章 · ' + title);
      const record = await assembleChapter({ bookId, chapterIndex, title, chunksMap });
      chapterMap.set(chapterIndex, record);
      tracker.setDone(queue.length);
      tracker.report(
        '章节完成',
        '第 ' + (pos + 1) + ' / ' + chapterIdxs.length + ' 章 · ' + title,
      );
      log('章节完成：' + title + '（' + record.sentenceCount + ' 句）');
      await persist({
        status: 'running',
        doneChapters: chapterMap.size,
        progress: {
          chapterIndex,
          sentenceDone: queue.length,
          sentenceTotal: queue.length,
        },
      });
    }

    if (control.cancelled) return { status: 'cancelled' };
    if (control.paused) {
      await persist({
        status: 'paused',
        progress: {
          chapterIndex: tracker.chapterIndex,
          sentenceDone: tracker.done,
          sentenceTotal: tracker.total,
        },
      });
      return { status: 'paused' };
    }

    const finalChapters = chapterIdxs
      .map((index) => chapterMap.get(index))
      .filter(Boolean)
      .sort((a, b) => a.chapterIndex - b.chapterIndex);
    if (!finalChapters.length) {
      const message = '没有成功导出的章节，请检查网络或语音服务配置。';
      log(message);
      await persist({ status: 'error', error: message });
      return { status: 'error', error: message };
    }
    if (finalChapters.length !== chapterIdxs.length) {
      const message = '仍有章节未完成（' + finalChapters.length + ' / ' + chapterIdxs.length + '），已停止并保留进度';
      log(message);
      await persist({ status: 'error', error: message });
      return { status: 'error', error: message };
    }

    const { zipBlob, zipName } = await packageArchive({
      ctx,
      book,
      config,
      chapters: finalChapters,
      warnings: [],
      tracker,
      report,
      log,
      hooks,
      startedAt,
    });

    await persist({
      status: 'done',
      doneChapters: finalChapters.length,
      zipName,
      progress: {
        chapterIndex: finalChapters[finalChapters.length - 1].chapterIndex,
        sentenceDone: 0,
        sentenceTotal: 0,
      },
      errors: [],
    });
    const last = finalChapters[finalChapters.length - 1];
    emit({
      phase: '导出完成',
      detail: '已生成 ' + zipName + '（' + finalChapters.length + ' 章）',
      percent: 100,
      chapterPos: chapterIdxs.length,
      chapterTotal: chapterIdxs.length,
      chapterIndex: last.chapterIndex,
      chapterTitle: last.title,
      sentenceDone: 0,
      sentenceTotal: 0,
      elapsedMs: Date.now() - startedAt,
    });
    return {
      status: 'done',
      zipBlob,
      zipName,
      chapters: finalChapters,
    };
  } catch (err) {
    const message = errorText(err);
    log('转换失败：' + message);
    await persist({ status: 'error', error: message, errors: [] });
    return { status: 'error', error: message };
  } finally {
    if (provider) {
      try { provider.dispose(); } catch { /* noop */ }
    }
  }
}