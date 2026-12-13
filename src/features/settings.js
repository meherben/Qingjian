/**
 * 阅读设置面板：主题、字号、行距、字体、版心宽度、缩进。
 *
 * 所有改动都只写 CSS 变量（见 render/theme.js），
 * 唯一需要额外通知虚拟列表的是"会影响章节高度的项"，改完要作废已测高度。
 */

import { Disposable } from './registry.js';
import { THEMES } from '../render/theme.js';

/** 这些项一变，已测的章节高度就全部作废 */
const HEIGHT_AFFECTING = new Set(['fontSize', 'lineHeight', 'fontFamily', 'paragraphGap', 'indent', 'maxWidth']);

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
        btn.style.background = theme.bg;
        btn.style.color = theme.text;
        btn.style.borderColor = theme.border;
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

      // ── 朗读 ──
      const ttsGroup = group('朗读');

      const provNote = document.createElement('div');
      provNote.className = 'setting-note';
      provNote.textContent = '提供方：微软 Edge（在线）';
      ttsGroup.appendChild(provNote);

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
