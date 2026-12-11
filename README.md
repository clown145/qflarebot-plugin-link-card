# qflarebot-plugin-link-card

QFlareBot 智能链接解析卡片插件：自动识别群聊与单聊中的 **B 站**、**GitHub**、**arXiv**、**知乎** 链接，抓取标题、封面、关键指标与摘要发送精炼卡片，并在卡片底部内嵌 QQ 回调按钮「**AI 总结**」。

## 核心特性

- **零预消费按需 AI 总结**（`depends: { llm: 'optional' }`）：
  - 群友不点击「AI 总结」按钮，绝不调用大模型、零费用；
  - 点击按钮走 `INTERACTION_CREATE` 的 `event_id` 被动回复，不消耗主动消息额度；
  - 总结结果缓存到 D1：多人重复点击直接零费用复用缓存，同时通过 D1 原子并发锁防止连点重复计费；
  - 未安装或停用 `llm` 插件时自动隐藏按钮，卡片解析照常可用。
- **四大站点深度适配**：
  - **B 站**：`bilibili.com/video/BV…/av…`（兼容 `/zh-Hans/video/…` 等语言路径）、`b23.tv` / `bili2233.cn` / `acg.tv` 短链自动追踪（拿到 `BV`/`av` 即止跳）、裸 `BV` 号识别；展示 UP 主、分区、时长、播放/点赞/投币/收藏、封面图与简介；主域遇 `412` 自动回退官方备用域 `api.biliapi.net` / `api.biliapi.com`，也支持面板配置自建反代 `bilibili_api_base` 或 `bilibili_cookie` 彻底规避 Cloudflare 机房 IP 风控。
  - **GitHub**：仓库主页、Issue、PR、Release Tag；**免 Token 默认直接解析 GitHub 网页 SSR 元信息**（Star / Fork / 协议 / Topics / 状态 / 简介与官方社交预览图）并按需从 `raw.githubusercontent.com` 拉取 `README.md`，完全不触碰易 403 限流的匿名 `api.github.com`；可选配置只读 Token（`writeOnly`）切换至鉴权 API（5,000 req/h）补全主语言、Open Issues 与完整 Issue/PR/Release 正文。
  - **arXiv**：`arxiv.org/abs|pdf|html/<id>` 与裸 `arXiv:xxxx.xxxxx` 编号；官方 Atom API 提取标题、作者、领域、会议备注与完整 Abstract，点击「AI 总结」零二次请求秒出中文论文速读。
  - **知乎**：问答、问题、专栏文章；知乎匿名接口现要求登录态（40353），支持在面板填写可选 `zhihu_cookie`（`writeOnly`）或自建 `fxzhihu` 预览服务地址（`zhihu_preview_base`），并附安全防盗链封面透传路由；自动监听未配登录态遇 403 时静默跳过不刷群。
- **Workers Free 友好**：
  - 清单正则仅命中四大站链接，无链接普通消息不加载插件（0 CPU、0 D1）；
  - 全量缓存落 D1 `WITHOUT ROWID` 无二级索引表（1 行/写），不占 KV 1,000 次/天写额度；
  - 逐跳重定向 SSRF 防护 + 流式字节上限截断，保护 10 ms CPU 与 128 MB 内存预算。
- **无原生 Markdown 权限自动降级**：若机器人尚未开通原生 Markdown / 按钮权限或处于频道场景，自动退回纯文本卡片并附 `/link sum <短ID>` 降级指令。
- **统一 Agent 工具**：向 `core.tools` 暴露 `link-card.parse`（只读），支持 Agent 插件直接复用结构化解析结果。

## 指令

| 指令 | 别名 | 说明 |
| --- | --- | --- |
| `/link <链接>` | `/解析链接`、`/card` | 手动解析链接卡片（也支持引用含链接的消息后直接发送 `/link`） |
| `/link sum <链接或短ID>` | `/总结链接` | 解析并直接生成 AI 总结 |
| `/link help` | — | 查看帮助与当前支持站点/AI 状态 |

> 群内无需 `@机器人` 自动监听链接，需在群聊设置中为机器人开启「获取群内全部消息」；未开启时可通过 `@机器人 <链接>`、`/link <链接>` 或引用消息回复 `/link` 使用。

## 本地开发与构建

```bash
# 与 QFlareBot 仓库同级目录执行
npm install
npm run typecheck
npm test
npm run sync   # 构建 dist/ 并同步根目录 manifest.json
```
