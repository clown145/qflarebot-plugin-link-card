import { definePlugin } from '@qqbot/sdk'
import type { PluginContext, Session } from '@qqbot/sdk'
import { buildHelpMessage, createReplyBudget, deliverCard, replySmart, SUMMARY_BUTTON_ID } from './card.js'
import { CONFIG_SCHEMA, DEFAULT_CONFIG, resolveConfig, type Config } from './config.js'
import { getOptionalLLM } from './llm-contract.js'
import { extractTargets, ParseError, URL_TRIGGER_REGEX_PATTERN } from './parsers/index.js'
import { createRoutes } from './routes.js'
import { createLinkCardService, type LinkCardService, type ToolParseOutput } from './service.js'
import { initStore, isCooldownActive, purgeExpiredRecords, setCooldown } from './store.js'
import { runSummaryFlow } from './summarize.js'
import { cardIdFromKey, isValidCardId, UnsafeUrlError } from './url-safety.js'

export type { Config, CardLayout, SiteKind } from './config.js'
export type { LinkCardService, ToolParseOutput } from './service.js'
export type { ExtractedTarget, MetricItem, ParsedLinkData } from './parsers/index.js'
export { SUMMARY_BUTTON_ID } from './card.js'

/** 单次后台事件统一时间预算（Cloudflare 后台 30 秒，留 6 秒给回复与清理） */
const EVENT_BUDGET_MS = 24_000

const UNSUPPORTED_HINT =
  '未识别到受支持的链接。当前支持 GitHub、GitLab、arXiv、X / Twitter、YouTube、Hugging Face、Hacker News、Wikipedia、Bluesky、Bangumi、Spotify、npm、PyPI 与 crates.io。'

async function handleAutoDetect(session: Session, ctx: PluginContext<Config>): Promise<void> {
  const config = resolveConfig(ctx.config)
  if (!config.auto_parse_enabled) return
  if (session.addressedToOthers) return
  // 避让显式斜杠指令（含斜杠后带空格以及因权限被拒的命令），避免与 /agent、/link 等产生重复发卡
  if (/^\/\s*\S/.test(session.content.trim())) return

  const targets = extractTargets(session.content, config)
  if (targets.length === 0) return

  const llmAvailable = getOptionalLLM(ctx) !== null
  const service = createLinkCardService(ctx)
  const dedupeMs = config.group_dedupe_seconds * 1000
  const now = Date.now()
  const deadline = now + EVENT_BUDGET_MS
  const budget = createReplyBudget(5)

  for (const target of targets) {
    if (budget.remaining <= 0 || deadline - Date.now() < 1500) break

    const prelimId = await cardIdFromKey(target.dedupeKey)
    const prelimDedupeKey = `card_sent:${session.scene}:${session.targetId}:${prelimId}`
    if (dedupeMs > 0 && (await isCooldownActive(ctx.db, prelimDedupeKey, now))) {
      continue
    }

    try {
      const { card } = await service.resolveTarget(target, { now, deadline })
      const canonicalDedupeKey = `card_sent:${session.scene}:${session.targetId}:${card.id}`
      if (dedupeMs > 0 && card.id !== prelimId && (await isCooldownActive(ctx.db, canonicalDedupeKey, now))) {
        continue
      }

      const delivered = await deliverCard({
        session,
        ctx,
        id: card.id,
        data: card.data,
        config,
        llmAvailable,
        budget,
      })

      if (delivered && dedupeMs > 0) {
        await setCooldown(ctx.db, canonicalDedupeKey, dedupeMs, now).catch(() => {})
        if (prelimId !== card.id) {
          await setCooldown(ctx.db, prelimDedupeKey, dedupeMs, now).catch(() => {})
        }
      }
    } catch (err) {
      // 自动监听阶段遇风控/404/超时保持静默，避免在群聊刷错误消息
      ctx.logger.warn('自动解析链接失败，已静默跳过', {
        site: target.site,
        key: target.dedupeKey,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

async function handleManualLink(session: Session, ctx: PluginContext<Config>, argText: string): Promise<void> {
  const config = resolveConfig(ctx.config)
  const llmAvailable = getOptionalLLM(ctx) !== null
  const sourceText = argText.trim() || session.quote?.content?.trim() || ''

  if (!sourceText) {
    await replySmart(session, ctx, buildHelpMessage(config, llmAvailable))
    return
  }

  const targets = extractTargets(sourceText, config)
  if (targets.length === 0) {
    await replySmart(session, ctx, UNSUPPORTED_HINT)
    return
  }

  const service = createLinkCardService(ctx)
  const deadline = Date.now() + EVENT_BUDGET_MS
  const budget = createReplyBudget(5)

  for (const target of targets) {
    if (budget.remaining <= 0 || deadline - Date.now() < 1500) break
    try {
      const { card } = await service.resolveTarget(target, { deadline })
      await deliverCard({
        session,
        ctx,
        id: card.id,
        data: card.data,
        config,
        llmAvailable,
        budget,
      })
    } catch (err) {
      const msg =
        err instanceof ParseError || err instanceof UnsafeUrlError
          ? err.message
          : `链接解析失败：${err instanceof Error ? err.message.slice(0, 100) : '上游异常'}`
      await replySmart(session, ctx, msg, budget)
    }
  }
}

async function handleManualSum(session: Session, ctx: PluginContext<Config>, argText: string): Promise<void> {
  const config = resolveConfig(ctx.config)
  const rawInput = argText.trim() || session.quote?.content?.trim() || ''
  if (!rawInput) {
    await replySmart(session, ctx, '用法：/link sum <链接或卡片短ID>（也可引用包含链接的消息发送 /link sum）')
    return
  }
  if (!config.ai_summary_enabled) {
    await replySmart(session, ctx, '当前未开启 AI 总结功能，可在插件配置中启用。')
    return
  }
  if (!getOptionalLLM(ctx)) {
    await replySmart(session, ctx, '未检测到可用的 llm 插件，无法生成 AI 总结。请先安装并启用 LLM 接口插件。')
    return
  }

  const now = Date.now()
  const deadline = now + EVENT_BUDGET_MS
  const token = rawInput.split(/\s+/)[0] ?? ''
  if (isValidCardId(token)) {
    await runSummaryFlow({ session, ctx, config, cardId: token, fromButton: false, deadline, now })
    return
  }

  const targets = extractTargets(rawInput, config, { limit: 1 })
  const target = targets[0]
  if (!target) {
    await replySmart(session, ctx, UNSUPPORTED_HINT)
    return
  }

  const service = createLinkCardService(ctx)
  try {
    // 为后续 LLM 总结预留时间：解析阶段最多占用一半预算
    const parseDeadline = Math.min(deadline - 8_000, now + 10_000)
    const { card } = await service.resolveTarget(target, { now, deadline: parseDeadline })
    await runSummaryFlow({ session, ctx, config, cardId: card.id, fromButton: false, deadline, now: Date.now() })
  } catch (err) {
    const msg =
      err instanceof ParseError || err instanceof UnsafeUrlError
        ? err.message
        : `链接解析失败：${err instanceof Error ? err.message.slice(0, 100) : '上游异常'}`
    await replySmart(session, ctx, msg)
  }
}

export default definePlugin<Config>({
  name: 'link-card',
  apiVersion: 5,
  displayName: '智能链接卡片',
  description: '自动解析 GitHub、GitLab、arXiv、X/Twitter、YouTube、Hugging Face、Hacker News、Wikipedia、Bluesky、Bangumi、Spotify、npm、PyPI、crates.io 链接并发送精炼卡片，内嵌按需「AI 总结」按钮与海外图床代理',
  permissions: ['net', 'db'],
  depends: { llm: 'optional' },
  configSchema: CONFIG_SCHEMA,
  defaultConfig: DEFAULT_CONFIG,

  hooks: {
    async onInstall(ctx) {
      await initStore(ctx.db)
    },
  },

  services: {
    'link-card': (ctx) => createLinkCardService(ctx),
  },

  tools: {
    parse: {
      service: 'link-card',
      method: 'parseForTool',
      description:
        '解析 GitHub、GitLab、arXiv、X/Twitter、YouTube、Hugging Face、Hacker News、Wikipedia、Bluesky、Bangumi、Spotify、npm、PyPI 或 crates.io 链接，返回标题、作者、关键指标与摘要正文。仅执行只读外部查询，不会向会话发送消息。',
      permission: 'member',
      sideEffect: 'none',
      version: 1,
      timeoutMs: 12_000,
      inputSchema: {
        type: 'object',
        required: ['url'],
        additionalProperties: false,
        properties: {
          url: {
            type: 'string',
            description: '要解析的受支持链接或 arXiv 编号。',
            minLength: 3,
            maxLength: 1024,
          },
        },
      },
      mapInput: ({ input, signal }) => [(input as { url: string }).url, signal],
      mapOutput(output) {
        const res = output as ToolParseOutput
        if (!res.ok) {
          return {
            status: 'failed',
            error: {
              code: res.errorCode ?? 'parse_failed',
              message: res.error ?? '链接解析失败',
              retryable: res.errorCode === 'upstream' || res.errorCode === 'rate_limit',
            },
          }
        }
        return { status: 'success', output: res }
      },
    },
  },

  commands: {
    link: {
      aliases: ['解析链接', 'card'],
      description: '解析链接卡片',
      usage: '/link <链接>（可引用消息）',
      async handler({ session, ctx, argText }) {
        await handleManualLink(session, ctx, argText)
      },
    },
    'link sum': {
      aliases: ['总结链接'],
      description: '解析并总结链接',
      usage: '/link sum <链接或短ID>',
      async handler({ session, ctx, argText }) {
        await handleManualSum(session, ctx, argText)
      },
    },
    'link help': {
      description: '查看链接卡片帮助',
      usage: '/link help',
      async handler({ session, ctx }) {
        const config = resolveConfig(ctx.config)
        await replySmart(session, ctx, buildHelpMessage(config, getOptionalLLM(ctx) !== null))
      },
    },
  },

  // 单条精准预筛正则；priority 0 确保早于聊天事件插件（tier=1），同时在 handler 内避让斜杠指令
  regex: [
    {
      pattern: URL_TRIGGER_REGEX_PATTERN,
      flags: 'i',
      priority: 0,
      block: false,
      async handler({ session, ctx }) {
        await handleAutoDetect(session, ctx)
      },
    },
  ],

  buttons: {
    [SUMMARY_BUTTON_ID]: {
      dataPattern: '^[0-9a-f]{12}$',
      async handler({ session, ctx, buttonData }) {
        const config = resolveConfig(ctx.config)
        return runSummaryFlow({ session, ctx, config, cardId: buttonData, fromButton: true })
      },
    },
  },

  cron: {
    cleanup: {
      cron: '0 4 * * *',
      async handler({ ctx, scheduledAt }) {
        const purged = await purgeExpiredRecords(ctx.db, scheduledAt)
        if (purged.cards > 0 || purged.cooldowns > 0) {
          ctx.logger.info('已清理过期链接卡片缓存', purged)
        }
      },
    },
  },

  routes: createRoutes(),
})
