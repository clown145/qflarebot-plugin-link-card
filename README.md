# qflarebot-plugin-link-card

QFlareBot 智能链接解析卡片插件：专为 Cloudflare Workers 零配置开箱即用设计，自动识别群聊与单聊中的 **GitHub**、**arXiv**、**X / Twitter**、**YouTube**、**Hugging Face**、**Hacker News**、**Wikipedia**、**Bluesky** 链接，生成结构化 QQ Markdown 卡片，并内嵌「**AI 总结**」回调按钮。

## 核心特性

- **零配置、Cloudflare Workers 开箱即稳**：所有 8 个站点均无需 Cookie、无需强制 API Key，默认不撞机房 IP 限流。
- **海外图床经 Worker 自动代理**：QQ 官方服务器在国内无法直连 `pbs.twimg.com`、`i.ytimg.com`、`thumb.wikimedia.org`、`cdn.bsky.app`，插件通过内置的 `/p/link-card/img/:id` 严格白名单代理把推文配图、YouTube 封面与词条配图直接送进 QQ 群。
- **按需 AI 总结**（`depends: { llm: 'optional' }`）：
  - 未点击按钮零模型调用；点击走 `INTERACTION_CREATE` `event_id` 被动回复；
  - GitHub / Hugging Face 点击总结时才按需拉取并清洗 `README.md`，不拖慢发卡；
  - D1 缓存 + 原子并发锁防重复计费，自动适配思考/推理模型（如 Workers AI `qwen3` / Gemini）。
- **模块化站点解析器架构**：每个平台独立成单文件（`src/parsers/<site>.ts`）并通过 `src/parsers/registry.ts` 统一注册，内聚抓取、按需语料补全、图床代理白名单与 AI 提示词，扩展新平台零耦合。

## 支持站点

| 平台 | 支持格式 | 展示与总结能力 |
| --- | --- | --- |
| **GitHub** | 仓库 / Issue / PR / Release | 默认网页 SSR 直出 Star / Fork / 协议 / Topics / 状态与简介（免匿名 API 403），总结按需拉取 `raw.githubusercontent.com` README；可选配只读 Token 切鉴权 API |
| **arXiv** | `arxiv.org/abs\|pdf\|html/...`、裸 `arXiv:...` | 官方 Atom API 提取标题、作者、领域、备注与完整摘要，一键中文论文速读 |
| **X / Twitter** | `x.com` / `twitter.com` / `fxtwitter.com` / `vxtwitter.com` | 推文全文、引用推文、X 长文、转评赞浏览与经 Worker 代理的配图 |
| **YouTube** | `youtube.com/watch` / `youtu.be` / `shorts` / `live` | 官方 oEmbed 标题、频道名与经 Worker 代理的高清封面图 |
| **Hugging Face** | 模型 / 数据集 / Space / 论文 | 官方公开 API 提取下载量、点赞、任务、框架、协议与标签，总结按需拉取模型卡 README |
| **Hacker News** | `news.ycombinator.com/item?id=...` | 官方 Algolia API 提取热度、评论数、发帖正文与前排热评供 AI 提炼社区观点 |
| **Wikipedia** | 多语言 `<lang>.wikipedia.org/wiki/...` | 官方 Wikimedia REST API 提取词条简述、摘要与经 Worker 代理的词条配图 |
| **Bluesky** | `bsky.app/profile/.../post/...` | 官方公开 AppView API 提取帖文、互动数据、引用与经 Worker 代理的配图 |

## 指令

| 指令 | 别名 | 说明 |
| --- | --- | --- |
| `/link <链接>` | `/解析链接`、`/card` | 手动解析链接卡片（也支持引用含链接的消息后直接发送 `/link`） |
| `/link sum <链接或短ID>` | `/总结链接` | 解析并直接生成 AI 总结 |
| `/link help` | — | 查看帮助与当前支持站点/AI 状态 |

## 本地开发与构建

```bash
npm install
npm run typecheck
npm test
npm run sync
```
