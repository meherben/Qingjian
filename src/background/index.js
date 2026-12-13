/**
 * Service Worker。
 *
 * 目标：保持极小。这里不解析、不渲染、不存业务数据，只做两件事：
 *   1. 点图标打开书架页
 *   2. 给 Edge TTS 的 WebSocket 握手改 User-Agent
 *
 * 第 2 件事必须在 background 做，因为 declarativeNetRequest 的规则
 * 只能由扩展声明，页面侧无法给自己的 WebSocket 设置请求头。
 */

const LIBRARY_URL = chrome.runtime.getURL('library/index.html');
const TAB_KEY = 'libraryTabId';

/**
 * 复用已打开的书架标签页，避免点十次图标开十个标签。
 * 用 tabs.update 而不去 query，是因为 query 按 url 过滤需要 tabs 权限，
 * 而 update 只需要知道一个 id——少要一个权限。
 */
chrome.action.onClicked.addListener(async () => {
  try {
    const stored = await chrome.storage.session.get(TAB_KEY);
    const id = stored && stored[TAB_KEY];
    if (typeof id === 'number') {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (tab) {
        await chrome.tabs.update(id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        return;
      }
    }
  } catch { /* 会话存储不可用就直接新开 */ }

  const tab = await chrome.tabs.create({ url: LIBRARY_URL });
  try { await chrome.storage.session.set({ [TAB_KEY]: tab.id }); } catch { /* noop */ }
});

/**
 * Edge TTS 会校验 UA 是否为 Edge，扩展页发起的 WebSocket 默认带 Chrome UA，
 * 会被直接 403。用 DNR 在 websocket 请求上改写这个头。
 *
 * 版本号要和 TTS 请求里的 Sec-MS-GEC-Version 保持一致，否则签名校验不过。
 */
const EDGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0';

/**
 * 服务端对 Origin 也有校验，扩展页自动带的 origin 是新扩展自己的 ID，
 * 与 Edge 官方朗读扩展不一致。这里一并改写。
 * 若整条规则被拒绝（部分 Chrome 版本不允许改 origin），退回只改 UA。
 */
const RULES = [
  {
    id: 1,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'user-agent', operation: 'set', value: EDGE_UA },
        { header: 'origin', operation: 'set', value: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold' },
      ],
    },
    condition: {
      urlFilter: '||speech.platform.bing.com',
      resourceTypes: ['websocket'],
    },
  },
];

const FALLBACK_RULES = [
  {
    id: 1,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'user-agent', operation: 'set', value: EDGE_UA },
      ],
    },
    condition: {
      urlFilter: '||speech.platform.bing.com',
      resourceTypes: ['websocket'],
    },
  },
];

async function syncRules() {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [1],
      addRules: RULES,
    });
  } catch {
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [1],
        addRules: FALLBACK_RULES,
      });
    } catch (err) {
      console.warn('[reader] 安装 DNR 规则失败，朗读可能不可用', err);
    }
  }
}

chrome.runtime.onInstalled.addListener(syncRules);
chrome.runtime.onStartup.addListener(syncRules);
syncRules();
