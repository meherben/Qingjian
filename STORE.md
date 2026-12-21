# 青简 Qingjian — 发布文案

名称、简介、权限说明的统一定稿。改这里，再同步到 manifest.json 与商店后台。

## 名称

| 位置 | 文案 |
|---|---|
| 扩展名（manifest `name`，即商店标题） | `青简 Qingjian — 本地 EPUB 阅读器` |
| 短名（`short_name`） | `青简` |
| GitHub / Gitee 仓库 | `qingjian-reader` |
| 一句话定位 | 书留在本地，读完即走 |

## 简短描述（商店 132 字符以内）

```
完全本地运行的 EPUB / Markdown 阅读器：分章虚拟滚动、全文搜索、标注，支持 Edge / 火山 / 腾讯云 / 阿里云朗读。
```

## 详细描述（中文）

```
青简是一个把书留在本地的 EPUB 阅读器。不上传、不注册、不统计，所有书籍、进度和标注都只存在你自己的浏览器里。

【读得动大书】
按章节做虚拟滚动：无论全书多少章，DOM 里始终只有眼前这几章。滚动条稳定，长书也不会越读越卡。

【翻得回原来的位置】
阅读位置用「章节 + 块序号 + 块内偏移 + 文本哈希」定位，不依赖 EPUB CFI。改字号、换主题、甚至重新导入同一本书，都能回到原处。

【找得到那句话】
Worker 扫全书做全文搜索，结果按章节分组，回车或 ↓ 连续跳转；整章命中同时点亮，当前一处加深。

【听得下去】
支持微软 Edge、火山引擎、腾讯云、阿里云语音合成。逐句朗读，Edge 支持逐词高亮，支持断点续读、睡眠定时、0.5–1.6 倍语速。音频缓存在本地，重复听不重复合成。

【顺手】
目录树自动跟随当前位置，可固定常驻；设置抽屉浮在正文之上，开合不会让正文重新排版。常用操作都有快捷键。

【隐私】
默认不联网。只有你主动开启朗读时，正在朗读的那段文字才会发给微软的语音服务；其余数据一律不出本机。
```

## 详细描述（English）

```
Qingjian is a local-first EPUB reader for Chrome. No account, no upload, no analytics — your books, progress and annotations stay in your own browser.

- Chapter-level virtual scrolling: only the chapters in view are mounted, so long books stay smooth.
- Robust position restore based on block offsets and text hashes instead of EPUB CFI.
- Full-book search running in a worker, with jump-through results grouped by chapter.
- Read-aloud via Microsoft Edge speech, with sentence and word highlighting, resume, sleep timer and 0.5–1.6x speed.
- Table of contents that follows your position, plus a settings drawer that never reflows the page.
```

## 分类与信息

- 类别：生产工具 → 阅读（Productivity → Reading）
- 语言：中文（简体），英文描述作为补充
- 单一用途说明（Chrome 审核必填）：

```
读取并显示用户本地导入的 EPUB 图书，围绕这本书提供搜索、标注、阅读进度保存和朗读。
```

## 权限用途说明（Chrome 审核必填）

| 权限 | 用途 |
|---|---|
| `storage` | 保存书架、阅读进度、标注与设置 |
| `unlimitedStorage` | 书籍正文与朗读音频缓存体积较大，默认配额不够 |
| `declarativeNetRequest` | 仅为朗读服务的 WebSocket 握手改写 UA（扩展页无法给自己的请求设置请求头） |
| `host_permissions: wss://speech.platform.bing.com/*` | 连接微软 Edge 在线语音服务做朗读 |
| `host_permissions: https://voice.cn-beijing.volces.com/*` | 调用火山引擎豆包语音合成大模型 3.0 接口（可选朗读提供方） |
| `host_permissions: https://tts.tencentcloudapi.com/*` | 调用腾讯云语音合成接口（可选朗读提供方） |
| `host_permissions: https://nls-gateway-*.aliyuncs.com/*`、`https://nls-meta.cn-shanghai.aliyuncs.com/*` | 调用阿里云智能语音交互合成与 Token 接口（可选朗读提供方） |

## 数据使用声明（隐私标签勾选依据）

- 书籍文件、阅读进度、标注、设置：仅存储在本地 IndexedDB，不上传。
- 朗读开启时：当前朗读的文本片段会发送到用户在设置中选择的朗读提供方（微软 `speech.platform.bing.com` / 火山引擎 / 腾讯云 / 阿里云）用于合成音频。这是唯一的数据外发路径，用户可随时切换或关闭朗读。
- 不收集个人身份信息，不含分析、广告或第三方追踪代码。

## 发布前检查

- [ ] `manifest.json` 的 `name` / `short_name` / `description` 与本文一致
- [ ] 图标 16 / 32 / 48 / 128 齐全（`icons/`）
- [ ] 商店截图：书架、正文、目录、搜索、朗读状态各一张
- [ ] 隐私政策页面可访问（GitHub Pages 即可），内容与「数据使用声明」一致
- [ ] 版本号与 `CHANGELOG`（若有）同步
