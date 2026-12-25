/**
 * 阅读设置面板：主题、字号、行距、字体、版心宽度、缩进。
 *
 * 所有改动都只写 CSS 变量（见 render/theme.js），
 * 唯一需要额外通知虚拟列表的是"会影响章节高度的项"，改完要作废已测高度。
 */

import { Disposable } from './registry.js';
import { THEMES } from '../render/theme.js';
import { PROVIDERS } from './tts/providers/index.js';
import { ALIYUN_ENDPOINTS } from './tts/providers/aliyun.js';
import { getOfflineBook, deleteOfflineBook, formatBytes } from './tts/offline/store.js';
import { importZipFile, importChapterFiles } from './tts/offline/import.js';

/** 这些项一变，已测的章节高度就全部作废 */
const HEIGHT_AFFECTING = new Set(['fontSize', 'lineHeight', 'fontFamily', 'customFont', 'fontWeight', 'letterSpacing', 'paragraphGap', 'indent', 'maxWidth', 'pageMargin', 'columns']);

/** 缓存占用刷新的防抖句柄，跨渲染保留 */
let cacheRefreshTimer = 0;

export const settingsFeature = {
  id: 'settings',
  deps: [],

  /** @param {any} ctx */
  activate(ctx) {
    const d = new Disposable();

    /** @param {HTMLElement} container */
    const render = (container) => {
      container.replaceChildren();
      const s = ctx.settings.get();

      const group = (title) => {
        const g = document.createElement('div');
        g.className = 'setting-group';
        const h = document.createElement('div');
        h.className = 'setting-title';
        h.textContent = title;
        g.appendChild(h);
        container.appendChild(g);
        return g;
      };

      // 主题
      const themeGroup = group('主题');
      const themeRow = document.createElement('div');
      themeRow.className = 'theme-row';
      for (const [key, theme] of Object.entries(THEMES)) {
        const btn = document.createElement('button');
        btn.className = 'theme-swatch' + (s.theme === key ? ' active' : '');
        btn.title = theme.name;
        if (key === 'auto') {
          btn.style.background = 'linear-gradient(135deg, #ffffff 50%, #121212 50%)';
          btn.style.color = '#888';
          btn.style.borderColor = '#bdbdbd';
        } else {
          btn.style.background = theme.bg;
          btn.style.color = theme.text;
          btn.style.borderColor = theme.border;
        }
        btn.textContent = theme.name;
        btn.addEventListener('click', () => {
          ctx.settings.set({ theme: key });
          for (const el of themeRow.children) el.classList.remove('active');
          btn.classList.add('active');
        });
        themeRow.appendChild(btn);
      }
      themeGroup.appendChild(themeRow);

      // 字号
      const sizeGroup = group('字号');
      sizeGroup.appendChild(slider({
        min: 12, max: 34, step: 1, value: s.fontSize, suffix: 'px',
        onInput: (v) => ctx.settings.set({ fontSize: v }),
      }));

      const lineGroup = group('行距');
      lineGroup.appendChild(slider({
        min: 1.2, max: 2.4, step: 0.05, value: s.lineHeight, suffix: '',
        onInput: (v) => ctx.settings.set({ lineHeight: v }),
      }));

      const widthGroup = group('版心宽度');
      widthGroup.appendChild(slider({
        min: 480, max: 1100, step: 20, value: s.maxWidth, suffix: 'px',
        onInput: (v) => ctx.settings.set({ maxWidth: v }),
      }));

      const indentGroup = group('首行缩进');
      indentGroup.appendChild(slider({
        min: 0, max: 3, step: 0.5, value: s.indent, suffix: ' 字',
        onInput: (v) => ctx.settings.set({ indent: v }),
      }));

      const paraGroup = group('段间距');
      paraGroup.appendChild(slider({
        min: 0, max: 2.2, step: 0.05, value: s.paragraphGap, suffix: ' 字',
        onInput: (v) => ctx.settings.set({ paragraphGap: v }),
      }));

      const spacingGroup = group('字间距');
      spacingGroup.appendChild(slider({
        min: 0, max: 3, step: 0.05, value: s.letterSpacing || 0, suffix: 'px',
        onInput: (v) => ctx.settings.set({ letterSpacing: v }),
      }));

      const marginGroup = group('页边距');
      marginGroup.appendChild(slider({
        min: 8, max: 120, step: 4, value: s.pageMargin == null ? 28 : s.pageMargin, suffix: 'px',
        onInput: (v) => ctx.settings.set({ pageMargin: v }),
      }));

      // 字体
      const fontGroup = group('字体');
      const fontRow = document.createElement('div');
      fontRow.className = 'seg-row';
      for (const [key, label] of [['serif', '宋'], ['sans', '黑'], ['kai', '楷']]) {
        const b = document.createElement('button');
        b.className = 'seg' + (s.fontFamily === key ? ' active' : '');
        b.textContent = label;
        b.addEventListener('click', () => {
          ctx.settings.set({ fontFamily: key });
          for (const el of fontRow.children) el.classList.remove('active');
          b.classList.add('active');
        });
        fontRow.appendChild(b);
      }
      fontGroup.appendChild(fontRow);

      const weightRow = document.createElement('div');
      weightRow.className = 'seg-row';
      weightRow.style.marginTop = '8px';
      for (const [w, label] of [[400, '常规'], [500, '中等'], [600, '偏粗']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg' + (Number(s.fontWeight || 400) === w ? ' active' : '');
        b.textContent = label;
        b.addEventListener('click', () => {
          ctx.settings.set({ fontWeight: w });
          for (const el of weightRow.children) el.classList.remove('active');
          b.classList.add('active');
        });
        weightRow.appendChild(b);
      }
      fontGroup.appendChild(weightRow);

      const customFontField = document.createElement('label');
      customFontField.className = 'setting-field';
      customFontField.style.marginTop = '9px';
      const cfSpan = document.createElement('span');
      cfSpan.textContent = '自定义字体族（CSS font-family，可留空）';
      const cfInput = document.createElement('input');
      cfInput.type = 'text';
      cfInput.value = s.customFont || '';
      cfInput.placeholder = '例如 "LXGW WenKai", "Noto Serif SC", serif';
      cfInput.autocomplete = 'off';
      cfInput.spellcheck = false;
      cfInput.addEventListener('change', () => ctx.settings.set({ customFont: cfInput.value.trim() }));
      customFontField.append(cfSpan, cfInput);
      fontGroup.appendChild(customFontField);

      // ── 阅读模式 ──
      const modeGroup = group('阅读模式');
      const modeRow = document.createElement('div');
      modeRow.className = 'seg-row';
      for (const [key, label] of [['scroll', '连续滚动'], ['paged', '分页']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg' + ((s.viewMode || 'scroll') === key ? ' active' : '');
        b.textContent = label;
        b.addEventListener('click', () => {
          ctx.settings.set({ viewMode: key });
          for (const el of modeRow.children) el.classList.remove('active');
          b.classList.add('active');
        });
        modeRow.appendChild(b);
      }
      modeGroup.appendChild(modeRow);
      const colRow = document.createElement('div');
      colRow.className = 'seg-row';
      colRow.style.marginTop = '7px';
      for (const [key, label] of [[1, '单栏'], [2, '双栏（分页）']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg' + (Number(s.columns) === key ? ' active' : '');
        b.textContent = label;
        b.addEventListener('click', () => {
          ctx.settings.set({ columns: key });
          for (const el of colRow.children) el.classList.remove('active');
          b.classList.add('active');
        });
        colRow.appendChild(b);
      }
      modeGroup.appendChild(colRow);

      // ── 朗读 ──
      const ttsGroup = group('朗读');
      const rawPid = ctx.settings.get().ttsProvider;
      const pid = PROVIDERS[rawPid] ? rawPid : 'edge';
      const normalizeVoice = (providerId, voice) => {
        let v = String(voice || '').trim();
        if (providerId === 'volcengine' && v && !/_v3_uranus_bigtts$/i.test(v)
          && /(_moon_bigtts|_mars_bigtts|_uranus_bigtts)$/i.test(v)) {
          v = '';
        }
        return v || PROVIDERS[providerId].defaultVoice;
      };

      const provRow = document.createElement('div');
      provRow.className = 'seg-row';
      for (const def of Object.values(PROVIDERS)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg' + (pid === def.id ? ' active' : '');
        b.textContent = def.label;
        b.title = def.fullLabel;
        b.addEventListener('click', () => {
          if ((ctx.settings.get().ttsProvider || 'edge') === def.id) return;
          ctx.settings.set({ ttsProvider: def.id, ttsVoice: def.defaultVoice });
          render(container);
        });
        provRow.appendChild(b);
      }
      ttsGroup.appendChild(provRow);

      const provNote = document.createElement('div');
      provNote.className = 'setting-note';
      provNote.textContent = {
        edge: '无需配置。仅朗读时会把当前句发给微软语音服务合成。',
        volcengine: '只使用豆包语音合成大模型 3.0。填写新版控制台 API Key，并选择 3.0 音色；需在控制台开通「豆包语音合成模型 3.0」且账号有权使用所选音色。',
        tencent: '在腾讯云控制台开通语音合成，填写 SecretId / SecretKey；密钥只保存在本机浏览器。',
        aliyun: '填写 AppKey，并填 Token 或 AccessKey（AccessKey 会自动换取 Token 并缓存）。',
        offline: '使用「转音频」导出的整本 ZIP，或单章 WAV + JSON（一次可选择多章）；导入后完全离线播放，不联网。',
      }[pid];
      ttsGroup.appendChild(provNote);

      // ── 离线音频库（仅离线音频模式显示）──
      if (pid === 'offline') {
        const offlineWrap = document.createElement('div');
        offlineWrap.className = 'setting-fields';

        const info = document.createElement('div');
        info.className = 'setting-note';
        info.textContent = '读取离线音频库…';

        const btnRow = document.createElement('div');
        btnRow.className = 'seg-row';
        const zipBtn = document.createElement('button');
        zipBtn.type = 'button';
        zipBtn.className = 'seg';
        zipBtn.textContent = '导入整本 ZIP';
        const chapBtn = document.createElement('button');
        chapBtn.type = 'button';
        chapBtn.className = 'seg';
        chapBtn.textContent = '导入单章 WAV+JSON';
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'seg';
        removeBtn.textContent = '移除本书音频';
        btnRow.append(zipBtn, chapBtn, removeBtn);

        const zipInput = document.createElement('input');
        zipInput.type = 'file';
        zipInput.accept = '.zip,application/zip';
        zipInput.style.display = 'none';
        const enhRow = document.createElement('div');
        enhRow.className = 'seg-row';
        const enhBtn = document.createElement('button');
        enhBtn.type = 'button';
        enhBtn.className = 'seg';
        const paintEnh = () => {
          const on = ctx.settings.get().ttsOfflineEnhance === true;
          enhBtn.textContent = '人声增强：' + (on ? '开' : '关');
          enhBtn.classList.toggle('active', on);
          enhBtn.title = '开启后对离线音频加 75Hz 高通、轻压缩与限幅；关闭时只做响度归一与倍速';
        };
        enhBtn.addEventListener('click', () => {
          ctx.settings.set({ ttsOfflineEnhance: ctx.settings.get().ttsOfflineEnhance !== true });
          paintEnh();
        });
        paintEnh();
        const estBtn = document.createElement('button');
        estBtn.type = 'button';
        estBtn.className = 'seg';
        const paintEst = () => {
          const on = ctx.settings.get().ttsOfflineEstimateWords !== false;
          estBtn.textContent = '估算词高亮：' + (on ? '开' : '关');
          estBtn.classList.toggle('active', on);
          estBtn.title = '没有词级时间戳的音频包（旧版或非 Edge 导出）按分词与字符数估算逐词高亮时间；Edge 导出的包始终使用精确词时间戳';
        };
        estBtn.addEventListener('click', () => {
          ctx.settings.set({ ttsOfflineEstimateWords: ctx.settings.get().ttsOfflineEstimateWords === false });
          paintEst();
        });
        paintEst();
        enhRow.appendChild(enhBtn);
        enhRow.appendChild(estBtn);

        const offlineNote = document.createElement('div');
        offlineNote.className = 'setting-note';
        offlineNote.textContent = '整章连续播放、倍速不变调；默认按章节响度归一与行/词双层高亮，人声增强与估算词高亮按需开启。';

        const chapInput = document.createElement('input');
        chapInput.type = 'file';
        chapInput.accept = '.json,.wav,.mp3,application/json,audio/wav,audio/mpeg';
        chapInput.multiple = true;
        chapInput.style.display = 'none';

        offlineWrap.append(info, btnRow, enhRow, offlineNote, zipInput, chapInput);
        ttsGroup.appendChild(offlineWrap);

        const target = () => ({
          bookId: ctx.book.id,
          title: (ctx.book.meta && ctx.book.meta.title) || '',
          creator: (ctx.book.meta && ctx.book.meta.creator) || '',
        });
        const setBusy = (busy) => {
          zipBtn.disabled = busy;
          chapBtn.disabled = busy;
          removeBtn.disabled = busy;
        };
        const notifyOfflineChanged = () => {
          try { if (ctx.events && typeof ctx.events.emit === 'function') ctx.events.emit('tts:offline-changed'); } catch { /* noop */ }
        };
        const refreshOffline = async () => {
          try {
            const rec = await getOfflineBook(ctx.book.id);
            if (!rec || !Array.isArray(rec.chapters) || !rec.chapters.length) {
              info.textContent = '本书还没有导入离线音频。可导入「转音频」导出的整本 ZIP，或单章 WAV + JSON（每章一对 .wav/.mp3 与 .json）。';
              removeBtn.disabled = true;
              return;
            }
            const prov = rec.provider || {};
            const voiceLabel = [prov.label || prov.id || '', prov.voice && prov.voice !== 'offline' ? prov.voice : '']
              .filter(Boolean).join(' · ');
            const rate = Number(rec.tts && rec.tts.rate) || 0;
            info.textContent = '已导入 ' + rec.chapters.length + ' 章 · ' + formatBytes(rec.totalBytes)
              + ' · ' + (voiceLabel || '导出音频')
              + ' · 语速 ' + (rate >= 0 ? '+' : '') + rate.toFixed(1) + '×';
            removeBtn.disabled = false;
          } catch (err) {
            info.textContent = '离线音频库读取失败：' + String((err && err.message) || err);
          }
        };

        zipBtn.addEventListener('click', () => { zipInput.value = ''; zipInput.click(); });
        chapBtn.addEventListener('click', () => { chapInput.value = ''; chapInput.click(); });

        zipInput.addEventListener('change', async () => {
          const file = zipInput.files && zipInput.files[0];
          if (!file) return;
          setBusy(true);
          info.textContent = '正在导入 ' + file.name + '…';
          const t = target();
          try {
            let res;
            try {
              res = await importZipFile(file, t, { allowMismatch: false });
            } catch (err) {
              if (err && err.code === 'BOOK_MISMATCH') {
                const ok = window.confirm(
                  '这个音频包属于《' + (err.bookTitle || '未知书籍') + '》，与当前打开的《' + t.title
                  + '》不一致。仍要关联到当前书吗？',
                );
                if (!ok) throw new Error('已取消导入');
                res = await importZipFile(file, t, { allowMismatch: true });
              } else {
                throw err;
              }
            }
            const skipped = res.skipped && res.skipped.length
              ? '，跳过 ' + res.skipped.length + ' 章（' + res.skipped[0].reason + '）'
              : '';
            ctx.ui.toast('已导入离线音频：' + res.imported + ' 章' + skipped);
            await refreshOffline();
            notifyOfflineChanged();
          } catch (err) {
            const msg = String((err && err.message) || err || '未知错误');
            info.textContent = '导入失败：' + msg;
            ctx.ui.toast('导入失败：' + msg.slice(0, 120));
          } finally {
            setBusy(false);
            zipInput.value = '';
          }
        });

        chapInput.addEventListener('change', async () => {
          const files = chapInput.files ? Array.from(chapInput.files) : [];
          if (!files.length) return;
          setBusy(true);
          info.textContent = '正在导入单章音频…';
          const t = target();
          try {
            let res;
            try {
              res = await importChapterFiles(files, t, { allowMismatch: false });
            } catch (err) {
              if (err && err.code === 'BOOK_MISMATCH') {
                const ok = window.confirm(
                  '这些文件属于《' + (err.bookTitle || '未知书籍') + '》，与当前打开的《' + t.title
                  + '》不一致。仍要关联到当前书吗？',
                );
                if (!ok) throw new Error('已取消导入');
                res = await importChapterFiles(files, t, { allowMismatch: true });
              } else {
                throw err;
              }
            }
            const skipped = res.skipped && res.skipped.length
              ? '，跳过 ' + res.skipped.length + ' 个（' + res.skipped[0].reason + '）'
              : '';
            ctx.ui.toast('已导入离线音频：' + res.imported + ' 章' + skipped);
            await refreshOffline();
            notifyOfflineChanged();
          } catch (err) {
            const msg = String((err && err.message) || err || '未知错误');
            info.textContent = '导入失败：' + msg;
            ctx.ui.toast('导入失败：' + msg.slice(0, 120));
          } finally {
            setBusy(false);
            chapInput.value = '';
          }
        });

        removeBtn.addEventListener('click', async () => {
          if (!window.confirm('确定移除当前书已导入的全部离线音频吗？')) return;
          setBusy(true);
          try {
            await deleteOfflineBook(ctx.book.id);
            ctx.ui.toast('已移除本书离线音频');
            notifyOfflineChanged();
          } catch (err) {
            ctx.ui.toast('移除失败：' + String((err && err.message) || err));
          } finally {
            setBusy(false);
            await refreshOffline();
          }
        });

        refreshOffline();
      }

      const inputRow = (labelText, key, opt = {}) => {
        const wrap = document.createElement('label');
        wrap.className = 'setting-field';
        const span = document.createElement('span');
        span.textContent = labelText;
        const input = document.createElement('input');
        input.type = opt.type || 'text';
        input.value = ctx.settings.get()[key] || '';
        input.placeholder = opt.placeholder || '';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.addEventListener('change', () => {
          ctx.settings.set({ [key]: input.value.trim() });
        });
        wrap.append(span, input);
        return wrap;
      };

      const selectRow = (labelText, key, options, forcedCur = '') => {
        const wrap = document.createElement('label');
        wrap.className = 'setting-field';
        const span = document.createElement('span');
        span.textContent = labelText;
        const sel = document.createElement('select');
        const cur = forcedCur || ctx.settings.get()[key] || options[0].id;
        const opts = options.slice();
        if (cur && !opts.some((o) => o.id === cur)) opts.push({ id: cur, label: cur + '（自定义）' });
        for (const o of opts) {
          const op = document.createElement('option');
          op.value = o.id;
          op.textContent = o.label;
          sel.appendChild(op);
        }
        sel.value = cur;
        sel.addEventListener('change', () => ctx.settings.set({ [key]: sel.value }));
        wrap.append(span, sel);
        return wrap;
      };

      const fields = document.createElement('div');
      fields.className = 'setting-fields';
      if (pid === 'volcengine') {
        fields.append(
          inputRow('API Key（新版控制台）', 'ttsVolcApiKey', { type: 'password', placeholder: '新版豆包语音控制台 → API Key 管理' }),
          selectRow('音色（3.0）', 'ttsVoice', PROVIDERS.volcengine.voices, normalizeVoice('volcengine', s.ttsVoice))
        );
      } else if (pid === 'tencent') {
        fields.append(
          inputRow('SecretId', 'ttsTencentSecretId', { placeholder: '腾讯云 API 密钥 SecretId' }),
          inputRow('SecretKey', 'ttsTencentSecretKey', { type: 'password', placeholder: '腾讯云 API 密钥 SecretKey' }),
          inputRow('Region', 'ttsTencentRegion', { placeholder: 'ap-guangzhou' }),
          inputRow('音色 ID（可自定义）', 'ttsVoice', { placeholder: '1001' })
        );
      } else if (pid === 'aliyun') {
        fields.append(
          inputRow('AppKey', 'ttsAliAppKey', { placeholder: '智能语音交互项目 AppKey' }),
          inputRow('Token（可留空）', 'ttsAliToken', { type: 'password', placeholder: '已有 Token 可直接填这里' }),
          inputRow('AccessKey ID（可选）', 'ttsAliAccessKeyId', { placeholder: '用于自动换取 Token' }),
          inputRow('AccessKey Secret（可选）', 'ttsAliAccessKeySecret', { type: 'password', placeholder: '用于自动换取 Token' }),
          selectRow('服务地域', 'ttsAliEndpoint', ALIYUN_ENDPOINTS),
          inputRow('音色 ID（可自定义）', 'ttsVoice', { placeholder: 'xiaoyun' })
        );
      }
      if (fields.childElementCount) ttsGroup.appendChild(fields);

      // 测试按钮：用当前填写的凭据与音色实际合成一句短文本
      const testRow = document.createElement('div');
      testRow.className = 'setting-test-row';
      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'setting-test-btn';
      testBtn.textContent = '测试朗读服务';
      const testStatus = document.createElement('span');
      testStatus.className = 'setting-test-status';
      testStatus.textContent = '用当前凭据和音色合成一句测试文本';
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        testStatus.className = 'setting-test-status';
        testStatus.textContent = '正在测试，请稍候…';
        const def = PROVIDERS[pid];
        const cur = ctx.settings.get();
        const voice = normalizeVoice(pid, cur.ttsVoice);
        const rate = Number(cur.ttsRate) || 0;
        let p = null;
        try {
          p = def.create({ cache: null, getSettings: () => ctx.settings.get() });
          await p.init();
          const result = await p.test({ voice, rate });
          const kb = Math.max(1, Math.round((result.blob.size || 0) / 1024));
          testStatus.className = 'setting-test-status ok';
          testStatus.textContent = '可用：测试音频 ' + kb + ' KB（' + def.fullLabel + '）';
        } catch (err) {
          testStatus.className = 'setting-test-status err';
          testStatus.textContent = '不可用：' + String((err && err.message) || err || '未知错误');
        } finally {
          testBtn.disabled = false;
          if (p) { try { p.dispose(); } catch { /* noop */ } }
        }
      });
      testRow.append(testBtn, testStatus);
      if (pid !== 'offline') ttsGroup.appendChild(testRow);

      const skipRow = document.createElement('div');
      skipRow.className = 'seg-row';
      for (const [on, label] of [[true, '跳过脚注'], [false, '连脚注一起读']]) {
        const b = document.createElement('button');
        b.className = 'seg' + ((s.ttsSkipNotes !== false) === on ? ' active' : '');
        b.textContent = label;
        b.addEventListener('click', () => {
          ctx.settings.set({ ttsSkipNotes: on });
          for (const el of skipRow.children) el.classList.remove('active');
          b.classList.add('active');
        });
        skipRow.appendChild(b);
      }
      ttsGroup.appendChild(skipRow);

      const volGroup = document.createElement('div');
      volGroup.className = 'setting-group';
      volGroup.style.marginTop = '14px';
      const volLabel = document.createElement('div');
      volLabel.className = 'setting-sub';
      volLabel.textContent = '音量（1.0x 为原声）';
      volGroup.appendChild(volLabel);
      volGroup.appendChild(slider({
        min: 0.2, max: 2, step: 0.05, value: Number(s.ttsVolume) || 1, suffix: 'x',
        onInput: (v) => ctx.settings.set({ ttsVolume: v }),
      }));
      const pitchLabel = document.createElement('div');
      pitchLabel.className = 'setting-sub';
      pitchLabel.style.marginTop = '8px';
      pitchLabel.textContent = '音高（半音，0 为原调）';
      volGroup.appendChild(pitchLabel);
      volGroup.appendChild(slider({
        min: -12, max: 12, step: 1, value: Number(s.ttsPitch) || 0, suffix: '',
        onInput: (v) => ctx.settings.set({ ttsPitch: v }),
      }));
      const paramNote = document.createElement('div');
      paramNote.className = 'setting-note';
      paramNote.textContent = '火山 3.0、Edge、阿里云、腾讯云会按各自支持的精度映射音量和音高；离线音频整章连续播放，调节音量与倍速（变速不变调），音高参数对离线音频无效。';
      volGroup.appendChild(paramNote);
      ttsGroup.appendChild(volGroup);

      const cacheWrap = document.createElement('div');
      cacheWrap.className = 'setting-group';
      const cacheLabel = document.createElement('div');
      cacheLabel.className = 'setting-sub';
      cacheLabel.textContent = '音频缓存上限';
      cacheWrap.appendChild(cacheLabel);
      cacheWrap.appendChild(slider({
        min: 16, max: 512, step: 16, value: s.ttsCacheMB || 64, suffix: ' MB',
        onInput: (v) => {
          ctx.settings.set({ ttsCacheMB: v });
          // 改上限可能触发淘汰，等淘汰跑完再刷新占用
          clearTimeout(cacheRefreshTimer);
          cacheRefreshTimer = setTimeout(() => refreshCache(), 400);
        },
      }));

      const cacheNote = document.createElement('div');
      cacheNote.className = 'setting-note';
      cacheNote.textContent = '统计中…';
      const cacheActions = document.createElement('div');
      cacheActions.className = 'seg-row';
      const clearBtn = document.createElement('button');
      clearBtn.className = 'seg';
      clearBtn.textContent = '清空缓存';
      cacheActions.appendChild(clearBtn);
      cacheWrap.append(cacheNote, cacheActions);
      ttsGroup.appendChild(cacheWrap);

      const cache = ctx.ttsCache;
      const mb = (bytes) => (bytes / 1048576).toFixed(1) + ' MB';
      const refreshCache = () => {
        if (!cache) { cacheNote.textContent = '当前环境不支持缓存'; return; }
        cache.stats().then((st) => {
          cacheNote.textContent = '已缓存 ' + st.count + ' 句 · 占用 ' + mb(st.bytes) + ' / ' + mb(st.budget);
        }).catch(() => { cacheNote.textContent = '缓存统计不可用'; });
      };
      refreshCache();

      clearBtn.addEventListener('click', () => {
        if (!cache) return;
        clearBtn.disabled = true;
        cache.clear().then(() => {
          refreshCache();
          clearBtn.disabled = false;
          ctx.ui.toast('音频缓存已清空');
        }).catch(() => { clearBtn.disabled = false; });
      });

      const capGroup = group('运行环境');
      const caps = ctx.capabilityReport || {};
      const capText = document.createElement('div');
      capText.className = 'setting-note';
      capText.textContent = [
        '高亮 ' + (caps.highlight ? '✓' : '✗'),
        '解压 ' + (caps.decompress ? '✓' : '✗'),
      ].join('   ');
      capGroup.appendChild(capText);
    };

    /**
     * @param {{min:number,max:number,step:number,value:number,suffix:string,onInput:(v:number)=>void}} opt
     */
    const slider = (opt) => {
      const wrap = document.createElement('div');
      wrap.className = 'slider-row';
      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(opt.min);
      input.max = String(opt.max);
      input.step = String(opt.step);
      input.value = String(opt.value);
      const out = document.createElement('span');
      out.className = 'slider-value';
      out.textContent = opt.value + opt.suffix;
      input.addEventListener('input', () => {
        const v = Number(input.value);
        out.textContent = v + opt.suffix;
        opt.onInput(v);
      });
      wrap.append(input, out);
      return wrap;
    };

    // 设置是"改参数"的临时面板，放右边抽屉里，不和目录抢左侧导航位
    ctx.ui.registerPanel('settings', { title: '设置', render, side: 'right' });
    d.add(() => ctx.ui.unregisterPanel('settings'));
    d.add(ctx.ui.addToolbarButton({
      id: 'settings',
      label: '设置',
      title: '设置 (s)',
      onClick: () => ctx.ui.togglePanel('settings'),
    }));

    // 高度相关的设置变化 → 作废虚拟列表已测高度，否则滚动条会错位。
    // 注意这里刻意**不重绘面板**：滑块拖到一半就把 input 元素换掉，
    // 拖拽会立刻中断，一次拖动只能走一格。
    d.add(ctx.settings.subscribe((patch) => {
      if (Object.keys(patch).some((k) => HEIGHT_AFFECTING.has(k))) {
        ctx.view.invalidateHeights();
      }
    }));

    return d;
  },
};
