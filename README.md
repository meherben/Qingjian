# 青简 Qingjian

书留在本地，读完即走。

一个本地 EPUB 阅读器扩展。零构建、零依赖，改完代码刷新即可生效。

## 安装

1. 打开 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选中本目录
4. 点工具栏图标打开书架，拖入 `.epub` 文件

> **不要把本目录放进 `UserData\Default\Extensions\`。**
> 那是 Chrome 自己的安装目录，它的扩展垃圾回收器会清理其中没有登记在案的目录，
> 整个插件会被静默删除。放在 profile 之外的任意路径即可，例如本目录当前的
> `D:\soft\thorium\Extensions\reader`。

`manifest.json` 里写入了固定的 `key`，因此扩展 ID 恒为
`eemhpjkifdadbdmbmlpmadmnaicijcia`，不随目录路径变化——
即使以后挪动位置，书架数据和阅读进度也不会丢。


## 设计约束

这三条是硬约束，决定了下面所有实现方式：

1. **正文渲染不经过虚拟 DOM。** React/Preact 只配做外壳；正文是原生 DOM + Shadow DOM。
   这一层是滚动热路径，任何 diff 都是在 16 ms 预算里做无用功。
2. **解析和长任务进 Worker。** 主线程单次阻塞不超过 50 ms。
   注意 Worker 里没有 `DOMParser`，所以 XML 解析是手写的（`src/core/xml.js`）。
3. **依赖方向单向。** `shell → features → render → core`，`platform` 被所有人依赖但不依赖任何人。

## 目录

```
manifest.json
library/            书架页（导入、列表、删除）
reader/             阅读页（外壳 + 装配）
src/
  core/             纯逻辑，零浏览器 API，可在 node 直接单测
    xml.js          容错 XML 解析（Worker 可用）
    zip.js          中央目录 + DecompressionStream 解压
    epub.js         container → OPF → spine / manifest / TOC
    anchor.js       文本锚点：跨字号、跨版本恢复阅读位置
    text.js         规范化、分句、哈希
    events.js       事件总线
  platform/         唯一允许出现 chrome.* / IndexedDB 的地方
    db.js           单一 IndexedDB 仓储（books / files / progress /
                    annotations / settings / tts / ttsMeta / ttsBlob）
    parser-client.js Worker 客户端
    capability.js   特性探测
  render/           正文渲染
    sanitize.js     内容清洗（安全边界）+ 朗读跳过标记
    chapter-view.js 章节 Shadow DOM（含可朗读片段提取）
    virtualizer.js  章节级虚拟滚动
    highlights.js   Highlight API 通道
    theme.js        主题与排版变量
  features/         功能插件
    registry.js     注册器 + 拓扑排序 + Disposable
    toc.js progress.js search.js shortcuts.js settings.js
    tts/            朗读
      index.js        播放循环、起点、断点、定时、失败处理
      queue.js        章节 → 句子队列（偏移与正文同基准）
      cache.js        音频缓存（字节预算 + LRU）
      providers/      edge（唯一提供方，在线）
      secgec.js       Edge 握手令牌
  workers/
    parser.worker.js
  background/
    index.js        仅两件事：开书架、改 TTS 握手的 UA
```

## 关键实现

**章节虚拟滚动**（`render/virtualizer.js`）
每章有一个常驻槽位。已挂载的槽位高度由内容决定，未挂载的用上次测得的高度占位，
所以总高度始终是真实值的近似，滚动条稳定，DOM 节点数只与可见章数量相关。

**阅读位置**（`core/anchor.js`）
不用 EPUB CFI——它依赖原文档节点路径，一旦清洗改动了 DOM 就全废。
改用 `(章节, 块序号, 块内偏移, 块文本哈希)`，哈希不匹配时做邻近块模糊匹配，
再失败按百分比兜底。
落盘时机：滚动 800ms 防抖、暂停/停止朗读、切后台、关页面，以及**点"返回书架"**——
后者先 `await` 完功能注册的落盘动作再跳转，否则 IndexedDB 里没提交的事务会随页面一起丢掉，
回来就落到上一次的位置。朗读在播时它写的那一句覆盖视口位置，所以再打开会回到正在听的那句。

**高亮**（`render/highlights.js`）
CSS Custom Highlight API，注册 Range 而不插入节点。
朗读逐词高亮、搜索命中、标注各占一个通道，可以叠加而不互相破坏。
不支持该 API 时降级为不画，而不是退回插 `<mark>`——插标签会打乱 Range 树，
让朗读定位和标注偏移全部失准。

**朗读**（`features/tts/`）
提供方接口很窄：`speak()` 返回带 `done / pause / resume / cancel` 的句柄。
只有一个提供方（微软 Edge，在线）：初始化失败或合成失败时提示用户，
失败句重试一次，仍失败就跳过该句——不做静默降级，避免"看起来在读、其实没声音"。
当前句和当前词都用高亮画，**朗读过程中不改动正文 DOM**。

Edge 提供方需要 `Sec-MS-GEC` 令牌（`secgec.js`，微软定制的 SHA-256 + 64 位混流器），
以及 `Edg/143` 的 UA——后者由 background 的 declarativeNetRequest 规则改写，
因为扩展页无法给自己的 WebSocket 设置请求头。

朗读的七件事各有落点：

| 能力 | 实现要点 |
|---|---|
| 从选中位置起读 | `getSelection()` → `view.chapterViewContaining()` → `locate()` → 队列下标。点按钮会折叠选区，所以 `selectionchange` 时缓存最近一次有效选区 |
| 断点续读 | 独立 `tts` store，按书写入 `(章节, 块, 块内偏移, 句文本)`，逐句节流 1.2s 落盘，停止/暂停/隐藏页面时立即落盘；恢复时四级匹配兜底 |
| 进度同步 | 暂停 / 停止朗读时额外发 `progress:capture`，把"正在念的那一句"写成阅读进度锚点——朗读只在本句滚出视口时才滚动，视口顶部比当前句靠前几十行，用视口顶部记会让重开的书落在句子之前；用户自己翻章掐掉的朗读不写，滚动本身已经在记新位置 |
| 睡眠定时 | `sleepUntil` 时间戳 + 1s 心跳，到点 `stop()` 并提示；剩余时间显示为状态行上的 `m:ss` 小片 |
| 失败处理 | 连接/合成失败重试一次；仍失败就跳过该句并提示，不中断整段朗读 |
| 分句 + 跳过脚注 | `sanitize.js` 给脚注/注释打 `data-skip-read`，`ChapterView.readableSegments()` 按文本节点断开片段，**偏移始终以块原文为基准**，所以高亮不会错位 |
| 操作 | 上一段 / 后退一句 / 播放暂停 / 下一句 / 下一段 / 停止 / 语速 0.5–1.6x |
| 音频缓存 | `features/tts/cache.js`：元数据与音频分表存，字节预算 + LRU 淘汰，命中延迟回写访问时间（60s 节流），上限在设置面板可调并可一键清空 |
| 整段跳转 | 队列每条都带块号，块号变化处即段落边界；"上一段"先退回本段首句再跨段，不会漏掉半段 |
| 消破音 | 每句用 Web Audio 播，首 12ms 淡入、尾 35ms 淡出，停止与跳句也走淡出而不是硬切；解码失败才退回 `<audio>` |

`readableSegments` 那条最容易写错：如果先过滤文本再切句，偏移基准就变了，
结果是"念的是这句、亮的是另一句"。所以遍历文本节点时长度始终累加（含被跳过的），
只在跨越被跳过的节点时把片段断开。


**搜索**（`features/search.js`）
Worker 扫全书，只回"第几章、本章第几次命中"；主线程按同样的顺序在自己的块文本里重数一遍再定位——
两套坐标系（纯文本偏移 / 块 + 块内偏移）对不齐，序号是唯一稳定的桥。
界面是顶栏右侧的搜索框 + 下拉结果：回车 / ↓ 连跳命中，整章命中一起点亮、当前一处加深；
Esc 只收浮层，不关侧栏。放在顶栏而不是侧栏，是因为开合侧栏会改正文宽度、让当前页重新排版。

**目录**（`features/toc.js`）
面板自上而下是条目数与已读百分比、树状列表。默认**一级展开、更深的收起**——
先看到全部章节，要往下钻再点开；朗读真正走进某一章时才把那一支展开，并随滚动高亮"当前位置最后一个"标题——
同一章挂着多个小节时按锚点在屏幕上的纵向位置判定，不会像按章节号取末尾那样一直亮在章末。
条目可逐级点箭头收起/展开，折叠状态存在内存里（关面板再开仍保持，刷新复位）；
顶层条目带两位章节号，子级用缩进 + 圆点表达层级。当前条目只用中性竖线 + 加粗，
不占用主题色。面板头部有"固定"按钮（`b`）：固定后目录常驻左侧，跳转不再自动收起，
状态写进设置，下次打开同一本书仍会贴回左边。

**设置**（`features/settings.js`）
从右侧抽屉滑出，浮在正文之上，不改版心宽度——开合设置不会让正文重新排版，
也不会打断阅读位置。面板头部同样支持关闭，快捷键 `s` 开关。

## 快捷键

| 键 | 作用 |
|---|---|
| `空格` | 开始 / 暂停 / 继续朗读 |
| `PageDown` / `→` | 向下翻页 |
| `PageUp` / `←` / `Shift+空格` | 向上翻页 |
| `[` `]` | 上一章 / 下一章 |
| `/` 或 `Ctrl+F` | 聚焦右上角搜索框（`Enter` / `Shift+Enter` 连跳） |
| `c` | 目录 |
| `b` | 固定 / 取消固定目录 |
| `s` | 设置 |
| `t` | 开始 / 停止朗读 |
| `+` `-` | 字号 |
| `Esc` | 关闭面板 |

输入框、下拉菜单和按钮获得焦点时，空格保留控件原有行为。长按空格不会反复切换朗读状态。

## 已知限制

- Edge 朗读依赖微软未公开的私有协议，**随时可能失效**。
  失效表现为 WebSocket 握手 403，届时更新 `secgec.js` 的算法和 `CHROMIUM_VERSION`。
  失效时朗读会停止并提示，不再有本地语音兜底。
- 脚注识别靠 `epub:type` / `role` / `class` 的语义标记。
  既没标语义、又没放 `<aside>` 的脚注会被当正文念出来——
  这时在设置里关掉「跳过脚注」也不会更糟，但没法更准。
- 音频缓存按"音色|语速|文本"为键，同一本书换语速会重新合成一遍。
- 不支持 zip64 的 EPUB（会在导入时明确报错，不会读出错数据）。
- 竖排、固定版式（fixed-layout）的 EPUB 未适配。
- 从旧版 Beautiful Epub Reader 迁移数据需要额外写导出/导入，本版未包含。

## 下一步

- 标注与笔记（`anchor.js` 已经备好，缺 UI 和 `annotations` store 的使用）
- 块级虚拟化（应对单章超长的书）
- 阅读统计与书架分组
