import { button, keyboard } from '@qqbot/sdk'
import type { OutgoingMessage, PluginContext, SendResult, Session } from '@qqbot/sdk'
import type { Config } from './config.js'
import { clipText, escapeMarkdown, sanitizeForQQText, sanitizeSummaryForQQ } from './html.js'
import {
  getSiteDisplayName,
  getSiteParser,
  type CardFormatHelpers,
  type ParsedLinkData,
} from './parsers/index.js'
import type { SummaryMeta } from './store.js'

export const SUMMARY_BUTTON_ID = 'lc_sum'

const MARKDOWN_OR_KEYBOARD_ERR_RE = /markdown|keyboard|button|模板|按钮|原生/i

export interface ReplyBudget {
  /** 本次事件剩余的被动回复条数（QQ 默认上限 5） */
  remaining: number
  /** 当前事件中是否已观察到 Markdown / 键盘被平台拒收，后续消息直接降级纯文本避免重复扣额度 */
  markdownButtonsDenied: boolean
  /** 当前事件中是否已确认平台接受 Markdown / 键盘；未确认前发独立封面需多预留 1 条回退额度 */
  markdownButtonsConfirmed: boolean
}

export function createReplyBudget(max = 5): ReplyBudget {
  return { remaining: Math.max(0, max), markdownButtonsDenied: false, markdownButtonsConfirmed: false }
}

/**
 * 仅当平台明确因 Markdown / 键盘权限或格式拒收（code 50056，或 400/403 且错误信息指向 markdown/keyboard/模板/按钮）时
 * 触发纯文本降级，避免把 403 内容审核/禁言或 401/404/429/5xx 误判为无 Markdown 权限。
 */
export function isMarkdownOrKeyboardRejected(res: SendResult): boolean {
  if (res.ok) return false
  if (res.code === 50056) return true
  if ((res.status === 400 || res.status === 403) && typeof res.error === 'string') {
    return MARKDOWN_OR_KEYBOARD_ERR_RE.test(res.error)
  }
  return false
}

export interface RenderedCard {
  markdown: string
  plain: string
  plainWithSumHint: string
  message: OutgoingMessage
  hasAiButton: boolean
}

function formatCodePill(raw: string): string {
  const clean = raw.replace(/[`\r\n]+/g, '').trim()
  return clean ? `\`${clean}\`` : ''
}

function formatTagPills(category: string): { md: string; plain: string } {
  const tags = category
    .split(/\s*\/\s*/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6)
  return {
    md: tags.map(formatCodePill).filter(Boolean).join(' '),
    plain: tags.join(' / '),
  }
}

const CARD_FORMAT_HELPERS: CardFormatHelpers = {
  escapeMarkdown,
  formatCodePill,
  formatTagPills,
}

/** 对来自上游站点的自由文本执行 QQ 外链与标签消毒，绝不回退到未消毒原文，避免注入标签/外链绕过。 */
function sanitizeCardData(data: ParsedLinkData): ParsedLinkData {
  const { author: rawAuthor, category: rawCategory, ...rest } = data
  const safeBadge = sanitizeForQQText(data.badge) || data.siteLabel
  const safeTitle = sanitizeForQQText(data.title) || safeBadge || data.siteLabel
  const safeAuthor = rawAuthor ? sanitizeForQQText(rawAuthor) : undefined
  const safeCategory = rawCategory ? sanitizeForQQText(rawCategory) : undefined
  const safeMetrics = data.metrics
    .map((m) => ({
      label: m.label,
      value: sanitizeForQQText(m.value),
    }))
    .filter((m) => Boolean(m.value))
  return {
    ...rest,
    badge: safeBadge,
    title: safeTitle,
    ...(safeAuthor ? { author: safeAuthor } : {}),
    ...(safeCategory ? { category: safeCategory } : {}),
    metrics: safeMetrics,
  }
}

export function buildLinkCardMessage(params: {
  id: string
  data: ParsedLinkData
  config: Config
  llmAvailable: boolean
}): RenderedCard {
  const { id, data, config, llmAvailable } = params
  const showAiButton = config.ai_summary_enabled && llmAvailable

  const safeData = sanitizeCardData(data)
  const spec = getSiteParser(data.site).formatCard(safeData, CARD_FORMAT_HELPERS)
  const safeSubtitle = sanitizeForQQText(spec.subtitle) || data.siteLabel

  const sanitizedAbstract = data.abstract ? sanitizeForQQText(data.abstract) : ''
  const excerpt = sanitizedAbstract ? clipText(sanitizedAbstract, config.abstract_max_chars) : ''

  const mdLines: string[] = [`### ${escapeMarkdown(safeData.title)}`, `*${escapeMarkdown(safeSubtitle)}*`]
  const plainLines: string[] = [safeData.title, safeSubtitle]

  const appendQuote = () => {
    if (!excerpt) return
    const quoted = excerpt
      .split('\n')
      .map((line) => `> ${escapeMarkdown(line)}`)
      .join('\n')
    mdLines.push('', quoted)
    plainLines.push('', excerpt)
  }
  const appendMeta = () => {
    if (spec.metaRows.length === 0) return
    mdLines.push('', ...spec.metaRows.map((row) => row.md))
    plainLines.push('', ...spec.metaRows.map((row) => row.plain))
  }

  if (spec.quoteFirst) {
    appendQuote()
    appendMeta()
  } else {
    appendMeta()
    appendQuote()
  }

  if (data.degraded) {
    mdLines.push('', '*注：上游受限，部分信息可能不完整*')
    plainLines.push('', '注：上游受限，部分信息可能不完整')
  }

  const markdown = mdLines.join('\n')
  const plain = plainLines.join('\n')
  const plainWithSumHint = showAiButton ? `${plain}\n\n发送 /link sum ${id} 生成 AI 总结` : plain

  const message: OutgoingMessage = showAiButton
    ? {
        markdown: { content: markdown },
        text: plainWithSumHint,
        keyboard: keyboard([
          [
            button.callback('AI 总结', id, {
              id: SUMMARY_BUTTON_ID,
              style: 1,
              visitedLabel: '已总结',
            }),
          ],
        ]),
      }
    : {
        markdown: { content: markdown },
        text: plain,
      }

  return { markdown, plain, plainWithSumHint, message, hasAiButton: showAiButton }
}

export function buildSummaryMessage(params: {
  data: ParsedLinkData
  summary: string
  meta: SummaryMeta | null
}): OutgoingMessage {
  const { data, meta } = params
  const safeData = sanitizeCardData(data)
  const spec = getSiteParser(data.site).formatCard(safeData, CARD_FORMAT_HELPERS)
  const subtitle = sanitizeForQQText(spec.summarySubtitle) || data.siteLabel
  const cleanSummary = sanitizeSummaryForQQ(params.summary)
  const modelLabel = meta?.alias || meta?.model || 'LLM'

  const md = [
    `### AI 总结 · ${escapeMarkdown(safeData.title)}`,
    `*${escapeMarkdown(subtitle)}*`,
    '',
    cleanSummary,
    '',
    '---',
    `*模型：${escapeMarkdown(modelLabel)}*`,
  ].join('\n')

  const plain = [
    `AI 总结 · ${safeData.title}`,
    subtitle,
    '',
    cleanSummary,
    '',
    `模型：${modelLabel}`,
  ].join('\n')

  return {
    markdown: { content: md },
    text: plain,
  }
}

export function buildHelpMessage(config: Config, llmAvailable: boolean): OutgoingMessage {
  const siteLabels = config.enabled_sites.map((s) => getSiteDisplayName(s))
  const sitesMd = siteLabels.length > 0 ? siteLabels.map(formatCodePill).join(' ') : '*未启用*'
  const sitesPlain = siteLabels.length > 0 ? siteLabels.join('、') : '未启用'
  const autoText = config.auto_parse_enabled ? '开启' : '关闭'
  const aiText = !config.ai_summary_enabled
    ? '已关闭'
    : llmAvailable
      ? config.llm_model
        ? `已启用 · ${config.llm_model}`
        : '已启用'
      : '未配置 LLM'

  const md = [
    '### 链接卡片',
    '*自动解析常见平台链接并生成精炼卡片*',
    '',
    `- **支持站点**：${sitesMd}`,
    '- **手动解析**：`/link <链接>` 或引用消息后发送 `/link`',
    '- **直接总结**：`/link sum <链接或短ID>`',
    '',
    '---',
    `*自动监听：${autoText} ｜ AI 总结：${escapeMarkdown(aiText)}*`,
  ].join('\n')

  const plain = [
    '链接卡片',
    `支持站点：${sitesPlain}`,
    '/link <链接> — 解析链接，支持引用消息',
    '/link sum <链接或短ID> — 解析并生成 AI 总结',
    `自动监听：${autoText} | AI 总结：${aiText}`,
  ].join('\n')

  return {
    markdown: { content: md },
    text: plain,
    keyboard: keyboard([
      [
        button.command('解析链接', '/link ', { style: 1 }),
        button.command('直接总结', '/link sum ', { style: 0 }),
      ],
    ]),
  }
}

function resolveCoverUrl(id: string, data: ParsedLinkData, publicUrl: string | undefined): string | undefined {
  if (!data.coverUrl) return undefined
  if (data.coverNeedsProxy) {
    // 需经 Worker 代理的海外图床封面（X / YouTube / Wikipedia / Bluesky / Bangumi / Spotify）在缺少公开域名时不直接裸发，避免必然拉图失败浪费回复额度
    if (!publicUrl) return undefined
    return `${publicUrl.replace(/\/+$/, '')}/p/link-card/img/${encodeURIComponent(id)}`
  }
  return data.coverUrl
}

async function trackedReply(session: Session, budget: ReplyBudget, msg: OutgoingMessage): Promise<SendResult> {
  if (budget.remaining <= 0) {
    return { ok: false, status: 0, error: '被动回复预算已用完', raw: null }
  }
  budget.remaining -= 1
  return session.reply(msg)
}

/**
 * 统一卡片投递器（内置被动回复 5 条预算守卫）：
 * 1. 频道场景可将封面图与纯文本合并为单条消息；
 * 2. 群/单聊 `image_and_card` 模式下仅当剩余预算充足时才先发封面图，杜绝“发了孤儿封面却丢了文字卡”；
 * 3. 若 Markdown / 键盘被平台明确拒收（如 50056 无原生 Markdown 权限），自动降级纯文本并记住本次事件的降级状态。
 */
export async function deliverCard(params: {
  session: Session
  ctx: Pick<PluginContext<Config>, 'publicUrl' | 'logger'>
  id: string
  data: ParsedLinkData
  config: Config
  llmAvailable: boolean
  budget?: ReplyBudget
}): Promise<boolean> {
  const { session, ctx, id, data, config, llmAvailable } = params
  const budget = params.budget ?? createReplyBudget()
  if (budget.remaining <= 0) return false

  const rendered = buildLinkCardMessage({ id, data, config, llmAvailable })
  const isGuild = session.scene === 'guild' || session.scene === 'guild_dm'
  const wantCover = config.card_layout === 'image_and_card'
  const coverUrl = wantCover ? resolveCoverUrl(id, data, ctx.publicUrl) : undefined

  if (isGuild) {
    const guildMsg: OutgoingMessage = coverUrl
      ? { text: rendered.plainWithSumHint, image: { url: coverUrl } }
      : rendered.plainWithSumHint
    let res = await trackedReply(session, budget, guildMsg)
    if (!res.ok && coverUrl && budget.remaining > 0) {
      ctx.logger.warn('频道图文消息发送失败，自动回退纯文本', {
        site: data.site,
        id,
        status: res.status,
        code: res.code,
        error: res.error,
      })
      res = await trackedReply(session, budget, rendered.plainWithSumHint)
    }
    return res.ok
  }

  // 未确认 Markdown / 按钮权限时需预留 3 条（1 封面 + 1 卡片尝试 + 1 降级纯文本），确认或已降级后仅需预留 2 条
  const coverRequiredBudget = !budget.markdownButtonsDenied && !budget.markdownButtonsConfirmed ? 3 : 2
  if (coverUrl && budget.remaining >= coverRequiredBudget) {
    const imgRes = await trackedReply(session, budget, { image: { url: coverUrl } })
    if (!imgRes.ok) {
      ctx.logger.warn('链接卡片封面发送失败，继续发送文字卡片', {
        site: data.site,
        id,
        status: imgRes.status,
        code: imgRes.code,
        error: imgRes.error,
      })
    }
  }

  if (budget.remaining <= 0) return false

  if (budget.markdownButtonsDenied) {
    const res = await trackedReply(session, budget, rendered.plainWithSumHint)
    return res.ok
  }

  let res = await trackedReply(session, budget, rendered.message)
  if (res.ok) {
    budget.markdownButtonsConfirmed = true
  } else if (isMarkdownOrKeyboardRejected(res)) {
    budget.markdownButtonsDenied = true
    ctx.logger.warn('链接卡片 Markdown 发送失败，自动回退纯文本', {
      site: data.site,
      id,
      status: res.status,
      code: res.code,
      error: res.error,
    })
    if (budget.remaining > 0) {
      res = await trackedReply(session, budget, rendered.plainWithSumHint)
    }
  }
  return res.ok
}

/** 发送普通 Markdown / 按钮消息并在频道场景、已降级状态或明确权限拒收时自动回退纯文本。 */
export async function replySmart(
  session: Session,
  ctx: Pick<PluginContext<Config>, 'logger'>,
  msg: OutgoingMessage,
  budget: ReplyBudget = createReplyBudget(),
): Promise<boolean> {
  if (budget.remaining <= 0) return false
  if (typeof msg === 'string') {
    const res = await trackedReply(session, budget, msg)
    return res.ok
  }
  const isGuild = session.scene === 'guild' || session.scene === 'guild_dm'
  const usesRichMarkdown = Boolean(msg.markdown || msg.keyboard)
  const plainFallback = msg.text ?? msg.markdown?.content ?? ''
  if (isGuild || (usesRichMarkdown && budget.markdownButtonsDenied)) {
    const res = await trackedReply(session, budget, plainFallback)
    return res.ok
  }
  let res = await trackedReply(session, budget, msg)
  if (res.ok && usesRichMarkdown) {
    budget.markdownButtonsConfirmed = true
  } else if (!res.ok && usesRichMarkdown && msg.text && isMarkdownOrKeyboardRejected(res)) {
    budget.markdownButtonsDenied = true
    ctx.logger.warn('Markdown 消息发送失败，自动回退纯文本', {
      status: res.status,
      code: res.code,
      error: res.error,
    })
    if (budget.remaining > 0) {
      res = await trackedReply(session, budget, msg.text)
    }
  }
  return res.ok
}
