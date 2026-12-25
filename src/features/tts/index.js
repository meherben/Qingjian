/**
 * 朗读功能。
 *
 * 结构：功能负责"读哪一句、画哪一段"，提供方负责"怎么发声"。
 * 两者之间只有一个很窄的接口（speak 返回带 done/pause/cancel 的句柄），
 * 所以换一家语音服务不需要动这里的任何逻辑。
 *
 * 一条硬规则：朗读过程中绝不改动正文 DOM。
 * 当前句和当前词都用 Highlight API 画，滚动用 scrollBy。
 * 一旦用插入 <span> 的方式做高亮，长章节滚动会持续重排，帧率立刻塌。
 *
 * 交互：控制条是底部悬浮的，不占正文宽度，也不遮挡侧栏。
 *
 * 七件事都在这个文件里闭环：
 *   起点     getSelection → 章节视图 → 队列下标
 *   断点     progress 之外单独存一张表，按书写入，节流 1.2s
 *   定时     sleepUntil + 1s 心跳，到点 stop
 *   失败     连接/合成失败重试一次；仍失败就停在当前句并提示，不跳过
 *   分句     队列由 queue.js 生成，跳过脚注/注释
 *   操作     上一段 / 后退一句 / 播放暂停 / 下一句 / 下一段 / 语速
 *   缓存     交给 ctx.ttsCache（IndexedDB + LRU），这里只负责转交
 */

import { Disposable } from '../registry.js';
import { CHANNELS } from '../../render/highlights.js';
import { buildQueue, indexAtOffset, findResumeIndex, blockTarget } from './queue.js';
import { getProvider } from './providers/index.js';
import { loadTtsPos, saveTtsPos, clearTtsPos } from '../../platform/db.js';
import { getOfflineChapter } from './offline/store.js';
import { buildOfflineQueue } from './offline/queue.js';
import { OfflineAudioEngine } from './offline/engine.js';

const SLEEP_CHOICES = [0, 5, 10, 15, 30, 60, 90];

export const ttsFeature = {
  id: 'tts',
  deps: [],
  // 不做 lazy：控制条按钮需要一开始就在。
  // 真正贵的部分（建立 WebSocket、合成音频）已经推迟到第一次点"开始"。

  /** @param {any} ctx */
  async activate(ctx) {
    const d = new Disposable();

    // 火山引擎只保留 3.0：把旧的 1.0 / 2.0 音色设置迁移到默认 3.0 音色
    try {
      const s0 = ctx.settings.get();
      if (s0.ttsProvider === 'volcengine') {
        const cur = String(s0.ttsVoice || '');
        if (cur && !/_v3_uranus_bigtts$/i.test(cur)
          && /(_moon_bigtts|_mars_bigtts|_uranus_bigtts)$/i.test(cur)) {
          ctx.settings.set({ ttsVoice: getProvider('volcengine').defaultVoice });
        }
      }
    } catch { /* noop */ }

    /** @type {any} */
    let provider = null;
    /** @type {OfflineAudioEngine|null} */
    let offlineEngine = null;
    let running = false;
    let paused = false;
    let runId = 0;
    /** @type {any} */
    let currentHandle = null;

    // 离线连续播放：当前章节视图、高亮轮询、播放序号（防止旧章节的回调串台）
    /** @type {any} */
    let offlineCv = null;
    let offlineTick = 0;
    let offlinePlaySeq = 0;
    let lastMediaPosAt = 0;

    let chapterIndex = 0;
    /** @type {Array<{block:number,start:number,end:number,text:string}>} */
    let queue = [];
    let cursor = 0;
    /** 跳句请求：等当前句被取消、循环回到顶端时再生效 */
    /** @type {number|null} */
    let pendingSeek = null;

    /** 我们自己滚动造成的 view:chapter，别被"用户翻页"那条规则误伤 */
    let selfScrollAt = 0;

    // 睡眠定时
    let sleepUntil = 0;
    let sleepTick = 0;
    /** 读完当前章自动停止 */
    let stopAtChapterEnd = false;
    let exporting = false;

    // 断点
    /** @type {any} */
    let savedPos = null;
    let saveTimer = 0;
    /**
     * 最近一次有效选区。点按钮会把选区折叠掉，
     * 等 click 到达时再去取 getSelection() 就晚了。
     * @type {{node:Node, offset:number, at:number}|null}
     */
    let lastRange = null;

    // ── 悬浮控制条 ──────────────────────────────────────
    const bar = document.getElementById('tts-bar');
    const barText = bar ? bar.querySelector('.tts-status-text') : null;
    const resumeBtn = bar ? bar.querySelector('[data-act="resume"]') : null;
    const sleepLeft = bar ? bar.querySelector('.tts-sleep-left') : null;
    const rateSel = /** @type {HTMLSelectElement|null} */ (document.getElementById('tts-rate'));
    const voiceSel = /** @type {HTMLSelectElement|null} */ (document.getElementById('tts-voice'));
    const sleepSel = /** @type {HTMLSelectElement|null} */ (document.getElementById('tts-sleep'));

    const syncBar = () => {
      if (!bar) return;
      bar.classList.toggle('playing', running && !paused);
      const toggle = bar.querySelector('[data-act="toggle"]');
      if (toggle) {
        const label = !running ? '开始朗读' : (paused ? '继续朗读' : '暂停朗读');
        toggle.setAttribute('aria-label', label);
        toggle.title = label + '（空格）';
      }
      for (const act of ['prev', 'next', 'back', 'fwd', 'stop']) {
        const b = bar.querySelector('[data-act="' + act + '"]');
        if (b instanceof HTMLButtonElement) b.disabled = !running;
      }
      if (resumeBtn instanceof HTMLElement) resumeBtn.hidden = running || !savedPos;
      updateMediaState();
    };

    const updateMediaState = () => {
      if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
      try { navigator.mediaSession.playbackState = running ? (paused ? 'paused' : 'playing') : 'none'; } catch { /* noop */ }
    };

    const updateMediaMetadata = () => {
      if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
      try {
        const entry = ctx.book.toc.find((t) => t.chapterIndex === chapterIndex);
        const title = (entry && entry.label) || ('第 ' + (chapterIndex + 1) + ' 章');
        if (typeof MediaMetadata !== 'undefined') {
          navigator.mediaSession.metadata = new MediaMetadata({
            title,
            artist: ctx.book.meta.creator || '青简',
            album: ctx.book.meta.title || '',
          });
        }
      } catch { /* noop */ }
    };

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.setActionHandler('play', () => { if (running && paused) togglePause(); else if (!running) playPause(); });
        navigator.mediaSession.setActionHandler('pause', () => { if (running && !paused) togglePause(); });
        navigator.mediaSession.setActionHandler('stop', () => { if (running) stop(); });
        navigator.mediaSession.setActionHandler('previoustrack', () => seekBlock(-1));
        navigator.mediaSession.setActionHandler('nexttrack', () => seekBlock(1));
        navigator.mediaSession.setActionHandler('seekbackward', () => seek(-1));
        navigator.mediaSession.setActionHandler('seekforward', () => seek(1));
      } catch { /* 某些动作不支持时忽略 */ }
    }

    const setStatus = (text) => {
      if (barText) barText.textContent = text;
      ctx.ui.setStatus(text);
      syncBar();
    };

    const showBar = () => {
      if (!bar) return;
      bar.classList.remove('hidden');
      ctx.ui.setToolbarActive('tts', true);
      updateSleepChip();
      syncBar();
    };

    const hideBar = () => {
      if (!bar) return;
      bar.classList.add('hidden');
      ctx.ui.setToolbarActive('tts', false);
    };

    const toggleBar = () => {
      if (!bar) return;
      if (bar.classList.contains('hidden')) {
        showBar();
        if (!running && savedPos) {
          setStatus('上次读到第 ' + (savedPos.chapterIndex + 1) + ' 章');
        }
      } else {
        if (running) stop();
        hideBar();
      }
    };

    const clearHighlights = () => {
      ctx.highlights.clear(CHANNELS.SENTENCE);
      ctx.highlights.clear(CHANNELS.WORD);
    };

    // ── 睡眠定时 ────────────────────────────────────────
    const updateSleepChip = () => {
      if (!sleepLeft) return;
      if (stopAtChapterEnd) {
        sleepLeft.hidden = false;
        sleepLeft.textContent = '读完本章停';
        return;
      }
      if (!sleepUntil) { sleepLeft.hidden = true; sleepLeft.textContent = ''; return; }
      const left = Math.max(0, sleepUntil - Date.now());
      const sec = Math.ceil(left / 1000);
      sleepLeft.hidden = false;
      sleepLeft.textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
    };

    /** @param {number|string} minutes 0 = 关闭，'chapter' = 读完本章 */
    const setSleep = (minutes) => {
      if (sleepTick) { clearInterval(sleepTick); sleepTick = 0; }
      stopAtChapterEnd = minutes === 'chapter';
      if (stopAtChapterEnd) {
        sleepUntil = 0;
        updateSleepChip();
        if (sleepSel) sleepSel.value = 'chapter';
        return;
      }
      if (!minutes) {
        sleepUntil = 0;
        updateSleepChip();
        if (sleepSel) sleepSel.value = '0';
        return;
      }
      sleepUntil = Date.now() + Number(minutes) * 60000;
      updateSleepChip();
      sleepTick = setInterval(() => {
        updateSleepChip();
        if (Date.now() < sleepUntil) return;
        clearInterval(sleepTick);
        sleepTick = 0;
        sleepUntil = 0;
        updateSleepChip();
        if (sleepSel) sleepSel.value = '0';
        if (running) {
          stop();
          ctx.ui.toast('定时时间到，朗读已停止');
        }
      }, 1000);
    };

    // ── 断点续读 ────────────────────────────────────────
    /** @returns {Promise<void>|undefined} 无句可存时返回 undefined */
    const persist = () => {
      const item = queue[cursor];
      if (!item) return undefined;
      const rec = {
        bookId: ctx.book.id,
        chapterIndex,
        block: item.block,
        start: item.start,
        text: item.text,
        percent: ctx.view.percent(),
        updatedAt: Date.now(),
      };
      if (offlineMode() && offlineEngine) {
        const pos = offlineEngine.currentTimeMs();
        if (Number.isFinite(pos) && pos >= 0) rec.offsetMs = Math.round(pos);
      }
      savedPos = rec;
      return saveTtsPos(rec).catch(() => { /* 断点写失败不值得打断朗读 */ });
    };

    const queueSave = () => {
      if (saveTimer) return;
      saveTimer = setTimeout(() => { saveTimer = 0; persist(); }, 1200);
    };

    const flushSave = () => {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
      // 把 promise 交回去：返回书架前要等它写完，否则断点会丢
      return persist();
    };

    /**
     * 把"正在念的这句"告诉阅读进度。
     *
     * 朗读只在本句滚出视口时才滚动，视口顶部常常比当前句靠前几十行，
     * 让进度自己去猜会记到句子之前。队列里没有句子（还没开始 / 刚读完）就返回
     * undefined，让进度按视口记——那时视口就是真实位置。
     * @returns {{chapterIndex:number, block:number, offset:number}|undefined}
     */
    const posHint = () => {
      const item = queue[cursor];
      if (!item) return undefined;
      return { chapterIndex, block: item.block, offset: item.start };
    };

    /**
     * 暂停 / 停止时把阅读进度一起落盘。
     * @returns {Promise<any>} 事件处理器返回的写入 promise，等它跑完再跳转
     */
    const saveReadingPos = () => Promise.allSettled(ctx.events.emit('progress:capture', posHint()));

    // ── 提供方 ──────────────────────────────────────────
    const currentProviderDef = () => getProvider(ctx.settings.get().ttsProvider);

    const voiceFor = () => {
      const s = ctx.settings.get();
      const def = currentProviderDef();
      let cur = String(s.ttsVoice || '').trim();
      // 火山引擎只保留 3.0：旧版 1.0 / 2.0 音色自动回退到默认 3.0 音色
      if (def.id === 'volcengine' && cur && !/_v3_uranus_bigtts$/i.test(cur)
        && /(_moon_bigtts|_mars_bigtts|_uranus_bigtts)$/i.test(cur)) {
        cur = '';
      }
      // 非预设值视为自定义音色 ID（设置面板可以手填），刷新下拉时会补进选项
      return cur || def.defaultVoice;
    };

    const voiceOpts = () => {
      const st = ctx.settings.get();
      return {
        voice: voiceFor(),
        rate: Number(st.ttsRate) || 0,
        volume: Number(st.ttsVolume) || 1,
        pitch: Number(st.ttsPitch) || 0,
      };
    };

    const refreshVoiceOptions = () => {
      if (!voiceSel) return;
      const def = currentProviderDef();
      const cur = voiceFor();
      voiceSel.replaceChildren();
      const voices = def.voices.slice();
      if (cur && !voices.some((v) => v.id === cur)) voices.push({ id: cur, label: cur + '（自定义）' });
      for (const v of voices) {
        const o = document.createElement('option');
        o.value = v.id;
        o.textContent = v.label;
        voiceSel.appendChild(o);
      }
      if (cur) voiceSel.value = cur;
      voiceSel.title = def.fullLabel + ' · 音色';
    };

    const disposeProvider = () => {
      if (provider) {
        try { provider.dispose(); } catch { /* noop */ }
        provider = null;
      }
    };

    // ── 离线音频 ────────────────────────────────────────
    /** 当前是否使用导入的离线音频包播放 */
    const offlineMode = () => (ctx.settings.get().ttsProvider || 'edge') === 'offline';

    const ensureOfflineEngine = () => {
      if (!offlineEngine) offlineEngine = new OfflineAudioEngine({ bookId: ctx.book.id });
      return offlineEngine;
    };

    const disposeOfflineEngine = () => {
      stopOfflineTick();
      offlineCv = null;
      if (offlineEngine) {
        try { offlineEngine.dispose(); } catch { /* noop */ }
        offlineEngine = null;
      }
    };

    /** 切到离线音频后后台整本预载，真正点朗读时不用再等 */
    const preloadOffline = () => {
      if (!offlineMode()) return;
      try {
        ensureOfflineEngine().ensureReady(ctx.view.currentIndex()).catch(() => { /* 缺包或读取失败时等真正播放再提示 */ });
      } catch { /* noop */ }
    };

    /** 离线倍速换算：导出音频已烘焙导出时的语速，设置里的语速相对原声 */
    const offlineRateFactor = (exportedRate) => {
      const rate = Number(ctx.settings.get().ttsRate) || 0;
      const base = Number(exportedRate) || 0;
      return Math.max(0.25, Math.min(4, (1 + rate) / (1 + base)));
    };

    const offlineEnhanceOn = () => ctx.settings.get().ttsOfflineEnhance === true;

    /**
     * 按当前设置创建提供方；初始化失败就直接报错，不做静默降级——
     * 云服务未配置或不可用时，伪装成功只会让用户以为在念。
     */
    const ensureProvider = async () => {
      if (provider) return provider;
      const def = currentProviderDef();
      const p = def.create({ cache: ctx.ttsCache, getSettings: () => ctx.settings.get() });
      try {
        await p.init();
      } catch (err) {
        try { p.dispose(); } catch { /* noop */ }
        throw err;
      }
      provider = p;
      refreshVoiceOptions();
      return provider;
    };

    // ── 队列与高亮 ──────────────────────────────────────
    const skipNotes = () => ctx.settings.get().ttsSkipNotes !== false;

    /**
     * 取某章的朗读队列：离线 / 在线只在这一处分流。
     * 离线模式下该章没有导入音频时返回 null（和"空章"区分开）。
     * @param {any} cv
     * @param {number} idx
     */
    const loadChapterQueue = async (cv, idx) => {
      if (offlineMode()) {
        let ts = null;
        if (offlineEngine && offlineEngine.hasChapter(idx)) {
          ts = offlineEngine.timestampsFor(idx);
        } else {
          const rec = await getOfflineChapter(ctx.book.id, idx).catch(() => null);
          ts = rec && rec.timestamps;
        }
        if (!ts) return null;
        return buildOfflineQueue(cv, ts, { skipNotes: skipNotes() });
      }
      return buildQueue(cv, { skipNotes: skipNotes() });
    };

    /** 高亮某一句，并保证它出现在视口里 */
    const highlightSentence = (cv, item) => {
      if (item.unaligned) return;
      const range = cv.rangeAt(item.block, item.start, item.end - item.start);
      if (!range) return;
      ctx.highlights.set(CHANNELS.SENTENCE, [range]);

      const rect = range.getBoundingClientRect();
      const viewRect = ctx.view.scroller.getBoundingClientRect();
      if (rect.top < viewRect.top + 40 || rect.bottom > viewRect.bottom - 60) {
        selfScrollAt = Date.now();
        ctx.view.scroller.scrollBy({ top: rect.top - viewRect.top - viewRect.height * 0.35 });
      }
    };

    /**
     * 视口顶部那一句。用二分而不是线性扫描：
     * 一章可能有两千句，逐句 getBoundingClientRect 会把首播拖出几百毫秒。
     * @param {any} cv
     * @param {any[]} q
     */
    const viewportStart = (cv, q) => {
      const top = ctx.view.scroller.getBoundingClientRect().top;
      let lo = 0;
      let hi = q.length - 1;
      let ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const range = cv.rangeAt(q[mid].block, q[mid].start, 1);
        const t = range ? range.getBoundingClientRect().top : 0;
        if (t >= top) { ans = mid; hi = mid - 1; } else lo = mid + 1;
      }
      return ans >= 0 ? ans : Math.max(0, q.length - 1);
    };

    // ── 播放循环 ────────────────────────────────────────
    /**
     * @param {string} [message]
     * @param {{saveProgress?:boolean}} [opt]
     *   saveProgress=false 用于"用户自己翻章把朗读掐掉"：那时队列还停在旧章，
     *   写进去会把阅读进度拖回上一章，而滚动本身已经在记新位置了。
     */
    const stop = (message, opt = {}) => {
      runId++;
      running = false;
      paused = false;
      pendingSeek = null;
      stopOfflineTick();
      if (currentHandle) { try { currentHandle.cancel(); } catch { /* noop */ } currentHandle = null; }
      if (provider) { try { provider.stop(); } catch { /* noop */ } }
      if (offlineEngine) { try { offlineEngine.stop(); } catch { /* noop */ } }
      clearHighlights();
      flushSave();
      offlineCv = null;
      if (opt.saveProgress !== false) saveReadingPos();
      if (stopAtChapterEnd) {
        stopAtChapterEnd = false;
        if (sleepSel) sleepSel.value = '0';
        updateSleepChip();
      }
      setStatus(message || '已停止');
      syncBar();
    };

    /**
     * 跳句。不直接改 cursor——那会和播放循环里的 cursor++ 打架。
     * 这里只登记目标，然后取消当前句，让循环自己在顶端接住。
     * @param {number} delta
     */
    const seek = (delta) => {
      if (!running || queue.length === 0) return;
      const target = Math.min(queue.length - 1, Math.max(0, cursor + delta));
      if (target === cursor) return;
      if (offlineMode()) { offlineSeekTo(target); return; }
      pendingSeek = target;
      paused = false;
      if (currentHandle) {
        try { currentHandle.cancel(); } catch { /* noop */ }
      }
      syncBar();
    };

    /**
     * 按段落跳。段落边界由 queue.js 的 blockTarget 算，
     * 这里只负责把结果交给播放循环（同样走 pendingSeek，不和 cursor++ 抢）。
     * @param {number} delta
     */
    const seekBlock = (delta) => {
      if (!running || queue.length === 0) return;
      const target = blockTarget(queue, cursor, delta);
      if (target < 0) {
        setStatus(delta > 0 ? '已是本章最后一段' : '已是本章第一段');
        return;
      }
      if (target === cursor) return;
      if (offlineMode()) { offlineSeekTo(target); return; }
      pendingSeek = target;
      paused = false;
      if (currentHandle) {
        try { currentHandle.cancel(); } catch { /* noop */ }
      }
      syncBar();
    };

    // ── 离线连续播放会话 ────────────────────────────────
    const offlineStatusText = () => '离线音频 · 第 ' + (chapterIndex + 1) + ' 章 · '
      + Math.min(cursor + 1, Math.max(1, queue.length)) + '/' + queue.length + ' 句';

    const stopOfflineTick = () => {
      if (offlineTick) { clearInterval(offlineTick); offlineTick = 0; }
    };

    const findOfflineSentence = (ms) => {
      let lo = 0;
      let hi = queue.length - 1;
      let ans = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const t = Number(queue[mid].startMs) || 0;
        if (t <= ms) { ans = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return ans;
    };

    const updateOfflineMediaPosition = (ms, force) => {
      if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
      if (!navigator.mediaSession.setPositionState) return;
      const now = Date.now();
      if (!force && now - lastMediaPosAt < 900) return;
      lastMediaPosAt = now;
      try {
        const dur = offlineEngine ? offlineEngine.durationMs() : 0;
        if (!(dur > 0)) return;
        const pos = Math.max(0, Math.min(dur / 1000, (Number(ms) || 0) / 1000));
        const rate = offlineEngine ? offlineEngine.getRateFactor() : 1;
        navigator.mediaSession.setPositionState({ duration: dur / 1000, playbackRate: rate > 0 ? rate : 1, position: pos });
      } catch { /* 不支持位置状态时忽略 */ }
    };

    const offlineTickStep = () => {
      if (!running || paused || !offlineMode() || !offlineEngine) return;
      const ms = offlineEngine.currentTimeMs();
      if (!Number.isFinite(ms)) return;
      const idx = findOfflineSentence(ms);
      if (idx >= 0 && idx < queue.length && idx !== cursor) {
        cursor = idx;
        if (offlineCv) highlightSentence(offlineCv, queue[cursor]);
        setStatus(offlineStatusText());
        queueSave();
      }
      updateOfflineMediaPosition(ms, false);
    };

    const startOfflineTick = () => {
      stopOfflineTick();
      offlineTick = setInterval(offlineTickStep, 80);
    };

    const offlineSeekTo = (target) => {
      if (!offlineEngine || target < 0 || target >= queue.length) return;
      const item = queue[target];
      cursor = target;
      if (offlineCv) highlightSentence(offlineCv, item);
      const ms = offlineEngine.seekMsFor(chapterIndex, item.startMs);
      offlineEngine.seekToMs(ms);
      updateOfflineMediaPosition(ms, true);
      setStatus(paused ? '已暂停' : offlineStatusText());
      queueSave();
      syncBar();
    };

    const playFromOffline = async (from, id, startOverrideMs) => {
      cursor = Math.max(0, Math.min(queue.length - 1, from));
      ctx.events.emit('tts:chapter', chapterIndex);
      updateMediaMetadata();
      const cv = await ctx.view.ensureChapter(chapterIndex);
      if (id !== runId) return;
      if (!cv) { stop('章节不可用'); return; }
      offlineCv = cv;
      const item = queue[cursor];
      if (!item) { handleOfflineChapterEnd(id); return; }
      highlightSentence(cv, item);
      setStatus('离线音频 · 正在准备…');
      queueSave();
      try {
        const engine = ensureOfflineEngine();
        await engine.ensureReady(chapterIndex, (done, total) => {
          if (id !== runId || paused) return;
          if (total > 0 && done < total) setStatus('离线音频 · 载入 ' + done + '/' + total);
        });
        if (id !== runId) return;
        if (!engine.hasChapter(chapterIndex)) {
          setStatus('本章没有离线音频');
          ctx.ui.toast('本章没有离线音频，请先在「设置 → 朗读 → 离线音频」导入导出的音频包');
          stop('离线音频不可用');
          return;
        }
        const entry = engine.getEntry(chapterIndex);
        const opts = voiceOpts();
        const factor = offlineRateFactor(entry && entry.exportedRate);
        engine.setRate(factor);
        engine.setVolume(opts.volume);
        engine.setEnhance(offlineEnhanceOn());
        const seq = ++offlinePlaySeq;
        let startMs;
        if (Number.isFinite(startOverrideMs)) {
          // 断点续读：只有落在当前句附近才沿用精确位置，否则退回句首
          const lo = Math.max(0, item.startMs - 500);
          const hi = Math.min(entry.durationMs || item.endMs + 1000, item.endMs + 1000);
          startMs = (startOverrideMs >= lo && startOverrideMs <= hi)
            ? startOverrideMs
            : engine.seekMsFor(chapterIndex, item.startMs);
        } else {
          startMs = engine.seekMsFor(chapterIndex, item.startMs);
        }
        if (id !== runId) return;
        await engine.play({
          chapterIndex,
          startMs,
          rateFactor: factor,
          onEnded: () => {
            if (id === runId && seq === offlinePlaySeq) handleOfflineChapterEnd(id);
          },
          onError: (err) => {
            if (id !== runId || seq !== offlinePlaySeq) return;
            stopOfflineTick();
            stop('离线音频不可用');
            ctx.ui.toast('离线音频播放失败：' + String((err && err.message) || err || '未知错误').slice(0, 120));
          },
        });
        if (id !== runId || seq !== offlinePlaySeq) return;
        if (paused) engine.pause();
        else setStatus(offlineStatusText());
        startOfflineTick();
        offlineTickStep();
        queueSave();
      } catch (err) {
        if (id !== runId) return;
        console.warn('[reader] 离线音频播放失败', err);
        stop('离线音频不可用');
        ctx.ui.toast('离线音频播放失败：' + String((err && err.message) || err || '未知错误').slice(0, 120));
      }
    };

    const handleOfflineChapterEnd = async (id) => {
      if (id !== runId) return;
      stopOfflineTick();
      if (stopAtChapterEnd) {
        stopAtChapterEnd = false;
        if (sleepSel) sleepSel.value = '0';
        updateSleepChip();
        cursor = queue.length;
        stop('已读完本章');
        ctx.ui.toast('已读完本章，朗读自动停止');
        return;
      }
      if (chapterIndex < ctx.view.count - 1) {
        chapterIndex++;
        cursor = 0;
        selfScrollAt = Date.now();
        ctx.view.scrollToIndex(chapterIndex);
        const cv = await ctx.view.ensureChapter(chapterIndex);
        if (id !== runId) return;
        if (!cv) { stop('章节不可用'); return; }
        queue = await loadChapterQueue(cv, chapterIndex);
        if (id !== runId) return;
        if (!queue) {
          queue = [];
          stop('下一章没有离线音频');
          ctx.ui.toast('第 ' + (chapterIndex + 1) + ' 章没有离线音频，朗读已停止');
          return;
        }
        if (!queue.length) {
          stop('这一章没有可读的正文');
          return;
        }
        await playFromOffline(0, id);
        return;
      }
      queue = [];
      stop('全书读完');
      clearTtsPos(ctx.book.id).catch(() => { /* noop */ });
      savedPos = null;
      syncBar();
      ctx.ui.toast('全书读完了');
    };
    /**
     * 念一句。失败重试一次（多半是连接抖动），仍失败就停止朗读，
     * 停在这一句等待用户重试，不跳过任何句子。
     * @param {any} item
     * @param {any} cv
     * @param {number} id
     * @returns {Promise<true|false|'fatal'|'failed'>} fatal 表示语音服务整体不可用，failed 表示本句失败需停止
     */
    const speakItem = async (item, cv, id) => {
      let lastMsg = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        if (id !== runId) return false;

        let p;
        try {
          p = await ensureProvider();
        } catch (err) {
          if (id !== runId) return false;
          const label = currentProviderDef().fullLabel || currentProviderDef().label;
          const msg = String((err && err.message) || err || '未知错误');
          setStatus(label + ' 朗读服务不可用');
          ctx.ui.toast(label + ' 朗读服务不可用：' + msg.slice(0, 80));
          return 'fatal';
        }

        if (id !== runId) return false;
        const opts = voiceOpts();
        // 预取下一句，消掉句间停顿
        if (queue[cursor + 1]) p.warm(queue[cursor + 1].text, opts);

        try {
          const handle = await p.speak(item.text, {
            ...opts,
            onWord: (charIndex, word) => {
              if (!word) return;
              const range = cv.rangeAt(item.block, item.start + charIndex, word.length);
              if (range) ctx.highlights.set(CHANNELS.WORD, [range]);
            },
          });
          if (id !== runId || pendingSeek !== null) {
            handle.cancel();
            return false;
          }
          currentHandle = handle;
          if (!paused) handle.resume();
          await handle.done;
          if (id !== runId) return false;
          currentHandle = null;
          return true;
        } catch (err) {
          if (id !== runId) return false;
          currentHandle = null;
          console.warn('[reader] 朗读中断', err);
          lastMsg = String((err && err.message) || err || '未知错误');
          // 鉴权/开通/参数这类致命错误重试和继续下一句都没有意义，
          // 否则整章每一句都会再撞一次 401，日志刷屏。
          if (err && err.fatal) {
            const label = currentProviderDef().fullLabel || currentProviderDef().label;
            const msg = String((err && err.message) || err || '未知错误');
            setStatus(label + ' 朗读失败');
            ctx.ui.toast(label + '：' + msg.slice(0, 200));
            return 'fatal';
          }
        }
      }
      setStatus('这一句朗读失败，已停止');
      if (lastMsg) ctx.ui.toast('朗读失败：' + lastMsg.slice(0, 200));
      return 'failed';
    };

    /**
     * @param {number} from
     * @param {number} id
     */
    const playFrom = async (from, id) => {
      if (offlineMode()) return playFromOffline(from, id);
      cursor = from;
      // 目录据此展开当前章的分支；只在实际开始念某一章时发
      ctx.events.emit('tts:chapter', chapterIndex);
      updateMediaMetadata();
      while (id === runId && cursor < queue.length) {
        const item = queue[cursor];
        const cv = await ctx.view.ensureChapter(chapterIndex);
        if (id !== runId) return;
        if (!cv) { stop('章节不可用'); return; }

        highlightSentence(cv, item);
        if (!paused) setStatus((offlineMode() ? '离线音频 · ' : '') + `第 ${chapterIndex + 1} 章 · ${cursor + 1}/${queue.length} 句`);
        queueSave();

        const result = await speakItem(item, cv, id);
        if (id !== runId) return;
        if (result === 'fatal') { stop(offlineMode() ? '离线音频不可用' : ((currentProviderDef().fullLabel || currentProviderDef().label) + ' 朗读服务不可用')); return; }
        if (result === 'failed') { stop('这一句朗读失败，已停止'); return; }

        if (pendingSeek !== null) {
          cursor = pendingSeek;
          pendingSeek = null;
        } else {
          cursor++;
        }
      }

      if (id !== runId) return;

      if (stopAtChapterEnd) {
        stopAtChapterEnd = false;
        if (sleepSel) sleepSel.value = '0';
        updateSleepChip();
        stop('已读完本章');
        ctx.ui.toast('已读完本章，朗读自动停止');
        return;
      }

      // 本章读完，自动进入下一章
      if (chapterIndex < ctx.view.count - 1) {
        chapterIndex++;
        selfScrollAt = Date.now();
        ctx.view.scrollToIndex(chapterIndex);
        const cv = await ctx.view.ensureChapter(chapterIndex);
        if (id !== runId) return;
        if (!cv) { stop('章节不可用'); return; }
        queue = await loadChapterQueue(cv, chapterIndex);
        if (id !== runId) return;
        if (!queue) {
          queue = [];
          stop('下一章没有离线音频');
          ctx.ui.toast('第 ' + (chapterIndex + 1) + ' 章没有离线音频，朗读已停止');
          return;
        }
        await playFrom(0, id);
      } else {
        // 先把队列清空，这样 stop 里的"停止时保存断点"就不会把
        // 刚读完的位置又写回去，和后面的 clearTtsPos 抢执行顺序
        queue = [];
        stop('全书读完');
        clearTtsPos(ctx.book.id).catch(() => { /* noop */ });
        savedPos = null;
        syncBar();
        ctx.ui.toast('全书读完了');
      }
    };

    /**
     * 起点解析：优先用选中文字，其次视口顶部。
     *
     * 这里必须缓存上一次有效选区：点控制条上的按钮会把选区折叠掉，
     * 等 click 事件到达时 getSelection() 已经是空的了，
     * "选中一段再点朗读"会变成"从视口顶部开始"。
     *
     * @returns {{chapterIndex:number, block:number, offset:number, cached?:boolean}|null}
     */
    const selectionHit = () => {
      const active = ctx.view.selection();
      if (active) {
        const hit = active.view.locate(active.range.startContainer, active.range.startOffset);
        if (hit) return { chapterIndex: active.index, block: hit.block, offset: hit.offset };
      }

      // 选区刚被按钮点掉，用缓存的
      if (lastRange && Date.now() - lastRange.at < 60000) {
        const found = ctx.view.chapterViewContaining(lastRange.node);
        if (found) {
          const hit = found.view.locate(lastRange.node, lastRange.offset);
          if (hit) {
            return { chapterIndex: found.index, block: hit.block, offset: hit.offset, cached: true };
          }
        }
      }
      return null;
    };

    /** @param {{hit?:any}} [opt] */
    const start = async (opt = {}) => {
      if (running) { togglePause(); return; }
      showBar();
      if (offlineMode()) {
        try { ensureOfflineEngine().primeAudio(); } catch { /* noop */ }
      }

      const hit = opt.hit || selectionHit();
      // 缓存只消费一次：用过之后连按播放应该回到"从视口开始"
      if (hit && hit.cached) lastRange = null;

      const id = ++runId;
      chapterIndex = hit ? hit.chapterIndex : ctx.view.currentIndex();
      queue = [];
      running = true;
      paused = false;
      pendingSeek = null;
      setStatus('准备中…');
      try {
        const cv = await ctx.view.ensureChapter(chapterIndex);
        if (id !== runId) return;
        if (!cv) throw new Error('当前章节尚未就绪');

        queue = await loadChapterQueue(cv, chapterIndex);
        if (id !== runId) return;
        if (!queue) throw new Error('本章没有离线音频，请先在「设置 → 朗读 → 离线音频」导入导出包');
        if (queue.length === 0) throw new Error('这一章没有可读的正文');

        const startAt = hit
          ? indexAtOffset(queue, hit.block, hit.offset)
          : viewportStart(cv, queue);

        await playFrom(startAt, id);
      } catch (err) {
        if (id !== runId) return;
        stop('无法朗读：' + (err && err.message));
        ctx.ui.toast('无法朗读：' + (err && err.message));
      }
    };

    /** 从上次停下的地方继续 */
    const resumeSaved = async () => {
      if (!savedPos || running) return;
      const target = Math.min(ctx.view.count - 1, Math.max(0, savedPos.chapterIndex));
      showBar();
      if (offlineMode()) {
        try { ensureOfflineEngine().primeAudio(); } catch { /* noop */ }
      }
      const id = ++runId;
      chapterIndex = target;
      queue = [];
      running = true;
      paused = false;
      pendingSeek = null;
      setStatus('续读中…');
      try {
        if (target !== ctx.view.currentIndex()) {
          selfScrollAt = Date.now();
          await ctx.view.goto(target);
        }
        if (id !== runId) return;
        const cv = await ctx.view.ensureChapter(target);
        if (id !== runId) return;
        if (!cv) throw new Error('章节尚未就绪');

        queue = await loadChapterQueue(cv, target);
        if (id !== runId) return;
        if (!queue) throw new Error('本章没有离线音频，请先在「设置 → 朗读 → 离线音频」导入导出包');
        if (queue.length === 0) throw new Error('这一章没有可读的正文');

        const idx = Math.max(0, findResumeIndex(queue, savedPos));
        if (offlineMode()) {
          const off = Number(savedPos.offsetMs);
          await playFromOffline(idx, id, Number.isFinite(off) ? off : undefined);
        } else {
          await playFrom(idx, id);
        }
      } catch (err) {
        if (id !== runId) return;
        stop('无法续读：' + (err && err.message));
      }
    };

    const togglePause = () => {
      if (!running) return;
      paused = !paused;
      if (offlineMode()) {
        if (offlineEngine) {
          if (paused) offlineEngine.pause();
          else offlineEngine.resume();
        }
        setStatus(paused ? '已暂停' : offlineStatusText());
        if (!paused) offlineTickStep();
      } else {
        if (currentHandle) {
          if (paused) currentHandle.pause();
          else currentHandle.resume();
        }
        setStatus(paused ? '已暂停' : '朗读中');
      }
      if (paused) {
        flushSave();
        saveReadingPos();
      }
      syncBar();
    };

    const playPause = () => {
      if (running) togglePause();
      else start();
    };

    const downloadBlob = (name, blob) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    };

    const buildWav = (buffers, channels, sampleRate, totalFrames) => {
      const dataSize = totalFrames * channels * 2;
      const ab = new ArrayBuffer(44 + dataSize);
      const view = new DataView(ab);
      const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + dataSize, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, channels, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * channels * 2, true);
      view.setUint16(32, channels * 2, true);
      view.setUint16(34, 16, true);
      writeStr(36, 'data');
      view.setUint32(40, dataSize, true);
      let frameOff = 0;
      for (const rec of buffers) {
        const buf = rec.buf;
        const chData = [];
        for (let c = 0; c < channels; c++) chData.push(buf.getChannelData(Math.min(c, buf.numberOfChannels - 1)));
        for (let i = 0; i < buf.length; i++) {
          for (let c = 0; c < channels; c++) {
            const sample = Math.max(-1, Math.min(1, chData[c][i]));
            view.setInt16(44 + ((frameOff + i) * channels + c) * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
          }
        }
        frameOff += buf.length;
      }
      return new Blob([ab], { type: 'audio/wav' });
    };

    /** 导出当前章节为 WAV（解码后拼接 PCM）与逐句时间戳 JSON */
    const exportChapterAudio = async () => {
      if (exporting) return;
      if (offlineMode()) {
        ctx.ui.toast('离线音频模式下不需要再导出，请先在「设置 → 朗读」切回在线语音');
        return;
      }
      const idx = ctx.view.currentIndex();
      const exportBtn = bar ? bar.querySelector('[data-act="export"]') : null;
      exporting = true;
      if (exportBtn instanceof HTMLButtonElement) exportBtn.disabled = true;
      if (running) stop('已停止，准备导出');
      showBar();
      let ac = null;
      try {
        const cv = await ctx.view.ensureChapter(idx);
        if (!cv) throw new Error('当前章节尚未就绪');
        const q = buildQueue(cv, { skipNotes: skipNotes() });
        if (!q.length) throw new Error('本章没有可导出的文字');
        const p = await ensureProvider();
        const opts = voiceOpts();
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtor) throw new Error('当前浏览器不支持音频解码');
        ac = new AudioCtor();
        const buffers = [];
        const sentences = [];
        let acc = 0;
        for (let i = 0; i < q.length; i++) {
          setStatus('导出中：合成 ' + (i + 1) + '/' + q.length);
          const res = await p.synthesize(q[i].text, opts);
          const ab2 = await res.blob.arrayBuffer();
          const buf = await ac.decodeAudioData(ab2.slice(0));
          buffers.push({ buf, item: q[i] });
          sentences.push({
            index: i,
            chapterIndex: idx,
            block: q[i].block,
            start: q[i].start,
            end: q[i].end,
            text: q[i].text,
            startMs: Math.round(acc * 1000),
            endMs: Math.round((acc + buf.duration) * 1000),
          });
          acc += buf.duration;
        }
        if (!buffers.length) throw new Error('没有合成出音频');
        setStatus('正在生成 WAV…');
        const channels = buffers.reduce((m, b) => Math.max(m, b.buf.numberOfChannels), 1);
        const sampleRate = buffers[0].buf.sampleRate;
        const totalFrames = buffers.reduce((n, b) => n + b.buf.length, 0);
        const wav = buildWav(buffers, channels, sampleRate, totalFrames);
        const safe = String(ctx.book.meta.title || 'book').replace(/[\\/:*?"<>|]/g, '_');
        const base = safe + '-第' + (idx + 1) + '章';
        downloadBlob(base + '.wav', wav);
        const entry = ctx.book.toc.find((t) => t.chapterIndex === idx);
        const meta = {
          book: { id: ctx.book.id, title: ctx.book.meta.title, creator: ctx.book.meta.creator || '' },
          chapter: { index: idx, title: (entry && entry.label) || ('第 ' + (idx + 1) + ' 章') },
          voice: opts.voice,
          rate: opts.rate,
          volume: opts.volume,
          pitch: opts.pitch,
          sampleRate,
          durationMs: Math.round(acc * 1000),
          exportedAt: new Date().toISOString(),
          sentences,
        };
        downloadBlob(base + '.json', new Blob([JSON.stringify(meta, null, 2)], { type: 'application/json;charset=utf-8' }));
        setStatus('已导出 WAV 与时间戳');
        ctx.ui.toast('已导出本章音频与时间戳');
      } catch (err) {
        console.warn('[reader] 导出音频失败', err);
        setStatus('导出失败');
        ctx.ui.toast('导出失败：' + String((err && err.message) || err).slice(0, 120));
      } finally {
        exporting = false;
        if (exportBtn instanceof HTMLButtonElement) exportBtn.disabled = false;
        if (ac) { try { ac.close(); } catch { /* noop */ } }
      }
    };

    // ── 控制条绑定 ──────────────────────────────────────
    if (rateSel) {
      for (let i = -5; i <= 6; i++) {
        const val = i / 10;
        const o = document.createElement('option');
        o.value = String(val);
        o.textContent = (1 + val).toFixed(1) + 'x';
        rateSel.appendChild(o);
      }
      rateSel.value = String(ctx.settings.get().ttsRate || 0);
      rateSel.addEventListener('change', () => {
        ctx.settings.set({ ttsRate: Number(rateSel.value) });
        // 语速只影响后续句子，正在播的这句不打断
      });
    }

    if (voiceSel) {
      refreshVoiceOptions();
      voiceSel.addEventListener('change', () => {
        ctx.settings.set({ ttsVoice: voiceSel.value });
      });
    }

    // 设置面板切换提供方或音色时，同步控制条与提供方实例
    d.add(ctx.settings.subscribe((patch) => {
      if ('ttsProvider' in patch) {
        if (running) stop('已切换朗读服务');
        disposeProvider();
        disposeOfflineEngine();
        const def = currentProviderDef();
        const cur = ctx.settings.get().ttsVoice;
        if (!def.voices.some((v) => v.id === cur)) {
          ctx.settings.set({ ttsVoice: def.defaultVoice });
        }
        refreshVoiceOptions();
        if (offlineMode()) preloadOffline();
      } else if ('ttsVoice' in patch) {
        refreshVoiceOptions();
      }
      if (offlineEngine) {
        if ('ttsRate' in patch) {
          const e = offlineEngine.getEntry(chapterIndex);
          offlineEngine.setRate(offlineRateFactor(e && e.exportedRate));
        }
        if ('ttsVolume' in patch) offlineEngine.setVolume(Number(ctx.settings.get().ttsVolume) || 1);
        if ('ttsOfflineEnhance' in patch) offlineEngine.setEnhance(offlineEnhanceOn());
      }
    }));

    // 设置面板导入/移除离线音频后，重建引擎并重新整本预载
    d.add(ctx.events.on('tts:offline-changed', () => {
      if (running && offlineMode()) stop('离线音频已更新');
      disposeOfflineEngine();
      if (offlineMode()) preloadOffline();
    }));

    if (sleepSel) {
      for (const m of SLEEP_CHOICES) {
        const o = document.createElement('option');
        o.value = String(m);
        o.textContent = m === 0 ? '不定时' : m + ' 分钟';
        sleepSel.appendChild(o);
      }
      const chapterOpt = document.createElement('option');
      chapterOpt.value = 'chapter';
      chapterOpt.textContent = '读完本章';
      sleepSel.appendChild(chapterOpt);
      sleepSel.value = '0';
      sleepSel.addEventListener('change', () => {
        const v = sleepSel.value;
        setSleep(v === 'chapter' ? 'chapter' : (Number(v) || 0));
      });
    }

    if (bar) {
      d.listen(bar, 'click', (ev) => {
        const target = ev.target instanceof Element ? ev.target.closest('[data-act]') : null;
        if (!target) return;
        switch (target.getAttribute('data-act')) {
          case 'toggle':
            playPause();
            break;
          case 'stop':
            stop();
            break;
          case 'prev':
            seekBlock(-1);
            break;
          case 'next':
            seekBlock(1);
            break;
          case 'back':
            seek(-1);
            break;
          case 'fwd':
            seek(1);
            break;
          case 'resume':
            resumeSaved();
            break;
          case 'export':
            exportChapterAudio();
            break;
          case 'close':
            stop();
            hideBar();
            break;
          default:
            break;
        }
      });
    }

    d.add(ctx.ui.addToolbarButton({
      id: 'tts',
      label: '朗读',
      title: '朗读 (t)',
      onClick: toggleBar,
    }));

    // 记录选区。只存节点和偏移，不做 locate：
    // selectionchange 触发极其频繁，解析成本留到真正点"开始"那一刻
    d.listen(document, 'selectionchange', () => {
      const active = ctx.view.selection();
      if (!active) return;
      lastRange = { node: active.range.startContainer, offset: active.range.startOffset, at: Date.now() };
    });

    d.add(ctx.events.on('tts:play-pause', playPause));

    // T 键保留开始 / 停止，与空格的暂停 / 继续分开。
    d.add(ctx.events.on('tts:toggle', () => {
      if (running) stop();
      else start();
    }));

    // 用户手动翻到别的章时停止朗读，避免"声音跟着走但高亮留在原地"。
    // 但自己滚动造成的章节切换要放过，否则读到章末会被自己掐掉。
    d.add(ctx.events.on('view:chapter', () => {
      if (!running) return;
      if (Date.now() - selfScrollAt < 900) return;
      if (ctx.view.currentIndex() !== chapterIndex) stop('已停止', { saveProgress: false });
    }));

    /**
     * 离开页面 / 切到后台：断点和阅读进度一起落。
     * 只落断点的话，重开这本书会落在视口顶部——
     * 而朗读多数时候并不滚动页面，视口顶部可能比正在念的句子靠前好几段。
     */
    const flushAll = () => { flushSave(); saveReadingPos(); };
    d.listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden' && running) flushAll();
      else if (document.visibilityState === 'visible' && running && offlineMode()) offlineTickStep();
    });
    d.listen(window, 'pagehide', () => { if (running) flushAll(); });

    // 返回书架前再落一次盘，正在播就以"正在念的那一句"为准。
    // 暂停状态不写：暂停那一刻已经写过，之后用户可能又翻到别处去了，
    // 再拿旧句子覆盖会把阅读进度拖回句子所在的地方。
    d.add(ctx.flush.register(() => (running && !paused
      ? Promise.all([flushSave(), saveReadingPos()])
      : undefined)));

    if (offlineMode()) preloadOffline();

    // 恢复上次的断点，只为让"续读"按钮出现，不自动开始播放
    const rec = await loadTtsPos(ctx.book.id).catch(() => null);
    if (rec) {
      savedPos = rec;
      syncBar();
    }

    // 控制条默认展开：一进来就能看见"开始 / 续读"，不必先去顶栏找朗读按钮。
    // 用户收起后不再自动弹回，下一次要它出来得自己点按钮或按 t。
    // 状态行只写条上的那行字，不动顶栏状态——那里留给章节和进度。
    if (bar) {
      if (rec && barText) barText.textContent = '上次读到第 ' + (rec.chapterIndex + 1) + ' 章';
      showBar();
    }

    d.add(() => {
      stop();
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try { navigator.mediaSession.playbackState = 'none'; } catch { /* noop */ }
      }
      if (sleepTick) { clearInterval(sleepTick); sleepTick = 0; }
      disposeProvider();
      disposeOfflineEngine();
      hideBar();
    });

    return d;
  },
};
