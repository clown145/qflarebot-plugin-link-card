import { button, keyboard } from '@qqbot/sdk'
import type { OutgoingMessage, PluginContext, SendResult, Session } from '@qqbot/sdk'
import type { Config } from './config.js'
import { clipText, escapeMarkdown, sanitizeForQQText, sanitizeSummaryForQQ } from './html.js'
import type { ParsedLinkData } from './parsers/types.js'
import type { SummaryMeta } from './store.js'

export const SUMMARY_BUTTON_ID = 'lc_sum'

const SITE_DISPLAY_NAMES: Record<string, string> = {
  bilibili: 'B 站',
  github: 'GitHub',
  arxiv: 'arXiv',
  zhihu: '知乎',
}

export interface ReplyBudget {
  /** 本次事件剩余的被动回复条数（QQ 默认上限 5） */
  remaining: number
  /** 当前事件中是否已观察到带键盘 Markdown 被平台拒收，后续链接直接降级避免重复扣额度 */
  markdownButtonsDenied: boolean
  /** 当前事件中是否已确认平台接受带键盘 Markdown；未确认前发独立封面需多预留 1 条回退额度 */
  markdownButtonsConfirmed: boolean
}

export function createReplyBudget(max = 5): ReplyBudget {
  return { remaining: Math.max(0, max), markdownButtonsDenied: false, markdownButtonsConfirmed: false }
}

/** 仅当平台因 Markdown / 键盘权限或消息格式拒收（50056 / 400 / 403）时触发纯文本降级，避免对 401/404/429/5xx 盲目重试 */
export function isMarkdownOrKeyboardRejected(res: SendResult): boolean {
  if (res.ok) return false
  return res.code === 50056 || res.status === 400 || res.status === 403
}

export interface RenderedCard {
  markdown: string
  plain: string
  plainWithSumHint: string
  message: OutgoingMessage
  hasAiButton: boolean
}

export function buildLinkCardMessage(params: {
  id: string
  data: ParsedLinkData
  config: Config
  llmAvailable: boolean
}): RenderedCard {
  const { id, data, config, llmAvailable } = params
  const showAiButton = config.ai_summary_enabled && llmAvailable

  // 对所有来自上游站点的自由文本执行 QQ 外链与标签消毒，避免简介/Changelog/摘要中的 URL 导致整卡被平台拒收
  const safeTitle = sanitizeForQQText(data.title) || data.badge
  const safeAuthor = data.author ? sanitizeForQQText(data.author) : undefined
  const safeCategory = data.category ? sanitizeForQQText(data.category) : undefined

  const metaParts: string[] = [data.badge]
  if (safeAuthor) metaParts.push(safeAuthor)
  if (safeCategory) metaParts.push(safeCategory)
  if (data.publishedAt) metaParts.push(data.publishedAt)

  const mdLines: string[] = [
    `### 【${escapeMarkdown(data.siteLabel)}】${escapeMarkdown(safeTitle)}`,
    escapeMarkdown(metaParts.join(' · ')),
  ]
  const plainLines: string[] = [`【${data.siteLabel}】${safeTitle}`, metaParts.join(' · ')]

  if (data.metrics.length > 0) {
    const mdMetricStr = data.metrics
      .map((m) => `**${escapeMarkdown(m.label)}** ${escapeMarkdown(m.value)}`)
      .join(' ｜ ')
    const plainMetricStr = data.metrics.map((m) => `${m.label} ${m.value}`).join(' | ')
    mdLines.push('', mdMetricStr)
    plainLines.push(plainMetricStr)
  }

  if (data.abstract) {
    const sanitizedAbstract = sanitizeForQQText(data.abstract)
    const excerpt = clipText(sanitizedAbstract, config.abstract_max_chars)
    if (excerpt) {
      const quoted = excerpt
        .split('\n')
        .map((line) => `> ${escapeMarkdown(line)}`)
        .join('\n')
      mdLines.push('', quoted)
      plainLines.push('', excerpt)
    }
  }

  if (data.degraded) {
    mdLines.push('', '注：上游触发限流或风控，已降级展示基础信息')
    plainLines.push('注：上游触发限流或风控，已降级展示基础信息')
  }

  if (showAiButton) {
    mdLines.push('', '---', '点击下方按钮按需生成 AI 总结（未点击不消耗模型额度）')
  }

  const markdown = mdLines.join('\n')
  const plain = plainLines.join('\n')
  const plainWithSumHint = showAiButton ? `${plain}\n---\n发送 /link sum ${id} 可生成 AI 总结` : plain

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
  cached: boolean
}): OutgoingMessage {
  const { data, meta, cached } = params
  const safeTitle = sanitizeForQQText(data.title) || data.badge
  const cleanSummary = sanitizeSummaryForQQ(params.summary)
  const modelLabel = meta?.alias || meta?.model || 'LLM'
  const footer = cached ? `命中缓存 · 由 ${modelLabel} 总结` : `由 ${modelLabel} 按需生成`

  const md = [
    `### AI 总结 · ${escapeMarkdown(safeTitle)}`,
    `${escapeMarkdown(data.siteLabel)} · ${escapeMarkdown(data.badge)}`,
    '',
    cleanSummary,
    '',
    '---',
    escapeMarkdown(footer),
  ].join('\n')

  const plain = [
    `【AI 总结】${safeTitle}`,
    `${data.siteLabel} · ${data.badge}`,
    '',
    cleanSummary,
    '',
    footer,
  ].join('\n')

  return {
    markdown: { content: md },
    text: plain,
  }
}

export function buildHelpMessage(config: Config, llmAvailable: boolean): OutgoingMessage {
  const sitesText =
    config.enabled_sites.length > 0
      ? config.enabled_sites.map((s) => SITE_DISPLAY_NAMES[s] ?? s).join(' / ')
      : '（未启用任何站点）'
  const autoText = config.auto_parse_enabled ? '开启' : '关闭'
  const aiText = !config.ai_summary_enabled
    ? '已关闭'
    : llmAvailable
      ? `可用（按需点击，零预消费${config.llm_model ? `，模型 ${config.llm_model}` : ''}）`
      : '未检测到 llm 插件（仅展示卡片）'

  const md = [
    '### Link Card 智能链接卡片',
    '',
    '自动识别群聊与单聊中的常见平台链接，发送精炼信息卡片；底部可选挂「AI 总结」回调按钮，点击后才按需调用大模型。',
    '',
    '**支持站点**',
    `- ${escapeMarkdown(sitesText)}`,
    '',
    '**常用指令**',
    '- `/link <链接>` — 手动解析链接卡片（也支持引用含链接的消息后直接发送 `/link`）',
    '- `/link sum <链接或短ID>` — 解析并直接生成 AI 总结',
    '- `/link help` — 查看当前帮助与运行状态',
    '',
    '---',
    `自动监听：${autoText} ｜ AI 总结：${escapeMarkdown(aiText)}`,
  ].join('\n')

  const plain = [
    'Link Card 智能链接卡片',
    `支持站点：${sitesText}`,
    '/link <链接> — 解析链接（可引用消息）',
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
    // 需防盗链代理的封面（如知乎 zhimg.com）在缺少公开域名时不直接裸发，避免必然 403 浪费回复额度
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
 * 2. 群/单聊 `image_and_card` 模式下仅当剩余预算 ≥ 2 时才先发封面图，杜绝“发了孤儿封面却丢了文字卡”；
 * 3. 若带键盘的 Markdown 被平台明确拒收（如 50056 无原生 Markdown 权限），自动降级纯文本并记住本次事件的降级状态。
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

  // 未确认带按钮 Markdown 权限时需预留 3 条（1 封面 + 1 按钮卡尝试 + 1 降级纯文本），确认或已降级后仅需预留 2 条
  const coverRequiredBudget =
    rendered.hasAiButton && !budget.markdownButtonsDenied && !budget.markdownButtonsConfirmed ? 3 : 2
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

  if (rendered.hasAiButton && budget.markdownButtonsDenied) {
    const res = await trackedReply(session, budget, rendered.plainWithSumHint)
    return res.ok
  }

  let res = await trackedReply(session, budget, rendered.message)
  if (res.ok && rendered.hasAiButton) {
    budget.markdownButtonsConfirmed = true
  } else if (!res.ok && rendered.hasAiButton && isMarkdownOrKeyboardRejected(res)) {
    budget.markdownButtonsDenied = true
    ctx.logger.warn('带按钮链接卡片发送失败，自动回退纯文本', {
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

/** 发送普通 Markdown / 按钮消息并在频道场景或明确权限拒收时自动回退纯文本。 */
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
  if (isGuild) {
    const res = await trackedReply(session, budget, msg.text ?? msg.markdown?.content ?? '')
    return res.ok
  }
  let res = await trackedReply(session, budget, msg)
  if (!res.ok && msg.keyboard && msg.text && isMarkdownOrKeyboardRejected(res)) {
    budget.markdownButtonsDenied = true
    ctx.logger.warn('带按钮消息发送失败，自动回退纯文本', {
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
