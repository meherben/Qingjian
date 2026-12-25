/**
 * 整本音频导出抽屉的纯视图层。
 * 只负责按传入的 viewModel 生成 DOM 与同步进度/测试状态，不读写任务状态或持久化。
 */
import { EXPORT_PROVIDERS, EXPORT_LABELS } from './config.js';

const node = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
};

function fmtRate(rate) {
  const n = Number(rate) || 0;
  return (n > 0 ? '+' : '') + n.toFixed(1) + '×';
}

function fmtElapsed(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}

function makeSeg(options, activeKey, onPick, disabled) {
  const wrap = node('div', 'ae-seg');
  for (const [key, label] of options) {
    const b = node('button', 'btn seg' + (key === activeKey ? ' active' : ''), label);
    b.type = 'button';
    b.disabled = !!disabled;
    b.addEventListener('click', () => {
      if (b.disabled) return;
      onPick(key);
    });
    wrap.appendChild(b);
  }
  return wrap;
}

function makeField(labelText, control) {
  const wrap = node('label', 'ae-field');
  wrap.appendChild(node('span', 'ae-label', labelText));
  wrap.appendChild(control);
  return wrap;
}

/**
 * 渲染整个抽屉内容并返回 refs；同时执行一次进度与测试状态同步。
 * @param {HTMLElement} container
 * @param {any} vm
 */
export function renderDialog(container, vm) {
  const { state, settings, handlers } = vm;
  const locked = !!vm.locked;

  const root = node('div', 'ae-root');
  root.appendChild(node(
    'p',
    'ae-intro',
    '按章生成 MP3 与逐句时间戳 JSON，整本打包成 ZIP 下载。'
      + '音色、语速、音量、音高及云服务凭据沿用「设置 → 朗读」。',
  ));

  // 未完成任务提示
  if (vm.resume && vm.resume.dormant) {
    const banner = node('div', 'ae-resume');
    banner.appendChild(node('div', 'ae-resume-text ae-resume-info', vm.resume.text));
    const acts = node('div', 'ae-resume-acts');
    const resumeBtn = node('button', 'btn primary ae-primary', vm.resume.buttonLabel || '继续上次任务');
    resumeBtn.type = 'button';
    resumeBtn.addEventListener('click', () => handlers.onResumeTask());
    const deleteBtn = node('button', 'btn ghost', '删除任务');
    deleteBtn.type = 'button';
    deleteBtn.addEventListener('click', () => handlers.onDeleteTask());
    acts.append(resumeBtn, deleteBtn);
    banner.appendChild(acts);
    root.appendChild(banner);
  }

  // 导出范围
  const scopeGroup = node('div', 'ae-group');
  scopeGroup.appendChild(node('div', 'ae-group-title', '导出范围'));
  scopeGroup.appendChild(makeSeg(
    [['all', '整本书'], ['current', '当前章节'], ['custom', '自选章节']],
    state.scope,
    handlers.onScopeChange,
    locked,
  ));
  scopeGroup.appendChild(node(
    'div',
    'ae-note',
    '共 ' + vm.chapterCount + ' 章；当前阅读位置：第 ' + (vm.currentChapterIndex + 1) + ' 章「'
      + vm.chapterTitle(vm.currentChapterIndex) + '」',
  ));
  if (state.scope === 'custom') {
    const acts = node('div', 'ae-list-actions');
    const selCount = node('span', 'ae-sel-count', '已选 ' + state.selected.size + ' / ' + vm.chapterCount + ' 章');
    const allBtn = node('button', 'btn ghost ae-link', '全选');
    allBtn.type = 'button';
    allBtn.disabled = locked;
    allBtn.addEventListener('click', () => handlers.onSelectAll());
    const noneBtn = node('button', 'btn ghost ae-link', '全不选');
    noneBtn.type = 'button';
    noneBtn.disabled = locked;
    noneBtn.addEventListener('click', () => handlers.onSelectNone());
    acts.append(selCount, allBtn, noneBtn);
    scopeGroup.appendChild(acts);

    const chapters = node('div', 'ae-chapters');
    for (let i = 0; i < vm.chapterCount; i++) {
      const row = node('label', 'ae-chapter');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = state.selected.has(i);
      cb.disabled = locked;
      cb.addEventListener('change', () => {
        handlers.onToggleChapter(i, cb.checked);
        selCount.textContent = '已选 ' + state.selected.size + ' / ' + vm.chapterCount + ' 章';
      });
      row.append(cb, node('span', '', String(i + 1).padStart(2, '0') + ' ' + vm.chapterTitle(i)));
      chapters.appendChild(row);
    }
    scopeGroup.appendChild(chapters);
  }
  root.appendChild(scopeGroup);

  // 语音服务与音色
  const providerGroup = node('div', 'ae-group');
  providerGroup.appendChild(node('div', 'ae-group-title', '语音服务'));
  providerGroup.appendChild(makeSeg(
    EXPORT_PROVIDERS.map((id) => [id, EXPORT_LABELS[id] || id]),
    state.provider,
    handlers.onProviderChange,
    locked,
  ));
  providerGroup.appendChild(node('div', 'ae-note', vm.providerHint || ''));
  if (vm.credWarning) {
    const warn = node('div', 'ae-warn ae-cred-warn');
    warn.appendChild(node('span', '', vm.credWarning));
    const setBtn = node('button', 'btn ghost ae-link', '去设置');
    setBtn.type = 'button';
    setBtn.disabled = locked;
    setBtn.addEventListener('click', () => handlers.onOpenSettings());
    warn.appendChild(setBtn);
    providerGroup.appendChild(warn);
  }

  const voiceList = vm.voiceList.slice();
  if (state.voice && !voiceList.some((v) => v.id === state.voice)) {
    voiceList.push({ id: state.voice, label: state.voice });
  }
  const voiceSel = document.createElement('select');
  voiceSel.className = 'select';
  voiceSel.disabled = locked;
  for (const v of voiceList) {
    const o = document.createElement('option');
    o.value = v.id;
    o.textContent = v.label;
    o.selected = v.id === state.voice;
    voiceSel.appendChild(o);
  }
  voiceSel.addEventListener('change', () => handlers.onVoiceChange(voiceSel.value));
  providerGroup.appendChild(makeField('音色', voiceSel));

  const rateSel = document.createElement('select');
  rateSel.className = 'select';
  rateSel.disabled = locked;
  const currentRate = Number(settings.ttsRate) || 0;
  for (const r of vm.rateList) {
    const o = document.createElement('option');
    o.value = String(r);
    o.textContent = fmtRate(r);
    o.selected = Math.abs(r - currentRate) < 1e-9;
    rateSel.appendChild(o);
  }
  rateSel.addEventListener('change', () => handlers.onRateChange(Number(rateSel.value) || 0));
  providerGroup.appendChild(makeField('语速', rateSel));

  const volumeRow = node('div', 'ae-field ae-slider');
  const volLabel = node('span', 'ae-label', '音量');
  const volInput = document.createElement('input');
  volInput.type = 'range';
  volInput.min = '0.2';
  volInput.max = '1.5';
  volInput.step = '0.05';
  volInput.value = String(settings.ttsVolume == null ? 1 : Number(settings.ttsVolume));
  volInput.disabled = locked;
  volInput.addEventListener('input', () => handlers.onVolumeChange(Number(volInput.value)));
  volumeRow.append(volLabel, volInput);
  providerGroup.appendChild(volumeRow);

  const pitchRow = node('div', 'ae-field ae-slider');
  const pitchLabel = node('span', 'ae-label', '音高');
  const pitchInput = document.createElement('input');
  pitchInput.type = 'range';
  pitchInput.min = '-0.5';
  pitchInput.max = '0.5';
  pitchInput.step = '0.05';
  pitchInput.value = String(Number(settings.ttsPitch) || 0);
  pitchInput.disabled = locked;
  pitchInput.addEventListener('input', () => handlers.onPitchChange(Number(pitchInput.value)));
  pitchRow.append(pitchLabel, pitchInput);
  providerGroup.appendChild(pitchRow);

  providerGroup.appendChild(node('div', 'ae-note', '语速、音量、音高会同步写回「设置 → 朗读」。'));
  root.appendChild(providerGroup);

  // 输出
  const outputGroup = node('div', 'ae-group');
  outputGroup.appendChild(node('div', 'ae-group-title', '输出内容'));
  const skipRow = node('label', 'ae-check');
  const skipCb = document.createElement('input');
  skipCb.type = 'checkbox';
  skipCb.checked = state.skipNotes !== false;
  skipCb.disabled = locked;
  skipCb.addEventListener('change', () => handlers.onSkipChange(skipCb.checked));
  skipRow.append(skipCb, node('span', '', '跳过脚注 / 注释'));
  outputGroup.appendChild(skipRow);
  outputGroup.appendChild(node(
    'div',
    'ae-note',
    'ZIP 结构：book.json + audio/NNN-章节名.mp3 + timestamps/NNN-章节名.json（逐句 startMs / endMs 连续对齐 MP3）',
  ));
  root.appendChild(outputGroup);

  // 测试与开始
  const actions = node('div', 'ae-actions');
  const testBtn = node('button', 'btn ghost', '测试音色');
  testBtn.type = 'button';
  testBtn.dataset.role = 'test';
  testBtn.disabled = locked || state.testBusy;
  testBtn.addEventListener('click', () => handlers.onTest());
  const startBtn = node('button', 'btn primary', vm.view.startLabel);
  startBtn.type = 'button';
  startBtn.dataset.role = 'start';
  startBtn.disabled = locked;
  startBtn.addEventListener('click', () => handlers.onStart());
  actions.append(testBtn, startBtn);
  root.appendChild(actions);

  const testStatus = node('div', 'setting-test-status ae-test-status', state.testStatus.text);
  root.appendChild(testStatus);

  // 进度
  const progressWrap = node('div', 'ae-progress hidden');
  const head = node('div', 'ae-progress-head');
  const phase = node('span', 'ae-progress-phase ae-phase', '准备中…');
  const pct = node('span', 'ae-progress-pct ae-pct', '0%');
  head.append(phase, pct);
  const bar = node('div', 'ae-progress-bar');
  const fill = node('div', 'ae-progress-fill');
  bar.appendChild(fill);
  const meta = node('div', 'ae-progress-meta');
  const detail = node('div', 'ae-progress-detail');
  const pacts = node('div', 'ae-pacts');
  const pauseBtn = node('button', 'btn primary', '暂停');
  pauseBtn.type = 'button';
  pauseBtn.dataset.role = 'pause';
  pauseBtn.addEventListener('click', () => handlers.onPause());
  const resumeBtn = node('button', 'btn ghost', '继续');
  resumeBtn.type = 'button';
  resumeBtn.dataset.role = 'resume';
  resumeBtn.hidden = true;
  resumeBtn.addEventListener('click', () => handlers.onResume());
  const cancelBtn = node('button', 'btn danger', '取消并清理');
  cancelBtn.type = 'button';
  cancelBtn.dataset.role = 'cancel';
  cancelBtn.addEventListener('click', () => handlers.onCancel());
  pacts.append(pauseBtn, resumeBtn, cancelBtn);
  const logBox = node('div', 'ae-log');
  for (const line of vm.logs || []) logBox.appendChild(node('div', 'ae-log-line', line));
  progressWrap.append(head, bar, meta, detail, pacts, logBox);
  root.appendChild(progressWrap);

  container.replaceChildren(root);

  const refs = {
    root,
    progressWrap,
    progressPhase: phase,
    progressPct: pct,
    progressFill: fill,
    progressMeta: meta,
    progressDetail: detail,
    pauseBtn,
    resumeBtn,
    cancelBtn,
    logBox,
    testBtn,
    testStatus,
    startBtn,
    selCount: null,
    testBusy: !!state.testBusy,
    locked,
  };

  syncProgress(refs, vm.view, vm.progress);
  syncTestStatus(refs, state.testStatus, state.testBusy, locked);
  return refs;
}

/** 锁定/解锁表单控件（不包含测试按钮和开始按钮，它们由各自的同步函数控制） */
export function setFormLocked(refs, locked) {
  if (!refs) return;
  refs.locked = !!locked;
  refs.root.querySelectorAll('input, select, button.seg, button.ae-link').forEach((el) => {
    el.disabled = !!locked;
  });
}

/** 同步进度面板、暂停/继续/取消按钮以及开始按钮文案 */
export function syncProgress(refs, view, progress) {
  if (!refs || !view || !progress) return;
  const running = !!view.running;
  const pauseRequested = !!view.pauseRequested;

  refs.progressWrap.classList.toggle('hidden', !progress.visible);
  if (progress.visible) {
    const elapsed = (Number(progress.elapsedMs) || 0)
      + (running && progress.updatedAt ? Math.max(0, Date.now() - progress.updatedAt) : 0);
    const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
    refs.progressPhase.textContent = progress.phase || '准备中…';
    refs.progressPct.textContent = Math.floor(percent) + '%';
    refs.progressFill.style.width = percent.toFixed(2) + '%';

    const meta = [];
    if (progress.chapterTotal) {
      meta.push('第 ' + Math.max(1, progress.chapterPos || 1) + ' / ' + progress.chapterTotal + ' 章');
    }
    if (progress.sentenceTotal) {
      meta.push('第 ' + Math.max(0, progress.sentenceDone || 0) + ' / ' + progress.sentenceTotal + ' 句');
    }
    meta.push('已用时 ' + fmtElapsed(elapsed));
    if (progress.skipped) meta.push('已跳过 ' + progress.skipped + ' 句');
    refs.progressMeta.textContent = meta.join(' · ');
    refs.progressDetail.textContent = progress.detail || '';
  }

  refs.pauseBtn.hidden = !running;
  refs.pauseBtn.disabled = pauseRequested;
  refs.pauseBtn.textContent = pauseRequested ? '正在暂停…' : '暂停';
  refs.resumeBtn.hidden = !view.canResume;
  refs.resumeBtn.disabled = false;
  refs.cancelBtn.hidden = !view.canCancel;
  refs.startBtn.disabled = running;
  refs.startBtn.textContent = view.startLabel;
}

/** 同步测试按钮与测试结果文本 */
export function syncTestStatus(refs, status, busy, locked) {
  if (!refs) return;
  const st = status || { cls: '', text: '' };
  refs.testStatus.className = 'setting-test-status ae-test-status' + (st.cls ? ' ' + st.cls : '');
  refs.testStatus.textContent = st.text || '';
  refs.testBtn.disabled = !!busy || !!locked;
}

/** 追加一行日志并自动滚到底部 */
export function appendLogLine(refs, text) {
  if (!refs) return;
  const line = node('div', 'ae-log-line', String(text));
  refs.logBox.appendChild(line);
  refs.logBox.scrollTop = refs.logBox.scrollHeight;
}