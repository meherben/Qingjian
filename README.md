# 青简 Qingjian

书留在本地，读完即走。

一个本地 EPUB / Markdown 阅读器扩展。零构建、零依赖，改完代码刷新即可生效。

## 安装

1. 打开 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选中本目录
4. 点工具栏图标打开书架，拖入 `.epub`、`.md` 文件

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
library/            书架页（导入、搜索/筛选/分组/排序、收藏/读完/标签、批量管理）
reader/             阅读页（外壳 + 装配）
src/
  core/             纯逻辑，零浏览器 API，可在 node 直接单测
    xml.js          容错 XML 解析（Worker 可用）
    zip.js          中央目录 + DecompressionStream 解压
    epub.js         container → OPF → spine / manifest / TOC
    markdown.js     Markdown 子集渲染 + 按标题切章
    md-book.js      把一份 .md 伪装成"一本书"（同形的 has/readText/read）
    anchor.js       文本锚点：跨字号、跨版本恢复阅读位置
    text.js         规范化、分句、哈希
    events.js       事件总线
  platform/         唯一允许出现 chrome.* / IndexedDB 的地方
    db.js           单一 IndexedDB 仓储（books / files / progress /
                    annotations / settings / tts / ttsMeta / ttsBlob /
                    exportTasks / exportChunks / exportChapters）
    parser-client.js Worker 客户端
    capability.js   特性探测
  render/           正文渲染
    sanitize.js     内容清洗（安全边界）+ 朗读跳过标记
    chapter-view.js 章节 Shadow DOM（含可朗读片段提取）
    virtualizer.js  章节级虚拟滚动
    highlights.js   Highlight API 通道（朗读 / 搜索 / 五色标注）
    theme.js        主题与排版变量
  features/         功能插件
    registry.js     注册器 + 拓扑排序 + Disposable
    toc.js progress.js search.js shortcuts.js settings.js
    notes.js        标注与笔记（选区工具条、多色高亮、编辑浮层、侧栏、导出 MD/JSON）
    footnotes.js    脚注预览浮层 + 插图灯箱
    tts/            朗读
      export/       整本音频导出（转音频抽屉、逐句合成、章节合并、ZIP 打包）
      offline/      离线音频播放（导入整本 ZIP / 单章 WAV+JSON、时间戳对齐、整本预载、整章连续播放、响度归一）
      word-timing.js  词级时间轴：边界映射、校验与估算
      index.js        播放循环、起点、断点、定时、失败处理
      queue.js        章节 → 句子队列（偏移与正文同基准）
      silence.js      纯标点/符号句的静音占位 MP3（24kHz / 16kHz 帧）
      cache.js        音频缓存（字节预算 + LRU）
      providers/      edge / volcengine / tencent / aliyun 四个提供方 + 注册表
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

虚拟列表还会监听已挂载章节的内容尺寸变化（图片加载、分页重排等），重新测量高度。

**Markdown**（`core/markdown.js` + `core/md-book.js`）
没有第二条渲染路径。worker 打开文件时按魔数分流（`PK\x03\x04` 是 EPUB，否则当 Markdown），
Markdown 走 `createMarkdownBook()` 返回一个与 `openZip()` 同形的对象——
只要 `has() / readText() / read()` 三个方法在，上层从 spine 到虚拟滚动全部原样复用。
章节在打开时就渲染成 HTML 存内存（一份 md 撑死几 MB），正文按 `#`（无 `#` 时按 `##`）切，
切点前的内容（书名页、前言）单独成章。
渲染的是刻意小的子集：标题、段落、围栏代码、引用、可嵌套列表、分隔线、管道表格、
YAML front matter（只取 title/author/language/date），行内 `code`/粗/斜/删除/高亮/链接/图片/自动链接/反斜杠转义。
中文段落的软换行不补空格（判断换行两侧字符是否为 CJK），英文照常补，
否则中文写作里"一句话一行"的写法会在段中撒满空隙。
没有内嵌资源的说法：`read()` 直接抛错，相对路径的图片会被渲染层的既有逻辑当作取不到资源摘掉。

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
所有提供方共用 `providers/base.js` 的缓存、预取、解码和 Web Audio 播放链路，
只实现 `_request(text, opts)` 一个远端合成请求；在设置面板的「朗读」里切换提供方并填写各自的凭据。

当前支持四个提供方：

| 提供方 | 接口 | 需要的凭据 | 备注 |
|---|---|---|---|
| 微软 Edge | 私有 WebSocket（`secgec.js` + `Edg/143` UA） | 无 | 支持逐词高亮，需要 background 的 DNR 改写 UA / Origin |
| 火山引擎 | `POST https://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming`（仅豆包语音合成大模型 3.0） | 新版控制台 API Key | 使用 3.0 音色（`*_v3_uranus_bigtts`），JSONL 流式拼接 mp3；仅填 API Key，旧版 1.0 / 2.0 模型与旧版 AppID / Token 鉴权已移除 |
| 腾讯云 | `POST https://tts.tencentcloudapi.com`（TextToVoice） | SecretId、SecretKey（Region 默认 `ap-guangzhou`） | 扩展页本地用 Web Crypto 做 TC3-HMAC-SHA256 签名 |
| 阿里云 | `GET {endpoint}/stream/v1/tts`（NLS RESTful） | AppKey，并填 Token 或 AccessKey | 有 AccessKey 时自动调用 CreateToken 换取 Token 并缓存到过期前 |

云服务初始化失败或合成失败时提示用户，失败句重试一次，仍失败就停在当前句并报错，不跳过句子——不做静默降级，避免"看起来在读、其实没声音"。纯标点、符号、装饰线等不可朗读文本由 `silence.js` 生成短静音占位，既不报错也不丢句。
当前句和当前词都用高亮画，**朗读过程中不改动正文 DOM**；云端提供方没有词边界元数据时只保留整句高亮。
所有凭据只保存在本机 IndexedDB，发送目标仅限用户选择的语音服务。

朗读的各个能力与落点：

| 能力 | 实现要点 |
|---|---|
| 从选中位置起读 | `getSelection()` → `view.chapterViewContaining()` → `locate()` → 队列下标。点按钮会折叠选区，所以 `selectionchange` 时缓存最近一次有效选区 |
| 断点续读 | 独立 `tts` store，按书写入 `(章节, 块, 块内偏移, 句文本)`，逐句节流 1.2s 落盘，停止/暂停/隐藏页面时立即落盘；恢复时四级匹配兜底 |
| 进度同步 | 暂停 / 停止朗读时额外发 `progress:capture`，把"正在念的那一句"写成阅读进度锚点——朗读只在本句滚出视口时才滚动，视口顶部比当前句靠前几十行，用视口顶部记会让重开的书落在句子之前；用户自己翻章掐掉的朗读不写，滚动本身已经在记新位置 |
| 睡眠定时 | `sleepUntil` 时间戳 + 1s 心跳，到点 `stop()` 并提示；剩余时间显示为状态行上的 `m:ss` 小片 |
| 失败处理 | 连接/合成失败重试一次；仍失败就停在当前句并提示，用户可重新播放重试，不跳过该句 |
| 分句 + 跳过脚注 | `sanitize.js` 给脚注/注释打 `data-skip-read`，`ChapterView.readableSegments()` 按文本节点断开片段，**偏移始终以块原文为基准**，所以高亮不会错位 |
| 操作 | 上一段 / 后退一句 / 播放暂停 / 下一句 / 下一段 / 停止 / 语速 0.5–1.6x；音量 0.2–2.0x、音高 -12~+12 半音（按各提供方支持的精度映射） |
| 媒体控制 | 接入浏览器 Media Session（系统媒体键 / 锁屏控制），同步书名、作者、章节元数据 |
| 读完本章停 | 睡眠定时新增“读完本章”选项，读完当前章自动停止并写入断点 |
| 离线音频播放 | 设置 → 朗读切到「离线音频」，导入「转音频」导出的整本 ZIP（`book.json` + `audio/*` + `timestamps/*`）或单章 WAV + JSON（每章一对，可一次导入多章）。切到离线模式即整本读入内存并预建全部 `<audio>`（不设 LRU 上限），发声交给原生 `<audio>` 整章连续播放，句边界与词边界只由时钟驱动高亮，不再逐句切片；新版 v2 时间戳带逐词 `words`（Edge 导出保留 WordBoundary，腾讯云/阿里云无词边界），旧包或缺少词时间戳的章节在队列构建时按分词与字符数估算（设置里可关「估算词高亮」）。播放时页面可见按 `requestAnimationFrame` 同时更新当前句与当前词高亮，后台暂停逐帧刷新、切回前台立即对齐；倍速用 `preservesPitch` 变速不变调，并按 `(1+设置语速)/(1+导出语速)` 换算。播放时懒分析章节响度做回放增益（结果持久化到章节记录），可选「人声增强」（75Hz 高通 + 轻压缩 + 限幅）；跳句/断点续读会在时间戳 ±60ms 内吸附波形静音谷。高亮、断点续读（保存章内毫秒）、定时、Media Session（含位置状态）与在线朗读共用同一套控制条；导出的 `block/start/end` 与正文对不上时自动按文本对齐，仍对不上的句子只播不标 |
| 音频缓存 | `features/tts/cache.js`：元数据与音频分表存，字节预算 + LRU 淘汰，命中延迟回写访问时间（60s 节流），上限在设置面板可调并可一键清空 |
| 整段跳转 | 队列每条都带块号，块号变化处即段落边界；"上一段"先退回本段首句再跨段，不会漏掉半段 |
| 消破音 | 每句用 Web Audio 播，首 12ms 淡入、尾 35ms 淡出，停止与跳句也走淡出而不是硬切；解码失败才退回 `<audio>` |

`readableSegments` 那条最容易写错：如果先过滤文本再切句，偏移基准就变了，
结果是"念的是这句、亮的是另一句"。所以遍历文本节点时长度始终累加（含被跳过的），
只在跨越被跳过的节点时把片段断开。


**标注与笔记**（`features/notes.js`）
选中正文后浮出工具条，可选五种颜色直接高亮，或写一条笔记。标注以
`(章节, 块序号, 起始偏移, 结束偏移, 摘录文本, 颜色, 笔记)` 存在 IndexedDB 的 `annotations` store，
跨块选区会拆成每块一段 Range。重排或换字号后先按原偏移核对摘录，再全文查找兜底。
高亮走独立的 `r-note-*` 五色 Highlight 通道，不向正文插入节点；点击已有高亮可编辑笔记。
侧栏列出全部标注，支持点击跳回原文（分页模式自动翻到对应页）、编辑、删除，以及导出 Markdown / JSON。
快捷键 `n` 或顶栏「标注」打开侧栏。

**脚注与灯箱**（`features/footnotes.js`）
点击正文中的内部链接（`#id` 或跨章相对路径）会先在目标位置附近弹出脚注预览卡片，
卡片上可再点「跳到原文」；跨章链接会先跳章再定位。点击插图打开全屏灯箱，
支持滚轮/按钮缩放（0.25×–6×）、放大后拖动平移、双击还原、`Esc` 关闭。

**分页与排版**（`render/chapter-view.js`、`render/theme.js`）
每章正文包在 `.stage → .content` 中：连续滚动时就是一列普通流；
分页模式把 `.content` 设为定高多栏容器，单栏/双栏通过 `column-width` + `column-gap` 排布，
页内翻页改 `.stage.scrollLeft`，章节之间仍由虚拟列表管理。左右方向键 / PageUp / PageDown 翻页，
滚轮上下滑动也映射为翻页；窗口尺寸变化或切换模式时按当前页比例重排。
阅读进度在分页模式捕获当前页最左上方可见块作为文本锚点，刷新后能回到原页。

排版设置新增：自动主题（跟随系统深浅色）、护眼主题、自定义字体、字重、字间距、段间距、页边距、阅读模式（连续滚动/分页）、分栏（单栏/双栏分页），
以及朗读音量与音高滑块。

**搜索**（`features/search.js`）
Worker 扫全书，只回"第几章、本章第几次命中"；主线程按同样的顺序在自己的块文本里重数一遍再定位——
两套坐标系（纯文本偏移 / 块 + 块内偏移）对不齐，序号是唯一稳定的桥。
界面是顶栏右侧的搜索框 + 下拉结果：回车 / ↓ 连跳命中，整章命中一起点亮、当前一处加深；
Esc 只收浮层，不关侧栏。放在顶栏而不是侧栏，是因为开合侧栏会改正文宽度、让当前页重新排版。

增强项：支持大小写敏感（`Aa`）、正则（`.*`）、全词匹配（`词`）和按章节限定范围；
支持最近 12 条搜索历史（localStorage `qingjian.search.history`）；结果摘要带命中前后上下文。
Worker 与主线程共用 `core/search.js` 的 `compileSearch/findMatches`，保证序号和长度一致。
分页模式下点击结果用 `revealRange` 翻到命中所在页。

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
主题、字体、字重、字距、段距、页边距、阅读模式/分栏、朗读音量/音高、缓存上限都集中在这里；
影响章节高度的选项会触发虚拟列表重新测量。

**整本音频导出**（`src/features/tts/export/`）

阅读页顶栏「转音频」打开右侧抽屉，可按整本 / 当前章 / 自选章节导出 MP3 与逐句 + 逐词时间戳 JSON，最终打包为 ZIP：`book.json` + `audio/NNN-章节名.mp3` + `timestamps/NNN-章节名.json`（章节 JSON 为 v2，句子带 `words`，`wordTiming` 标记 `provider` / `none`）。支持 Edge-TTS、腾讯云语音与阿里云语音，导出面板支持测试音色、进度展示、暂停继续、取消清理与断点续传。

导出采用**严格模式，禁止跳过任何句子**：单句失败最多重试 6 次（含连接/超时/空音频时重建 Edge 连接），仍失败则停止任务并保留已合成分片，点击「继续」从失败句重试；章节加载失败同样停止，不丢弃章节；纯标点/符号句生成静音占位并计入时间戳；空章节按零句成品保存。任务记录带 `version: 3`，旧版可能缺失句子或词时间戳的导出进度会被自动清理并重新转换（已有离线音频包仍可导入，旧包自动走估算词高亮）。

| 模块 | 职责 |
|---|---|
| `audio-export.js` | 功能注册：顶栏按钮与右侧抽屉装配 |
| `controller.js` | 面板状态、任务生命周期、暂停/继续/取消与测试音色 |
| `dialog.js` | 抽屉 DOM 视图与进度/测试状态同步 |
| `config.js` | 服务商清单、凭证检查、音色与语速选项、配置比对 |
| `job.js` | 逐章逐句合成、并发与重试、失败即停不跳过、章节合并、ZIP 打包 |
| `mp3.js` / `zip.js` | MP3 时长解析与拼接；store 方式 ZIP 打包 |
| `archive.js` / `task-store.js` | 文件名清洗与 JSON 生成；IndexedDB 任务与分片读写 |

## 快捷键

| 键 | 作用 |
|---|---|
| `空格` | 开始 / 暂停 / 继续朗读 |
| `PageDown` / `→` | 向下翻页（分页模式下翻到下一页） |
| `PageUp` / `←` / `Shift+空格` | 向上翻页（分页模式下翻到上一页） |
| `Home` | 回到章节第一页 |
| `[` `]` | 上一章 / 下一章 |
| `/` 或 `Ctrl+F` | 聚焦右上角搜索框（`Enter` / `Shift+Enter` 连跳） |
| `c` | 目录 |
| `b` | 固定 / 取消固定目录 |
| `s` | 设置 |
| `t` | 开始 / 停止朗读 |
| `n` | 标注与笔记 |
| `+` `-` | 字号 |
| `Esc` | 关闭面板 |

输入框、下拉菜单和按钮获得焦点时，空格保留控件原有行为。长按空格不会反复切换朗读状态。

## 已知限制

- Edge 朗读依赖微软未公开的私有协议，**随时可能失效**。
  失效表现为 WebSocket 握手 403，届时更新 `secgec.js` 的算法和 `CHROMIUM_VERSION`。
  失效时朗读会停止并提示，不再有本地语音兜底。
- 火山引擎 / 腾讯云 / 阿里云朗读都需要先在设置面板填写各自的凭据；
  三者都是在线服务，单句文本会发送到对应云厂商。没有本地语音合成；
  离线播放依赖事先导出的音频包（设置 → 朗读 → 离线音频 导入）。
- 云端提供方只返回整句音频，不做逐词时间戳，因此逐词高亮仅 Edge 支持（其余高亮当前句）。
- 离线音频只对已导入的章节有效，读到没有导入的下一章会停止并提示；
  Media Session 与断点续读照常工作，但不支持逐词高亮，也不会改动已有导出文件。
  离线音频整本常驻内存（Blob + 预载 `<audio>` + 章节响度分析缓存），32G 内存机器可同时打开多本。
- 脚注识别靠 `epub:type` / `role` / `class` 的语义标记。
  既没标语义、又没放 `<aside>` 的脚注会被当正文念出来——
  这时在设置里关掉「跳过脚注」也不会更糟，但没法更准。
- 音频缓存按"提供方|音色|语速|文本|音量音高"为键，同一本书换语速/音量/音高会重新合成一遍。
- 不支持 zip64 的 EPUB（会在导入时明确报错，不会读出错数据）。
- 竖排、固定版式（fixed-layout）的 EPUB 未适配。
- Markdown 只按单文件导入：相对路径的图片解析不到，外链图片和远程图片会被移除，图片只剩说明文字；
  setext 标题（`===` 下划线）、脚注、HTML 混排也都不支持，遇到时按普通文本输出。
  不支持多文件导入的单文件即一本书，没有"整目录导入"这回事。
- 从旧版 Beautiful Epub Reader 迁移数据需要额外写导出/导入，本版未包含。

## 下一步

- 阅读统计与年度/月度报告
- 标注导出为 Anki / Obsidian 双向同步
- 更多排版细节（竖排、固定版式 EPUB）
