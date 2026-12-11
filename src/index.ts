import { definePlugin } from '@qqbot/sdk'
import type { PluginContext, Session } from '@qqbot/sdk'
import { buildHelpMessage, createReplyBudget, deliverCard, replySmart, SUMMARY_BUTTON_ID } from './card.js'
import { CONFIG_SCHEMA, DEFAULT_CONFIG, resolveConfig, type Config } from './config.js'
import { getOptionalLLM } from './llm-contract.js'
import { BARE_BV_REGEX_PATTERN, extractTargets, ParseError, URL_TRIGGER_REGEX_PATTERN } from './parsers/index.js'
import { createRoutes } from './routes.js'
import { createLinkCardService, type LinkCardService, type ToolParseOutput } from './service.js'
import { initStore, isCooldownActive, purgeExpiredRecords, setCooldown } from './store.js'
import { runSummaryFlow } from './summarize.js'
import { isValidCardId, UnsafeUrlError } from './url-safety.js'

export type { Config, CardLayout, SiteKind } from './config.js'
export type { LinkCardService, ToolParseOutput } from './service.js'
export type { ExtractedTarget, MetricItem, ParsedLinkData } from './parsers/index.js'
export { SUMMARY_BUTTON_ID } from './card.js'

/** 单次后台事件统一时间预算（Cloudflare 后台 30 秒，留 6 秒给回复与清理） */
const EVENT_BUDGET_MS = 24_000

const UNSUPPORTED_HINT =
  '未识别到受支持的链接。当前支持 B 站（视频 / b23 短链 / BV 号）、GitHub（仓库 / Issue / PR / Release）、arXiv 论文与知乎（问答 / 专栏）。'

/** 防止同一条消息同时命中 URL 与裸 BV 两条正则规则时重复执行自动解析 */
const handledAutoSessions = new WeakSet<Session>()

async function handleAutoDetect(session: Session, ctx: PluginContext<Config>): Promise<void> {
  if (handledAutoSessions.has(session)) return
  handledAutoSessions.add(session)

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

    const rawDedupeKey = `card_sent:${session.scene}:${session.targetId}:${target.dedupeKey}`
    if (dedupeMs > 0 && (await isCooldownActive(ctx.db, rawDedupeKey, now))) {
      continue
    }

    try {
      const { card } = await service.resolveTarget(target, { now, deadline })
      const canonicalDedupeKey = `card_sent:${session.scene}:${session.targetId}:${card.id}`
      if (dedupeMs > 0 && (await isCooldownActive(ctx.db, canonicalDedupeKey, now))) {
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
        if (target.site === 'bilibili' && target.kind === 'short') {
          await setCooldown(ctx.db, rawDedupeKey, dedupeMs, now).catch(() => {})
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
    await replySmart(session, ctx, '用法：`/link sum <链接或卡片短ID>`（也可引用包含链接的消息发送 `/link sum`）')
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
  description: '自动解析 B 站、GitHub、arXiv、知乎链接并发送精炼卡片，底部内嵌「AI 总结」回调按钮按需调用模型，不点零费用',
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
        '解析 B 站（视频/b23短链/BV号）、GitHub（仓库/Issue/PR/Release）、arXiv 论文或知乎（问答/专栏）链接，返回标题、作者、关键指标与摘要正文。仅执行只读外部查询，不会向会话发送消息。',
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
            description: '要解析的链接、BV 号或 arXiv 编号。',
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

  // 拆分为大小写不敏感的 URL/arXiv 规则与大小写敏感的 Base58 裸 BV 规则；
  // priority 0 确保早于聊天事件插件（tier=1），同时在 handler 内避让斜杠指令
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
    {
      pattern: BARE_BV_REGEX_PATTERN,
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
