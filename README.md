# qflarebot-plugin-link-card

QFlareBot 智能链接解析卡片插件：专为 Cloudflare Workers 零配置开箱即用设计，自动识别群聊与单聊中的 **14 个常见海外与技术/ACGN 站点**链接，生成结构化 QQ Markdown 卡片，并内嵌「**AI 总结**」回调按钮。

## 核心特性

- **零配置、Cloudflare Workers 开箱即稳**：全部 14 个站点均走官方公开接口或稳定网页 SSR，无需 Cookie、无需强制 API Key，不撞机房 IP 限流。
- **海外图床经 Worker 自动代理**：QQ 官方服务器在国内直连不到 `*.twimg.com`、`*.ytimg.com`、`*.wikimedia.org`（含 `thumb.wikimedia.org` 与 `upload.wikimedia.org`）、`*.bsky.app`、`*.bsky.network`、`*.bgm.tv`、`*.scdn.co`、`*.spotifycdn.com`。插件通过内置的 `/p/link-card/img/:id` 白名单代理路由把配图直接送进 QQ 群（需在 Bot 设置中配置 `publicUrl`；未配置时自动跳过需代理的封面图，卡片正文照常发送）。
- **按需 AI 总结**（`depends: { llm: 'optional' }`）：
  - 未点击按钮零模型调用；点击走 `INTERACTION_CREATE` `event_id` 被动回复；
  - GitHub / GitLab / Hugging Face / npm 点击总结时才按需拉取并清洗 `README.md`，不拖慢发卡；
  - D1 缓存 + 原子并发锁防重复计费，自动适配思考/推理模型（如 Workers AI `qwen3` / Gemini）。
- **模块化站点解析器架构**：每个平台独立成单文件（`src/parsers/<site>.ts`），内聚抓取、卡片排版（`formatCard`）、按需语料补全、图床代理白名单与 AI 提示词；新增站点只需新增单文件并在 `src/parsers/registry.ts`、`src/parsers/extract.ts`、`src/config.ts` 注册。

## 支持站点（14 个）

| 平台 | 支持格式 | 展示与总结能力 |
| --- | --- | --- |
| **GitHub** | 仓库 / Issue / PR / Release | 默认网页 SSR 直出 Star / Fork / 协议 / Topics / PR 状态与日期 / Release 正文（免匿名 API 403），总结按需拉取 `raw.githubusercontent.com` README；可选配只读 Token 切鉴权 API（5,000 req/h） |
| **GitLab** | 仓库（含子组） / Issue / MR | 官方公开 REST API 直出 Star / Fork / Topics / 状态与评论数，总结按需拉取原始 `README.md` |
| **arXiv** | `arxiv.org/abs\|pdf\|html/...`、裸 `arXiv:...` | 官方 Atom API 提取标题、作者、领域、备注与完整摘要，一键中文论文速读 |
| **X / Twitter** | `x.com` / `twitter.com` / `fxtwitter.com` / `vxtwitter.com` / `fixupx.com` / `fixvx.com`（含 `/i/web/status/`） | 推文全文、X 长文、转评赞浏览与经 Worker 代理的配图；引用推文与社区附注会在点击 AI 总结时一并传入 |
| **YouTube** | `youtube.com/watch` / `youtu.be` / `shorts` / `live` | 官方 oEmbed 标题、频道名与经 Worker 代理的缩略图（`hqdefault.jpg`）；AI 总结仅基于标题与频道元信息 |
| **Hugging Face** | 模型 / 数据集 / Space / 论文 | 官方公开 API 提取下载量、点赞、任务、框架、协议与标签，总结按需拉取清洗模型卡 README |
| **Hacker News** | `news.ycombinator.com/item?id=...` | Algolia API（超大热帖自动回退官方 Firebase API）提取热度、评论数、发帖正文与前 5 条一级评论供 AI 提炼社区观点 |
| **Wikipedia** | 多语言 `<lang>.wikipedia.org/wiki/...`（含 `simple`、`zh-classical`、`zh-min-nan` 与含 `/`、`'` 词条） | 官方 Wikimedia REST API 提取词条简述、摘要、更新时间与经 Worker 代理的配图 |
| **Bluesky** | `bsky.app/profile/.../post/...` | 官方公开 AppView API 提取帖文、互动数据与经 Worker 代理的配图；引用帖文与外链卡片会在 AI 总结时传入 |
| **Bangumi 番组计划** | `bgm.tv` / `bangumi.tv` / `chii.in` `/subject/<id>` | 官方公开 API 提取中/日文标题、评分、排名、平台/话数、标签、简介与经 Worker 代理的封面图 |
| **Spotify** | `open.spotify.com/(track\|album\|playlist\|episode\|show\|artist)/<id>` | 官方免鉴权 oEmbed 提取标题、类型与经 Worker 代理的专辑/歌单封面图 |
| **npm** | `npmjs.com/package/<pkg>`（含 `@scope/pkg`） | 官方 Registry + 周下载量 API 提取最新版本、周下载、协议、作者、关键词与简介，总结按需拉取 README |
| **PyPI** | `pypi.org/project/<pkg>` | 官方 JSON API（支持超大历史包前部 `info` 流式提取）提取版本、Python 要求、协议、作者、简介与完整说明 |
| **crates.io** | `crates.io/crates/<name>` | 官方精简 API 提取最新稳定版本、近 90 天/总下载量、协议、关键词与简介 |

## 指令与 Agent 工具

| 入口 | 别名 / ID | 说明 |
| --- | --- | --- |
| `/link <链接>` | `/解析链接`、`/card` | 手动解析链接卡片（也支持引用含链接的消息后直接发送 `/link`） |
| `/link sum <链接或短ID>` | `/总结链接` | 解析并直接生成 AI 总结（受「启用 AI 总结」开关控制） |
| `/link help` | — | 查看帮助与当前支持站点/AI 状态 |
| `link-card.parse` | Agent 只读工具 | 供 Agent 插件调用，返回结构化标题、作者、指标与正文摘录（仅只读查询，不发消息） |

## 主要配置项

- `auto_parse_enabled` / `enabled_sites` / `parse_bare_arxiv`：控制自动监听、启用站点（同时影响 `/link`、`/link sum` 与 Agent 工具）及裸 arXiv 编号识别。
- `card_layout`：默认 `image_and_card`（封面图 + 信息卡），可选 `markdown_only`；X / YouTube / Wikipedia / Bluesky / Bangumi / Spotify 封面依赖 Bot 配置 `publicUrl`。
- `ai_summary_enabled` / `llm_model` / `summary_max_tokens` / `summary_cooldown_seconds`：控制回调按钮与 `/link sum`、模型别名、输出配额（思考模型建议 ≥ 1000）及单用户冷却。
- `request_timeout_ms`：外部请求超时（3000–15000 ms；内部对封面代理 ≤ 8s、Agent 工具 ≤ 11s、README 补抓 ≤ 4s 另有上限）。
- `github_token`（可选，`writeOnly`）：仅用于将 GitHub 切换至鉴权 API（5,000 req/h）。

## 本地开发与构建

```bash
npm install
npm run typecheck
npm test
npm run sync
```
