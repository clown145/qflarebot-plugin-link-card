import { button, keyboard } from '@qqbot/sdk'
import type { OutgoingMessage, PluginContext, Session } from '@qqbot/sdk'
import type { Config } from './config.js'
import { clipText, escapeMarkdown, sanitizeSummaryForQQ } from './html.js'
import type { ParsedLinkData } from './parsers/types.js'
import type { SummaryMeta } from './store.js'

export const SUMMARY_BUTTON_ID = 'lc_sum'

const SITE_DISPLAY_NAMES: Record<string, string> = {
  bilibili: 'B 站',
  github: 'GitHub',
  arxiv: 'arXiv',
  zhihu: '知乎',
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

  const metaParts: string[] = [data.badge]
  if (data.author) metaParts.push(data.author)
  if (data.category) metaParts.push(data.category)
  if (data.publishedAt) metaParts.push(data.publishedAt)

  const mdLines: string[] = [
    `### 【${escapeMarkdown(data.siteLabel)}】${escapeMarkdown(data.title)}`,
    escapeMarkdown(metaParts.join(' · ')),
  ]
  const plainLines: string[] = [`【${data.siteLabel}】${data.title}`, metaParts.join(' · ')]

  if (data.metrics.length > 0) {
    const mdMetricStr = data.metrics
      .map((m) => `**${escapeMarkdown(m.label)}** ${escapeMarkdown(m.value)}`)
      .join(' ｜ ')
    const plainMetricStr = data.metrics.map((m) => `${m.label} ${m.value}`).join(' | ')
    mdLines.push('', mdMetricStr)
    plainLines.push(plainMetricStr)
  }

  if (data.abstract) {
    const excerpt = clipText(data.abstract, config.abstract_max_chars)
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
  const cleanSummary = sanitizeSummaryForQQ(params.summary)
  const modelLabel = meta?.alias || meta?.model || 'LLM'
  const footer = cached ? `命中缓存 · 由 ${modelLabel} 总结` : `由 ${modelLabel} 按需生成`

  const md = [
    `### AI 总结 · ${escapeMarkdown(data.title)}`,
    `${escapeMarkdown(data.siteLabel)} · ${escapeMarkdown(data.badge)}`,
    '',
    cleanSummary,
    '',
    '---',
    escapeMarkdown(footer),
  ].join('\n')

  const plain = [
    `【AI 总结】${data.title}`,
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
  if (data.coverNeedsProxy && publicUrl) {
    return `${publicUrl.replace(/\/+$/, '')}/p/link-card/img/${encodeURIComponent(id)}`
  }
  return data.coverUrl
}

/**
 * 统一卡片投递器：
 * 1. `image_and_card` 模式下先发封面图（失败不阻断正文卡片）；
 * 2. 频道场景直接发纯文本；群/单聊发原生 Markdown + 回调按钮；
 * 3. 若机器人无原生 Markdown / 按钮权限导致带键盘消息被拒，自动回落纯文本并保留 `/link sum <短ID>` 降级入口。
 */
export async function deliverCard(params: {
  session: Session
  ctx: Pick<PluginContext<Config>, 'publicUrl' | 'logger'>
  id: string
  data: ParsedLinkData
  config: Config
  llmAvailable: boolean
}): Promise<boolean> {
  const { session, ctx, id, data, config, llmAvailable } = params
  const rendered = buildLinkCardMessage({ id, data, config, llmAvailable })
  const isGuild = session.scene === 'guild' || session.scene === 'guild_dm'

  if (config.card_layout === 'image_and_card' && config.show_cover && data.coverUrl) {
    const coverUrl = resolveCoverUrl(id, data, ctx.publicUrl)
    if (coverUrl) {
      const imgRes = await session.reply({ image: { url: coverUrl } })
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
  }

  if (isGuild) {
    const res = await session.reply(rendered.plainWithSumHint)
    return res.ok
  }

  let res = await session.reply(rendered.message)
  if (!res.ok && rendered.hasAiButton) {
    ctx.logger.warn('带按钮链接卡片发送失败，自动回退纯文本', {
      site: data.site,
      id,
      status: res.status,
      code: res.code,
      error: res.error,
    })
    res = await session.reply(rendered.plainWithSumHint)
  }
  return res.ok
}

/** 发送普通 Markdown 消息并在频道场景或带按钮失败时自动回退纯文本。 */
export async function replySmart(session: Session, ctx: Pick<PluginContext<Config>, 'logger'>, msg: OutgoingMessage): Promise<boolean> {
  if (typeof msg === 'string') {
    const res = await session.reply(msg)
    return res.ok
  }
  const isGuild = session.scene === 'guild' || session.scene === 'guild_dm'
  if (isGuild) {
    const res = await session.reply(msg.text ?? msg.markdown?.content ?? '')
    return res.ok
  }
  let res = await session.reply(msg)
  if (!res.ok && msg.keyboard && msg.text) {
    ctx.logger.warn('带按钮消息发送失败，自动回退纯文本', {
      status: res.status,
      code: res.code,
      error: res.error,
    })
    res = await session.reply(msg.text)
  }
  return res.ok
}
