/**
 * 整本音频导出控制器：维护面板状态、任务生命周期与断点续传流程。
 * DOM 细节全部委托给 dialog.js，任务执行委托给 job.js，职责边界清晰。
 */
import { runExportJob } from './job.js';
import {
  deleteTaskData,
  getTask,
  listChapters,
  saveTask,
} from './task-store.js';
import {
  EXPORT_FORMAT_VERSION,
  EXPORT_PROVIDERS,
  TEST_TEXT,
  configKey,
  defaultVoiceFor,
  idleTestStatus,
  missingCredentials,
  providerDef,
  providerFullLabel,
  providerHint,
  rateOptionsFor,
  voicesFor,
} from './config.js';
import { getChapterTitle } from './archive.js';
import {
  appendLogLine,
  renderDialog,
  setFormLocked,
  syncProgress,
  syncTestStatus,
} from './dialog.js';

const MAX_LOG_LINES = 200;

function emptyProgress() {
  return {
    visible: false,
    phase: '',
    detail: '',
    percent: 0,
    chapterPos: 0,
    chapterTotal: 0,
    chapterIndex: 0,
    chapterTitle: '',
    sentenceDone: 0,
    sentenceTotal: 0,
    elapsedMs: 0,
    updatedAt: 0,
  };
}

function errorText(err) {
  if (err && err.message) return String(err.message);
  return String(err || '未知错误');
}

function triggerDownload(name, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* noop */ } }, 30000);
}

/**
 * @param {any} ctx 阅读器上下文
 */
export function createExportController(ctx) {
  const book = ctx.book;
  const bookId = book.id;
  const chapterCount = Math.max(1,
    Number(book.chapters && book.chapters.length)
    || Number(book.meta && book.meta.chapterCount)
    || 1);
  const allIndexes = Array.from({ length: chapterCount }, (_, i) => i);

  const initialSettings = ctx.settings.get();
  const initialProvider = EXPORT_PROVIDERS.includes(initialSettings.ttsProvider)
    ? initialSettings.ttsProvider
    : 'edge';

  const state = {
    provider: initialProvider,
    voice: defaultVoiceFor(initialProvider, initialSettings),
    scope: 'all',
    selected: new Set(allIndexes),
    skipNotes: initialSettings.ttsSkipNotes !== false,
    logs: [],
    task: null,
    doneChapters: 0,
    testBusy: false,
    testStatus: idleTestStatus(),
  };

  let progress = emptyProgress();
  let dialogEl = null;
  let refs = null;
  /** @type {{task:any, control:{paused:boolean,cancelled:boolean}, running:boolean, promise:Promise<void>}|null} */
  let active = null;

  const currentChapter = () => {
    const raw = typeof ctx.view.currentIndex === 'function' ? ctx.view.currentIndex() : 0;
    return Math.max(0, Math.min(chapterCount - 1, Number(raw) || 0));
  };

  const chapterTitle = (index) => getChapterTitle(book, index);

  function startLabel(running) {
    if (running) return '正在转换…';
    if (state.task && state.task.status !== 'done') return '继续转换并导出 ZIP';
    return '开始转换并导出 ZIP';
  }

  function getViewState() {
    const running = !!(active && active.running);
    const pauseRequested = !!(active && active.control && active.control.paused);
    return {
      running,
      pauseRequested,
      canResume: !running && !!state.task,
      canCancel: running || !!state.task,
      startLabel: startLabel(running),
    };
  }

  function resumeText() {
    const task = state.task;
    if (!task) return '';
    const total = Number(task.config && Array.isArray(task.config.chapters) ? task.config.chapters.length : 0) || 0;
    const done = Number(task.doneChapters != null ? task.doneChapters : state.doneChapters) || 0;
    if (task.status === 'done') {
      return '上次导出已完成（' + done + ' / ' + total + ' 章），可继续打包下载。';
    }
    if (task.status === 'error') {
      return '上次导出失败：' + (task.error || '未知错误') + '（已完成 ' + done + ' / ' + total + ' 章）';
    }
    return '发现未完成的导出任务（已完成 ' + done + ' / ' + total + ' 章），是否继续？';
  }

  function addLog(text) {
    const line = String(text);
    state.logs.push(line);
    if (state.logs.length > MAX_LOG_LINES) state.logs.splice(0, state.logs.length - MAX_LOG_LINES);
    appendLogLine(refs, line);
  }

  function updateProgress(info) {
    Object.assign(progress, info || {}, { visible: true, updatedAt: Date.now() });
    syncProgressView();
  }

  function syncProgressView() {
    if (!refs) return;
    syncProgress(refs, getViewState(), progress);
  }

  function syncTestView() {
    if (!refs) return;
    const running = !!(active && active.running);
    syncTestStatus(refs, state.testStatus, state.testBusy, running);
  }

  function buildConfig() {
    const settings = ctx.settings.get();
    let chapters;
    if (state.scope === 'all') chapters = allIndexes.slice();
    else if (state.scope === 'current') chapters = [currentChapter()];
    else chapters = [...state.selected].filter((i) => i >= 0 && i < chapterCount).sort((a, b) => a - b);
    return {
      provider: state.provider,
      voice: state.voice || defaultVoiceFor(state.provider, settings),
      rate: Number(settings.ttsRate) || 0,
      volume: settings.ttsVolume == null ? 1 : Number(settings.ttsVolume),
      pitch: Number(settings.ttsPitch) || 0,
      skipNotes: state.skipNotes !== false,
      chapters,
    };
  }

  function buildViewModel() {
    const settings = ctx.settings.get();
    const cur = currentChapter();
    const running = !!(active && active.running);
    const view = getViewState();
    return {
      state,
      settings,
      handlers,
      progress,
      logs: state.logs,
      locked: running,
      chapterCount,
      currentChapterIndex: cur,
      chapterTitle,
      voiceList: voicesFor(state.provider, settings),
      rateList: rateOptionsFor(Number(settings.ttsRate) || 0),
      credWarning: missingCredentials(state.provider, settings),
      providerHint: providerHint(state.provider),
      resume: {
        dormant: !running && !!state.task,
        text: resumeText(),
        buttonLabel: state.task && state.task.status === 'done' ? '继续打包下载' : '继续上次任务',
      },
      view,
    };
  }

  function render() {
    if (!dialogEl || !dialogEl.isConnected) return;
    if (!(active && active.running)) progress.visible = false;
    refs = renderDialog(dialogEl, buildViewModel());
  }

  async function startTask(task) {
    if (active) return;
    const slot = {
      task,
      control: { paused: false, cancelled: false },
      running: true,
      promise: null,
    };
    active = slot;
    state.task = task;
    progress.visible = true;
    if (!progress.phase) progress.phase = '准备中…';
    syncProgressView();
    syncTestView();

    const run = (async () => {
      let result;
      try {
        result = await runExportJob({
          ctx,
          task,
          control: slot.control,
          hooks: {
            progress: updateProgress,
            log: addLog,
            download: triggerDownload,
          },
        });
      } catch (err) {
        console.warn('[export] 导出任务异常', err);
        result = { status: 'error', error: errorText(err) };
      }

      slot.running = false;
      if (active === slot) active = null;
      if (refs) setFormLocked(refs, false);

      if (result.status === 'done') {
        await deleteTaskData(bookId).catch(() => {});
        const zipName = result.zipName || '有声书.zip';
        state.task = null;
        state.doneChapters = 0;
        progress.visible = true;
        progress.phase = '导出完成';
        progress.percent = 100;
        progress.detail = '浏览器已开始下载：' + zipName;
        progress.updatedAt = Date.now();
        addLog('导出完成：' + zipName);
      } else if (result.status === 'paused') {
        state.task = task;
        progress.visible = true;
        progress.phase = '已暂停';
        progress.detail = '点击「继续」可从断点接着转换。';
        progress.updatedAt = Date.now();
        addLog('已暂停，可稍后继续。');
      } else if (result.status === 'error') {
        state.task = task;
        progress.visible = true;
        progress.phase = '导出失败';
        progress.detail = result.error || '未知错误';
        progress.updatedAt = Date.now();
        const message = '导出失败：' + (result.error || '未知错误');
        addLog(message);
        ctx.ui.toast(message);
      } else if (result.status === 'cancelled') {
        progress.visible = true;
      }

      syncProgressView();
      syncTestView();
    })();

    slot.promise = run;
    await run;
  }

  async function startFlow() {
    if (active) return;
    const settings = ctx.settings.get();
    const config = buildConfig();
    if (!config.chapters.length) {
      ctx.ui.toast('请至少选择一个章节');
      return;
    }
    const missing = missingCredentials(config.provider, settings);
    if (missing) {
      state.testStatus = { cls: 'err', text: missing };
      syncTestView();
      ctx.ui.toast(missing);
      return;
    }

    let task = state.task;
    if (!task || task.version !== EXPORT_FORMAT_VERSION || configKey(task.config) !== configKey(config)) {
      await deleteTaskData(bookId).catch(() => {});
      task = {
        bookId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        version: EXPORT_FORMAT_VERSION,
        status: 'running',
        config,
        errors: [],
        progress: { chapterIndex: config.chapters[0], sentenceDone: 0, sentenceTotal: 0 },
        doneChapters: 0,
      };
      await saveTask(task).catch(() => {});
      state.doneChapters = 0;
    }
    state.task = task;
    progress = Object.assign(emptyProgress(), {
      visible: true,
      phase: task.status === 'paused' ? '继续转换…' : '准备中…',
    });
    state.logs = [];
    const p = startTask(task);
    render();
    await p;
  }

  async function resumeTask() {
    if (active || !state.task) return;
    const task = state.task;
    progress = Object.assign(emptyProgress(), { visible: true, phase: '继续转换…' });
    state.logs = [];
    const p = startTask(task);
    render();
    await p;
  }

  function pauseTask() {
    if (!active || !active.running) return;
    active.control.paused = true;
    addLog('正在暂停，等待当前句合成完成…');
    syncProgressView();
  }

  async function cancelTask() {
    const slot = active;
    if (slot && slot.running) {
      slot.control.cancelled = true;
      slot.control.paused = true;
      addLog('正在取消并清理临时文件…');
      syncProgressView();
      await slot.promise.catch(() => {});
    }
    await deleteTaskData(bookId).catch(() => {});
    state.task = null;
    state.doneChapters = 0;
    state.logs = [];
    progress = emptyProgress();
    ctx.ui.toast('已取消导出并清空任务');
    render();
  }

  async function runTest() {
    if (state.testBusy) return;
    if (active && active.running) {
      ctx.ui.toast('转换进行中，暂时无法测试');
      return;
    }
    state.testBusy = true;
    state.testStatus = { cls: '', text: '正在测试，请稍候…' };
    syncTestView();
    let provider = null;
    try {
      const settings = ctx.settings.get();
      const def = providerDef(state.provider);
      provider = def.create({
        cache: null,
        getSettings: () => ctx.settings.get(),
      });
      await provider.init();
      const res = await provider.test({
        voice: state.voice || defaultVoiceFor(state.provider, settings),
        rate: Number(settings.ttsRate) || 0,
        volume: settings.ttsVolume == null ? 1 : Number(settings.ttsVolume),
        pitch: Number(settings.ttsPitch) || 0,
        text: TEST_TEXT,
      });
      const kb = Math.max(1, Math.round((res && res.blob && res.blob.size || 0) / 1024));
      state.testStatus = {
        cls: 'ok',
        text: '可用：测试音频 ' + kb + ' KB（' + providerFullLabel(state.provider) + '）',
      };
    } catch (err) {
      state.testStatus = { cls: 'err', text: '不可用：' + errorText(err) };
    } finally {
      state.testBusy = false;
      if (provider) {
        try { provider.dispose(); } catch { /* noop */ }
      }
      syncTestView();
    }
  }

  const handlers = {
    onScopeChange(key) {
      state.scope = key;
      if (key === 'custom' && !state.selected.size) state.selected = new Set(allIndexes);
      render();
    },
    onProviderChange(key) {
      state.provider = EXPORT_PROVIDERS.includes(key) ? key : 'edge';
      state.voice = defaultVoiceFor(state.provider, ctx.settings.get());
      state.testStatus = idleTestStatus();
      render();
    },
    onVoiceChange(value) {
      state.voice = String(value || '');
    },
    onRateChange(value) {
      ctx.settings.set({ ttsRate: Number(value) || 0 });
    },
    onVolumeChange(value) {
      ctx.settings.set({ ttsVolume: Number(value) || 1 });
    },
    onPitchChange(value) {
      ctx.settings.set({ ttsPitch: Number(value) || 0 });
    },
    onSkipChange(checked) {
      state.skipNotes = !!checked;
    },
    onToggleChapter(index, checked) {
      if (checked) state.selected.add(index);
      else state.selected.delete(index);
    },
    onSelectAll() {
      state.selected = new Set(allIndexes);
      render();
    },
    onSelectNone() {
      state.selected = new Set();
      render();
    },
    onTest() { runTest(); },
    onStart() { startFlow(); },
    onPause() { pauseTask(); },
    onResume() { resumeTask(); },
    onCancel() { cancelTask(); },
    onResumeTask() { resumeTask(); },
    onDeleteTask() { cancelTask(); },
    onOpenSettings() {
      try {
        if (ctx.ui.showSettings) ctx.ui.showSettings();
        else if (ctx.ui.openPanel) ctx.ui.openPanel('settings');
      } catch { /* noop */ }
    },
  };

  const ticker = setInterval(() => {
    if (!dialogEl || !dialogEl.isConnected || !refs) return;
    if (progress.visible && active && active.running) syncProgressView();
    if (state.testBusy) syncTestView();
  }, 1000);

  return {
    async init() {
      try {
        const old = await getTask(bookId);
        if (!old) return;
        // 旧格式任务可能包含被跳过的缺失句子，清理后重新开始
        if (old.version !== EXPORT_FORMAT_VERSION) {
          await deleteTaskData(bookId).catch(() => {});
          state.task = null;
          state.doneChapters = 0;
          return;
        }
        state.task = old;
        state.doneChapters = Number(old.doneChapters) || 0;
        if (old.status === 'done' || !state.doneChapters) {
          const done = await listChapters(bookId).catch(() => []);
          state.doneChapters = Math.max(state.doneChapters, done.length);
        }
      } catch (err) {
        console.warn('[export] 读取未完成任务失败', err);
      }
    },
    mount(container) {
      dialogEl = container;
      render();
    },
    destroy() {
      clearInterval(ticker);
      if (active && active.running) {
        active.control.paused = true;
        active.control.cancelled = true;
      }
      dialogEl = null;
      refs = null;
    },
  };
}