# qflarebot-plugin-link-card

QFlareBot 智能链接解析卡片插件：专为 Cloudflare Workers 零配置开箱即用设计，自动识别群聊与单聊中的 **GitHub**、**arXiv**、**X / Twitter**、**YouTube**、**Hugging Face**、**Hacker News**、**Wikipedia**、**Bluesky** 链接，生成结构化 QQ Markdown 卡片，并内嵌「**AI 总结**」回调按钮与只读 Agent 工具。

## 核心特性

- **零配置、Cloudflare Workers 开箱即稳**：所有 8 个站点均无需 Cookie、无需强制 API Key，默认不撞机房 IP 限流。
- **海外图床经 Worker 自动代理**：QQ 官方服务器在国内难以直连 `pbs.twimg.com`、`i.ytimg.com`、`thumb.wikimedia.org` / `upload.wikimedia.org`（`.wikimedia.org`）与 `cdn.bsky.app`（`.bsky.app` / `.bsky.network`）。插件通过内置的 `/p/link-card/img/:id` 严格白名单代理，把推文配图、YouTube 封面与词条配图安全送进 QQ 群（要求 Bot 已配置 `publicUrl`）。
- **按需 AI 总结**（`depends: { llm: 'optional' }`）：
  - 未点击按钮零模型调用；点击走 `INTERACTION_CREATE` `event_id` 被动回复；
  - GitHub / Hugging Face 点击总结时才按需拉取并清洗 `README.md`，不拖慢发卡；
  - D1 缓存 + 原子并发锁防重复计费，自动适配思考/推理模型（如 Workers AI `qwen3` / Gemini）。
- **模块化站点解析器架构**：每个平台独立成单文件（`src/parsers/<site>.ts`）并通过 `src/parsers/registry.ts` 统一注册，内聚抓取、卡片排版、按需语料补全、图床代理白名单与 AI 提示词，扩展新平台零耦合。

## 支持站点

| 平台 | 支持格式 | 展示与总结能力 |
| --- | --- | --- |
| **GitHub** | 仓库 / Issue / PR / Release | 默认网页 SSR 直出 Star / Fork / 协议 / Topics / 简介 / PR 与 Issue 状态 / Release 正文（免匿名 API 403），总结按需拉取 `raw.githubusercontent.com` README；可选配只读 Token 切鉴权 API 补全主语言、Open Issues、更新时间与 Issue/PR 标签/评论数/完整正文 |
| **arXiv** | `arxiv.org/abs\|pdf\|html/...`、裸 `arXiv:...` | 官方 Atom API 提取标题、作者、领域、发表日期、备注与完整摘要，一键中文论文速读 |
| **X / Twitter** | `x.com` / `twitter.com` / `fxtwitter.com` / `vxtwitter.com` / `fixupx.com` / `fixvx.com`（含 `/i/status/` 与 `/i/web/status/`） | 推文全文、X 长文、转评赞浏览与经 Worker 代理的配图；引用推文与社区附注会自动并入 AI 总结语料 |
| **YouTube** | `youtube.com/watch` / `youtu.be` / `shorts` / `live` | 官方 oEmbed 提取标题、频道名、类型与经 Worker 代理的封面图（默认回退 `hqdefault.jpg`）；AI 总结基于标题/频道等基础元信息解读并如实说明未观看画面或字幕 |
| **Hugging Face** | 模型 / 数据集 / Space / 论文 | 官方公开 API 提取下载量、点赞、任务、框架、协议与去重标签，总结按需拉取并清洗模型卡/数据集卡 README |
| **Hacker News** | `news.ycombinator.com/item?id=...` | 官方 Algolia API 提取热度、评论数与发帖正文，并抓取前排顶层热评供 AI 提炼社区观点 |
| **Wikipedia** | 多语言 `<lang>.wikipedia.org/wiki/...`（含 `simple`、`zh-classical`、`zh-min-nan`、`be-tarask` 及含 `/`、`'`、多组括号的词条） | 官方 Wikimedia REST API 提取词条简述、摘要、更新时间与经 Worker 代理的词条配图 |
| **Bluesky** | `bsky.app/profile/.../post/...` | 官方公开 AppView API 提取帖文、互动数据与经 Worker 代理的配图；附带外链卡片与引用帖文会自动并入 AI 总结语料 |

## 指令

| 指令 | 别名 | 说明 |
| --- | --- | --- |
| `/link <链接>` | `/解析链接`、`/card` | 手动解析链接卡片（也支持引用含链接的消息后直接发送 `/link`） |
| `/link sum <链接或短ID>` | `/总结链接` | 解析并直接生成 AI 总结 |
| `/link help` | — | 查看帮助与当前支持站点/AI 状态 |

## Agent 工具

插件向 QFlareBot Agent 注册只读工具 `link-card.parse`（`permission: member`、`sideEffect: none`、超时上限 12 秒，内部解析预算 ≤ 11 秒）：

- 输入：`{ url: string }`（受支持的 8 大平台链接或裸 `arXiv:...` 编号，受 `enabled_sites` 与 `parse_bare_arxiv` 配置约束）；
- 输出：返回规范化后的 `id`、`site`、`title`、`author`、`category`、`publishedAt`、`metrics` 与去重后的 `excerpt` 文本，不向群聊发消息。

## 关键配置说明

- `enabled_sites` / `parse_bare_arxiv`：同时作用于自动监听、`/link`、`/link sum` 与 Agent 工具 `link-card.parse`。
- `card_layout`：默认 `image_and_card`（先封面图再信息卡）。X / YouTube / Wikipedia / Bluesky 等海外图床需经 `/p/link-card/img/:id` 代理，要求 Bot 已配置 `publicUrl`；未配置 `publicUrl` 时自动跳过需代理的封面图、直接发文字卡。
- `ai_summary_enabled`：同时控制「AI 总结」回调按钮与 `/link sum` 指令；依赖可选的 `llm` 插件。
- `request_timeout_ms`：单次抓取超时（3000–15000 ms）；部分内部链路另设更低封顶（封面代理 ≤ 8s、Agent 工具 ≤ 11s、README 按需抓取 ≤ 4s）。
- `github_token`：留空走网页 SSR + raw README（零匿名 API 限流）；填入只读 PAT 后改走鉴权 API（5,000 次/小时）补全主语言、Open Issues、更新时间及 Issue/PR 完整正文与标签。

## 扩展新平台

新增一个受支持平台仅需 4 步：

1. 新建 `src/parsers/<site>.ts`，实现 `SiteParserModule<K>`（包含 `parse`、`formatCard`、`summaryPrompt`，按需提供 `fetchExtraContext` 与 `proxyImageHostSuffixes`）；
2. 在 `src/parsers/registry.ts` 的 `SITE_PARSERS` 中注册该模块；
3. 在 `src/parsers/extract.ts` 的 `URL_TRIGGER_REGEX_PATTERN` 与 `parseUrlTarget`（及 `src/parsers/types.ts` 的 `ExtractedTarget`）补充链接匹配规则；
4. 在 `src/config.ts` 的 `SiteKind`、`ALL_SITES`、`DEFAULT_CONFIG` 与 `CONFIG_SCHEMA` 中添加站点选项，然后运行 `npm run sync` 同步 `manifest.json`。

## 本地开发与构建

```bash
npm install
npm run typecheck
npm test
npm run sync
```
