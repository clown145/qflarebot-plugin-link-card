import type { JsonSchema } from '@qqbot/sdk'

export type SiteKind = 'bilibili' | 'github' | 'arxiv' | 'zhihu'

export const ALL_SITES: readonly SiteKind[] = ['bilibili', 'github', 'arxiv', 'zhihu']

export type CardLayout = 'image_and_card' | 'markdown_only'

export interface Config {
  /** 是否在群聊/单聊中通过正则自动解析链接 */
  auto_parse_enabled: boolean
  /** 开启自动解析与支持解析的站点列表 */
  enabled_sites: SiteKind[]
  /** 是否自动识别消息中的裸 BV 号（如 BV1xx411c7mD） */
  parse_bare_bv: boolean
  /** 是否自动识别消息中的裸 arXiv 编号（如 arXiv:2401.12345） */
  parse_bare_arxiv: boolean
  /** 单条消息最多解析几条链接（1–3） */
  max_links_per_message: number
  /** 同会话同一链接的防重复解析冷却时间（秒，0 表示不限） */
  group_dedupe_seconds: number
  /** 卡片展示形态：先封面图再 Markdown 卡片，或仅单条 Markdown 卡片 */
  card_layout: CardLayout
  /** 卡片正文摘要最大字符数 */
  abstract_max_chars: number
  /** 是否启用底部「AI 总结」回调按钮（需已安装并启用 llm 插件） */
  ai_summary_enabled: boolean
  /** AI 总结使用的模型别名（留空则使用 llm 插件的默认模型） */
  llm_model: string
  /** AI 总结输出 token 上限 */
  summary_max_tokens: number
  /** 单用户点击「AI 总结」的冷却时间（秒，Bot 管理员不受限） */
  summary_cooldown_seconds: number
  /** 卡片元信息与 AI 总结在 D1 中的缓存时长（小时） */
  cache_ttl_hours: number
  /** AI 总结补充提示词（可选） */
  summary_prompt_extra: string
  /** 抓取外部站点接口的超时时间（毫秒） */
  request_timeout_ms: number
  /** GitHub Personal Access Token（可选，匿名限 60 次/小时，配置后提至 5000 次/小时） */
  github_token: string
  /** B 站 Cookie（可选，遇到边缘 IP 风控时填写） */
  bilibili_cookie: string
  /** B 站 API 中转基地址（可选，当 Cloudflare 节点 IP 被 B 站 412 封禁时填写自建反代地址） */
  bilibili_api_base: string
  /** 知乎 Cookie（可选，提升知乎问答/专栏抓取成功率） */
  zhihu_cookie: string
  /** 知乎预览服务基地址（可选，如自建 fxzhihu 实例 https://fxzhihu.example.com） */
  zhihu_preview_base: string
}

export const DEFAULT_CONFIG: Config = {
  auto_parse_enabled: true,
  enabled_sites: ['bilibili', 'github', 'arxiv', 'zhihu'],
  parse_bare_bv: true,
  parse_bare_arxiv: true,
  max_links_per_message: 1,
  group_dedupe_seconds: 300,
  card_layout: 'image_and_card',
  abstract_max_chars: 180,
  ai_summary_enabled: true,
  llm_model: '',
  summary_max_tokens: 1500,
  summary_cooldown_seconds: 20,
  cache_ttl_hours: 24,
  summary_prompt_extra: '',
  request_timeout_ms: 8000,
  github_token: '',
  bilibili_cookie: '',
  bilibili_api_base: '',
  zhihu_cookie: '',
  zhihu_preview_base: '',
}

export const CONFIG_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    auto_parse_enabled: {
      type: 'boolean',
      title: '自动监听并解析链接',
      description: '开启后自动识别群聊与单聊中的受支持链接并发送精炼卡片；群内无需 @ 触发需要开启「获取群内全部消息」。关闭后仍可使用 `/link` 手动解析。',
      default: DEFAULT_CONFIG.auto_parse_enabled,
    },
    enabled_sites: {
      type: 'array',
      title: '启用的站点',
      description: '选择要解析的站点；未选中的站点在自动监听和 `/link` 中均会跳过。',
      items: {
        oneOf: [
          { const: 'bilibili', title: 'B 站（视频 / b23·bili2233 短链 / BV 号）' },
          { const: 'github', title: 'GitHub（仓库 / Issue / PR / Release）' },
          { const: 'arxiv', title: 'arXiv（论文摘要 / PDF / 编号）' },
          { const: 'zhihu', title: '知乎（问答 / 专栏）' },
        ],
      },
      default: DEFAULT_CONFIG.enabled_sites,
    },
    parse_bare_bv: {
      type: 'boolean',
      title: '识别裸 BV 号',
      description: '自动识别消息中直接发送的 B 站视频号（如 `BV1xx411c7mD`），无需完整链接。',
      default: DEFAULT_CONFIG.parse_bare_bv,
    },
    parse_bare_arxiv: {
      type: 'boolean',
      title: '识别裸 arXiv 编号',
      description: '自动识别消息中的 `arXiv:2401.12345` 格式论文编号。',
      default: DEFAULT_CONFIG.parse_bare_arxiv,
    },
    max_links_per_message: {
      type: 'integer',
      title: '单条消息最多解析条数',
      description: '一条消息同时包含多个链接时的解析上限，避免刷屏（受 QQ 单次 5 条被动回复上限自动约束）。',
      minimum: 1,
      maximum: 3,
      default: DEFAULT_CONFIG.max_links_per_message,
    },
    group_dedupe_seconds: {
      type: 'integer',
      title: '同会话重复链接冷却（秒）',
      description: '同一群或单聊在此时间内重复出现同一链接时不再重复发卡，填 `0` 关闭去重。',
      minimum: 0,
      maximum: 86400,
      default: DEFAULT_CONFIG.group_dedupe_seconds,
    },
    card_layout: {
      oneOf: [
        { const: 'image_and_card', title: '封面图 + 精炼信息卡（推荐）' },
        { const: 'markdown_only', title: '仅单条 Markdown 信息卡（不发封面图）' },
      ],
      title: '卡片形态',
      description: 'QQ 富媒体图片与带按钮的 Markdown 不能合并为单条消息；推荐模式会在有封面且额度充足时先发封面图再紧跟卡片与按钮。',
      default: DEFAULT_CONFIG.card_layout,
    },
    abstract_max_chars: {
      type: 'integer',
      title: '卡片摘要最大字数',
      description: '控制卡片正文中简介/摘要的展示长度（完整内容仍会保留供 AI 总结使用）。',
      minimum: 60,
      maximum: 500,
      default: DEFAULT_CONFIG.abstract_max_chars,
    },
    ai_summary_enabled: {
      type: 'boolean',
      title: '启用「AI 总结」回调按钮',
      description: '仅在检测到已安装并启用 `llm` 插件时才会显示按钮；群友不点击不调模型、零费用。',
      default: DEFAULT_CONFIG.ai_summary_enabled,
    },
    llm_model: {
      type: 'string',
      title: 'AI 总结模型别名（可选）',
      description: '填写 `llm` 插件中配置的对话模型别名（建议选快速低价模型）；留空则使用 `llm` 默认模型。',
      'x-showIf': { ai_summary_enabled: true },
      default: DEFAULT_CONFIG.llm_model,
    },
    summary_max_tokens: {
      type: 'integer',
      title: 'AI 总结输出 Token 上限',
      description: '限制单次总结输出长度以控制耗时与费用（思考/推理模型会把思考过程计入该配额，建议不低于 1000）。',
      minimum: 200,
      maximum: 4096,
      'x-showIf': { ai_summary_enabled: true },
      default: DEFAULT_CONFIG.summary_max_tokens,
    },
    summary_cooldown_seconds: {
      type: 'integer',
      title: '单用户总结冷却（秒）',
      description: '同一用户两次触发新 AI 总结的最小间隔（命中缓存时不计冷却，Bot 管理员不受限）。',
      minimum: 0,
      maximum: 3600,
      'x-showIf': { ai_summary_enabled: true },
      default: DEFAULT_CONFIG.summary_cooldown_seconds,
    },
    cache_ttl_hours: {
      type: 'integer',
      title: '卡片与总结缓存时长（小时）',
      description: '解析结果与 AI 总结缓存在 D1 中，有效期内重复点击或重复发链接零上游请求、零模型费用。',
      minimum: 1,
      maximum: 168,
      default: DEFAULT_CONFIG.cache_ttl_hours,
    },
    summary_prompt_extra: {
      type: 'string',
      format: 'textarea',
      title: 'AI 总结补充要求（可选）',
      description: '附加到系统提示词末尾的自定义风格或偏好，例如「偏向技术实现细节」。',
      'x-showIf': { ai_summary_enabled: true },
      default: DEFAULT_CONFIG.summary_prompt_extra,
    },
    request_timeout_ms: {
      type: 'integer',
      title: '站点抓取超时（毫秒）',
      description: '单个外部站点请求的超时上限（3000–15000 ms）。',
      minimum: 3000,
      maximum: 15000,
      default: DEFAULT_CONFIG.request_timeout_ms,
    },
    github_token: {
      type: 'string',
      writeOnly: true,
      title: 'GitHub Token（可选）',
      description: '未填写时直接解析 GitHub 网页元信息与 raw README（不触碰易 403 限流的匿名 API）；填入只读 PAT 后改走鉴权 API（5,000 次/小时），可补全主语言、Open Issues 与完整 Issue/PR/Release 正文。',
      default: '',
    },
    bilibili_cookie: {
      type: 'string',
      writeOnly: true,
      title: 'B 站 Cookie（可选）',
      description: '仅当 Cloudflare 边缘 IP 遇到 B 站 `-352` / `412` 风控时选填（如 `SESSDATA=...; buvid3=...`）。',
      default: '',
    },
    bilibili_api_base: {
      type: 'string',
      title: 'B 站 API 中转地址（可选）',
      description: 'Cloudflare Workers 机房 IP（AS13335）常被 B 站返回 HTTP 412；可填入自建反代 HTTPS 基地址（如 `https://bili-api.example.com`，需转发 `/x/web-interface/view` 至 `api.bilibili.com`），插件不会向其转发 Cookie。',
      default: '',
    },
    zhihu_cookie: {
      type: 'string',
      writeOnly: true,
      title: '知乎 Cookie（可选）',
      description: '知乎匿名接口要求登录态（40353），填入浏览器登录后的完整 Cookie（含 `z_c0` / `d_c0`）即可解析问答与专栏。',
      default: '',
    },
    zhihu_preview_base: {
      type: 'string',
      title: '知乎预览服务地址（可选）',
      description: '如不想填写 Cookie，可填入自建的 [fxzhihu](https://github.com/frostming/fxzhihu) 等 OpenGraph 预览服务 HTTPS 基地址（如 `https://fxzhihu.example.com`），插件不会向其发送 Cookie。',
      default: '',
    },
  },
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function normalizeSites(raw: unknown): SiteKind[] {
  if (!Array.isArray(raw)) return [...DEFAULT_CONFIG.enabled_sites]
  const valid = new Set<SiteKind>(ALL_SITES)
  const out: SiteKind[] = []
  for (const item of raw) {
    if (typeof item === 'string' && valid.has(item as SiteKind) && !out.includes(item as SiteKind)) {
      out.push(item as SiteKind)
    }
  }
  return out
}

/** 清理 HTTP 请求头凭据中的换行与控制字符，避免构造 Headers 时抛出 TypeError */
function sanitizeHeaderSecret(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').replace(/ {2,}/g, ' ').trim()
}

export function resolveConfig(raw: Partial<Config> | undefined): Config {
  const c = raw ?? {}
  return {
    auto_parse_enabled: typeof c.auto_parse_enabled === 'boolean' ? c.auto_parse_enabled : DEFAULT_CONFIG.auto_parse_enabled,
    enabled_sites: normalizeSites(c.enabled_sites),
    parse_bare_bv: typeof c.parse_bare_bv === 'boolean' ? c.parse_bare_bv : DEFAULT_CONFIG.parse_bare_bv,
    parse_bare_arxiv: typeof c.parse_bare_arxiv === 'boolean' ? c.parse_bare_arxiv : DEFAULT_CONFIG.parse_bare_arxiv,
    max_links_per_message: clampInt(c.max_links_per_message, DEFAULT_CONFIG.max_links_per_message, 1, 3),
    group_dedupe_seconds: clampInt(c.group_dedupe_seconds, DEFAULT_CONFIG.group_dedupe_seconds, 0, 86400),
    card_layout: c.card_layout === 'markdown_only' ? 'markdown_only' : 'image_and_card',
    abstract_max_chars: clampInt(c.abstract_max_chars, DEFAULT_CONFIG.abstract_max_chars, 60, 500),
    ai_summary_enabled: typeof c.ai_summary_enabled === 'boolean' ? c.ai_summary_enabled : DEFAULT_CONFIG.ai_summary_enabled,
    llm_model: typeof c.llm_model === 'string' ? c.llm_model.trim() : '',
    summary_max_tokens: clampInt(c.summary_max_tokens, DEFAULT_CONFIG.summary_max_tokens, 200, 4096),
    summary_cooldown_seconds: clampInt(c.summary_cooldown_seconds, DEFAULT_CONFIG.summary_cooldown_seconds, 0, 3600),
    cache_ttl_hours: clampInt(c.cache_ttl_hours, DEFAULT_CONFIG.cache_ttl_hours, 1, 168),
    summary_prompt_extra: typeof c.summary_prompt_extra === 'string' ? c.summary_prompt_extra.trim().slice(0, 600) : '',
    request_timeout_ms: clampInt(c.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 3000, 15000),
    github_token: sanitizeHeaderSecret(c.github_token),
    bilibili_cookie: sanitizeHeaderSecret(c.bilibili_cookie),
    bilibili_api_base: typeof c.bilibili_api_base === 'string' ? c.bilibili_api_base.trim().replace(/\/+$/, '') : '',
    zhihu_cookie: sanitizeHeaderSecret(c.zhihu_cookie),
    zhihu_preview_base: typeof c.zhihu_preview_base === 'string' ? c.zhihu_preview_base.trim().replace(/\/+$/, '') : '',
  }
}
