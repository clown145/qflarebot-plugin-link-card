import { definePlugin } from '@qqbot/sdk'
import type { PluginContext, Session } from '@qqbot/sdk'
import { buildHelpMessage, deliverCard, replySmart, SUMMARY_BUTTON_ID } from './card.js'
import { CONFIG_SCHEMA, DEFAULT_CONFIG, resolveConfig, type Config } from './config.js'
import { getOptionalLLM } from './llm-contract.js'
import { extractTargets, ParseError, TRIGGER_REGEX_PATTERN } from './parsers/index.js'
import { createRoutes } from './routes.js'
import { createLinkCardService, type LinkCardService, type ToolParseOutput } from './service.js'
import { initStore, isCooldownActive, purgeExpiredRecords, setCooldown } from './store.js'
import { runSummaryFlow } from './summarize.js'
import { isValidCardId } from './url-safety.js'

export type { Config, CardLayout, SiteKind } from './config.js'
export type { LinkCardService, ToolParseOutput } from './service.js'
export type { ExtractedTarget, MetricItem, ParsedLinkData } from './parsers/index.js'
export { SUMMARY_BUTTON_ID } from './card.js'

const UNSUPPORTED_HINT =
  '未识别到受支持的链接。当前支持 B 站（视频 / b23 短链 / BV 号）、GitHub（仓库 / Issue / PR / Release）、arXiv 论文与知乎（问答 / 专栏）。'

async function handleAutoDetect(session: Session, ctx: PluginContext<Config>): Promise<void> {
  const config = resolveConfig(ctx.config)
  if (!config.auto_parse_enabled) return
  if (session.addressedToOthers) return

  const targets = extractTargets(session.content, config)
  if (targets.length === 0) return

  const llmAvailable = getOptionalLLM(ctx) !== null
  const service = createLinkCardService(ctx)
  const dedupeMs = config.group_dedupe_seconds * 1000
  const now = Date.now()

  for (const target of targets) {
    const rawDedupeKey = `card_sent:${session.scene}:${session.targetId}:${target.dedupeKey}`
    if (dedupeMs > 0 && (await isCooldownActive(ctx.db, rawDedupeKey, now))) {
      continue
    }

    try {
      const { card } = await service.resolveTarget(target, { now })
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
  for (const target of targets) {
    try {
      const { card } = await service.resolveTarget(target)
      await deliverCard({
        session,
        ctx,
        id: card.id,
        data: card.data,
        config,
        llmAvailable,
      })
    } catch (err) {
      const msg =
        err instanceof ParseError
          ? err.message
          : `链接解析失败：${err instanceof Error ? err.message.slice(0, 100) : '上游异常'}`
      await replySmart(session, ctx, msg)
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

  const token = rawInput.split(/\s+/)[0] ?? ''
  if (isValidCardId(token)) {
    await runSummaryFlow({ session, ctx, config, cardId: token, fromButton: false })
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
    const { card } = await service.resolveTarget(target)
    await runSummaryFlow({ session, ctx, config, cardId: card.id, fromButton: false })
  } catch (err) {
    const msg =
      err instanceof ParseError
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

  regex: {
    [`/${TRIGGER_REGEX_PATTERN}/i`]: {
      priority: -10,
      block: false,
      async handler({ session, ctx }) {
        await handleAutoDetect(session, ctx)
      },
    },
  },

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
