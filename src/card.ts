import { button, keyboard } from '@qqbot/sdk'
import type { OutgoingMessage, PluginContext, SendResult, Session } from '@qqbot/sdk'
import type { Config } from './config.js'
import { clipText, escapeMarkdown, sanitizeForQQText, sanitizeSummaryForQQ } from './html.js'
import { getSiteDisplayName, type ParsedLinkData } from './parsers/index.js'
import type { SummaryMeta } from './store.js'

export const SUMMARY_BUTTON_ID = 'lc_sum'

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

const PILL_METRIC_LABELS = new Set(['协议', '语言', '状态', '版本', '领域', '类型', '任务', '框架'])

function formatMetricMd(m: { label: string; value: string }): string {
  if (PILL_METRIC_LABELS.has(m.label)) {
    return `**${escapeMarkdown(m.label)}** ${formatCodePill(m.value)}`
  }
  return `**${escapeMarkdown(m.label)}** ${escapeMarkdown(m.value)}`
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
  const sanitizedAbstract = data.abstract ? sanitizeForQQText(data.abstract) : ''
  const excerpt = sanitizedAbstract ? clipText(sanitizedAbstract, config.abstract_max_chars) : ''

  const mdLines: string[] = [`### ${escapeMarkdown(safeTitle)}`]
  const plainLines: string[] = [safeTitle]

  let subtitle = `${data.siteLabel} · ${data.badge}`
  const mdMetaRows: string[] = []
  const plainMetaRows: string[] = []

  if (data.site === 'github') {
    const ghKind = data.githubMeta?.kind ?? 'repo'
    if (ghKind === 'repo') {
      subtitle = data.publishedAt ? `GitHub 仓库 · 更新 ${data.publishedAt}` : 'GitHub 仓库'
      if (data.metrics.length > 0) {
        mdMetaRows.push(`- **数据**：${data.metrics.map(formatMetricMd).join(' ｜ ')}`)
        plainMetaRows.push(`数据：${data.metrics.map((m) => `${m.label} ${m.value}`).join(' | ')}`)
      }
      if (safeCategory) {
        const pills = formatTagPills(safeCategory)
        if (pills.md) {
          mdMetaRows.push(`- **标签**：${pills.md}`)
          plainMetaRows.push(`标签：${pills.plain}`)
        }
      }
    } else if (ghKind === 'pull' || ghKind === 'issue') {
      subtitle = `GitHub ${ghKind === 'pull' ? 'PR' : 'Issue'} · ${data.badge}`
      const detailMetrics = data.metrics.filter((m) => m.label !== '类型')
      if (detailMetrics.length > 0) {
        mdMetaRows.push(`- ${detailMetrics.map(formatMetricMd).join(' ｜ ')}`)
        plainMetaRows.push(detailMetrics.map((m) => `${m.label}：${m.value}`).join(' | '))
      }
      const authorDateMd: string[] = []
      const authorDatePlain: string[] = []
      if (safeAuthor) {
        authorDateMd.push(`**作者**：${escapeMarkdown(safeAuthor)}`)
        authorDatePlain.push(`作者：${safeAuthor}`)
      }
      if (data.publishedAt) {
        authorDateMd.push(`**时间**：${escapeMarkdown(data.publishedAt)}`)
        authorDatePlain.push(`时间：${data.publishedAt}`)
      }
      if (authorDateMd.length > 0) {
        mdMetaRows.push(`- ${authorDateMd.join(' ｜ ')}`)
        plainMetaRows.push(authorDatePlain.join(' | '))
      }
      if (safeCategory) {
        const pills = formatTagPills(safeCategory)
        if (pills.md) {
          mdMetaRows.push(`- **标签**：${pills.md}`)
          plainMetaRows.push(`标签：${pills.plain}`)
        }
      }
    } else {
      const repoLabel = data.githubMeta ? `${data.githubMeta.owner}/${data.githubMeta.repo}` : data.badge
      subtitle = `GitHub Release · ${repoLabel}`
      const relMd: string[] = []
      const relPlain: string[] = []
      for (const m of data.metrics) {
        relMd.push(formatMetricMd(m))
        relPlain.push(`${m.label}：${m.value}`)
      }
      if (data.publishedAt) {
        relMd.push(`**发布**：${escapeMarkdown(data.publishedAt)}`)
        relPlain.push(`发布：${data.publishedAt}`)
      }
      if (safeAuthor) {
        relMd.push(`**发布者**：${escapeMarkdown(safeAuthor)}`)
        relPlain.push(`发布者：${safeAuthor}`)
      }
      if (relMd.length > 0) {
        mdMetaRows.push(`- ${relMd.join(' ｜ ')}`)
        plainMetaRows.push(relPlain.join(' | '))
      }
    }
  } else if (data.site === 'arxiv') {
    const cleanId = data.badge.replace(/^arXiv:/i, '')
    subtitle = `arXiv · ${cleanId}`
    if (safeAuthor) {
      mdMetaRows.push(`- **作者**：${escapeMarkdown(safeAuthor)}`)
      plainMetaRows.push(`作者：${safeAuthor}`)
    }
    const nonDupMetrics = data.metrics.filter((m) => !(m.label === '作者' && safeAuthor))
    if (nonDupMetrics.length > 0) {
      mdMetaRows.push(`- ${nonDupMetrics.map(formatMetricMd).join(' ｜ ')}`)
      plainMetaRows.push(nonDupMetrics.map((m) => `${m.label}：${m.value}`).join(' | '))
    }
    if (safeCategory) {
      mdMetaRows.push(`- **备注**：${escapeMarkdown(safeCategory)}`)
      plainMetaRows.push(`备注：${safeCategory}`)
    }
  } else if (data.site === 'twitter' || data.site === 'bluesky') {
    const platformName = data.site === 'twitter' ? 'X' : 'Bluesky'
    const subParts: string[] = [data.badge.startsWith('X 长文') ? data.badge : platformName]
    if (data.publishedAt) subParts.push(data.publishedAt)
    subtitle = subParts.join(' · ')
    if (data.metrics.length > 0) {
      mdMetaRows.push(`- **数据**：${data.metrics.map(formatMetricMd).join(' ｜ ')}`)
      plainMetaRows.push(`数据：${data.metrics.map((m) => `${m.label} ${m.value}`).join(' | ')}`)
    }
  } else if (data.site === 'youtube') {
    const typeMetric = data.metrics.find((m) => m.label === '类型')
    subtitle = typeMetric ? `YouTube ${typeMetric.value}` : 'YouTube'
    if (safeAuthor) {
      mdMetaRows.push(`- **频道**：${escapeMarkdown(safeAuthor)}`)
      plainMetaRows.push(`频道：${safeAuthor}`)
    }
    const otherMetrics = data.metrics.filter((m) => m.label !== '类型')
    if (otherMetrics.length > 0) {
      mdMetaRows.push(`- **数据**：${otherMetrics.map(formatMetricMd).join(' ｜ ')}`)
      plainMetaRows.push(`数据：${otherMetrics.map((m) => `${m.label} ${m.value}`).join(' | ')}`)
    }
  } else if (data.site === 'huggingface') {
    const hfKind = data.hfMeta?.kind ?? 'model'
    const kindLabel =
      hfKind === 'dataset' ? '数据集' : hfKind === 'space' ? 'Space' : hfKind === 'paper' ? '论文' : '模型'
    subtitle =
      hfKind === 'paper'
        ? `Hugging Face 论文 · ${data.badge}`
        : data.publishedAt
          ? `Hugging Face ${kindLabel} · 更新 ${data.publishedAt}`
          : `Hugging Face ${kindLabel}`
    if (hfKind === 'paper' && safeAuthor) {
      mdMetaRows.push(`- **作者**：${escapeMarkdown(safeAuthor)}`)
      plainMetaRows.push(`作者：${safeAuthor}`)
    }
    if (data.metrics.length > 0) {
      mdMetaRows.push(`- **数据**：${data.metrics.map(formatMetricMd).join(' ｜ ')}`)
      plainMetaRows.push(`数据：${data.metrics.map((m) => `${m.label} ${m.value}`).join(' | ')}`)
    }
    if (safeCategory) {
      const pills = formatTagPills(safeCategory)
      if (pills.md) {
        mdMetaRows.push(`- **标签**：${pills.md}`)
        plainMetaRows.push(`标签：${pills.plain}`)
      }
    }
  } else if (data.site === 'hackernews') {
    subtitle = `Hacker News · ${data.badge}`
    const authorDateMd: string[] = []
    const authorDatePlain: string[] = []
    if (safeAuthor) {
      authorDateMd.push(`**作者**：${escapeMarkdown(safeAuthor)}`)
      authorDatePlain.push(`作者：${safeAuthor}`)
    }
    if (data.publishedAt) {
      authorDateMd.push(`**时间**：${escapeMarkdown(data.publishedAt)}`)
      authorDatePlain.push(`时间：${data.publishedAt}`)
    }
    if (authorDateMd.length > 0) {
      mdMetaRows.push(`- ${authorDateMd.join(' ｜ ')}`)
      plainMetaRows.push(authorDatePlain.join(' | '))
    }
    if (data.metrics.length > 0) {
      mdMetaRows.push(`- **数据**：${data.metrics.map(formatMetricMd).join(' ｜ ')}`)
      plainMetaRows.push(`数据：${data.metrics.map((m) => `${m.label} ${m.value}`).join(' | ')}`)
    }
  } else {
    // Wikipedia 及其他扩展站点通用布局
    subtitle = data.badge ? `${data.siteLabel} · ${data.badge}` : data.siteLabel
    if (safeCategory) {
      mdMetaRows.push(`- **简述**：${escapeMarkdown(safeCategory)}`)
      plainMetaRows.push(`简述：${safeCategory}`)
    }
    if (safeAuthor) {
      mdMetaRows.push(`- **作者**：${escapeMarkdown(safeAuthor)}`)
      plainMetaRows.push(`作者：${safeAuthor}`)
    }
    const nonLangMetrics = data.site === 'wikipedia' ? data.metrics.filter((m) => m.label !== '语言') : data.metrics
    if (nonLangMetrics.length > 0) {
      mdMetaRows.push(`- ${nonLangMetrics.map(formatMetricMd).join(' ｜ ')}`)
      plainMetaRows.push(nonLangMetrics.map((m) => `${m.label}：${m.value}`).join(' | '))
    }
  }

  mdLines.push(`*${escapeMarkdown(subtitle)}*`)
  plainLines.push(subtitle)

  // GitHub 仓库、Hugging Face 资源与推文/帖文把正文放在最前面，紧接指标与标签；论文/讨论/百科先给元信息再给摘录
  const quoteFirst =
    (data.site === 'github' && (data.githubMeta?.kind ?? 'repo') === 'repo') ||
    (data.site === 'huggingface' && data.hfMeta?.kind !== 'paper') ||
    data.site === 'twitter' ||
    data.site === 'bluesky'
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
    if (mdMetaRows.length === 0) return
    mdLines.push('', ...mdMetaRows)
    plainLines.push('', ...plainMetaRows)
  }

  if (quoteFirst) {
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
  cached: boolean
}): OutgoingMessage {
  const { data, meta } = params
  const safeTitle = sanitizeForQQText(data.title) || data.badge
  const cleanSummary = sanitizeSummaryForQQ(params.summary)
  const modelLabel = meta?.alias || meta?.model || 'LLM'
  const subtitle = `${data.siteLabel} · ${data.badge}`

  const md = [
    `### AI 总结 · ${escapeMarkdown(safeTitle)}`,
    `*${escapeMarkdown(subtitle)}*`,
    '',
    cleanSummary,
    '',
    '---',
    `*模型：${escapeMarkdown(modelLabel)}*`,
  ].join('\n')

  const plain = [
    `AI 总结 · ${safeTitle}`,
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
  const sitesPlain = siteLabels.length > 0 ? siteLabels.join(' / ') : '未启用'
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
