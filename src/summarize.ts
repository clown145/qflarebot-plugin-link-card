import type { InteractionCode, PluginContext, Session } from '@qqbot/sdk'
import { buildSummaryMessage, replySmart } from './card.js'
import type { Config } from './config.js'
import { clipText, sanitizeSummaryForQQ } from './html.js'
import {
  describeLLMError,
  getOptionalLLM,
  type LLMChatMessage,
  type LLMChatRequest,
  type LLMChatResult,
  type LLMReasoningEffort,
  type LLMResolvedModel,
  type LLMService,
} from './llm-contract.js'
import { fetchGithubReadme, type ParsedLinkData } from './parsers/index.js'
import {
  acquireSummaryLock,
  isCooldownActive,
  loadCard,
  releaseSummaryLock,
  saveCardSummary,
  setCooldown,
  type StoredCard,
  type SummaryMeta,
} from './store.js'

/** 同会话同卡片刚发过总结时的防连点窗口（30 秒），避免群友连续点击刷屏 */
const SESSION_SUMMARY_DEDUPE_MS = 30_000
/** 单次事件后台预算 30 秒，总结链路默认留出 5 秒安全余量 */
const TOTAL_SUMMARY_BUDGET_MS = 25_000
const MAX_LLM_TIMEOUT_MS = 22_000
/** Workers AI 上支持通过 chat_template_kwargs.enable_thinking 关闭思考的模型族 */
const WORKERS_AI_NO_THINK_RE = /gemma-4|qwen3|kimi-k2|glm-4\.7|nemotron-3/i
/** 常见思考/推理模型族（思考 token 与正文共享 max_tokens 配额） */
const THINKING_MODEL_RE = /gemma-4|qwen3|qwq|deepseek-r1|gpt-oss|kimi-k2|glm-4\.7|nemotron-3|\bo[134](?:-|\b)|gemini-2\.5|gemini-3/i

interface ThinkingTuning {
  isThinking: boolean
  reasoningEffort?: LLMReasoningEffort
  extraBody?: Record<string, unknown>
}

function planThinkingTuning(resolved: LLMResolvedModel | null): ThinkingTuning {
  if (!resolved) return { isThinking: false }
  const modelId = resolved.model || ''
  const hasReasoningCap = Boolean(resolved.capabilities?.includes('reasoning'))
  const isThinking = hasReasoningCap || resolved.reasoning_effort !== undefined || THINKING_MODEL_RE.test(modelId)
  if (!isThinking) return { isThinking: false }

  if (resolved.source === 'workers-ai') {
    if (WORKERS_AI_NO_THINK_RE.test(modelId)) {
      return {
        isThinking: true,
        extraBody: { chat_template_kwargs: { enable_thinking: false } },
      }
    }
    return { isThinking: true }
  }

  // 外部供应商：Gemini 2.5/3.x 与 Claude 在 llm 插件内原生安全支持 minimal；其他显式配了思考等级的模型降到 low
  if (/gemini-2\.5|gemini-3|claude/i.test(modelId)) {
    return { isThinking: true, reasoningEffort: 'minimal' }
  }
  if (resolved.reasoning_effort !== undefined && resolved.reasoning_effort !== 'minimal') {
    return { isThinking: true, reasoningEffort: 'low' }
  }
  return { isThinking: true }
}

function getErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined
}

async function resolveTargetModel(llm: LLMService, alias: string): Promise<LLMResolvedModel | null> {
  if (typeof llm.resolve !== 'function') return null
  try {
    return await llm.resolve(alias || undefined, { kind: 'chat' })
  } catch {
    return null
  }
}

function buildSystemPrompt(data: ParsedLinkData, extraPrompt: string): string {
  const siteRule =
    data.site === 'arxiv'
      ? '你正在总结一篇学术论文（arXiv）。请用中文分点输出：1) 研究问题与背景；2) 核心方法；3) 主要结论或亮点。保留关键专业术语，清晰准确。'
      : data.site === 'github'
        ? data.githubMeta?.kind === 'repo'
          ? '你正在总结一个 GitHub 开源仓库。请用中文分点输出：1) 项目定位（一句话说清解决什么问题）；2) 核心特性与亮点；3) 技术栈与适用场景。'
          : '你正在总结一条 GitHub Issue / PR / Release。请用中文分点输出：1) 背景或目标；2) 核心内容或改动；3) 当前状态与影响结论。'
        : data.site === 'bilibili'
          ? '你正在总结一个 B 站视频的文本信息（标题、UP主、简介、分P）。请用中文分点提炼视频核心主题与看点；只能依据提供的文本，绝不编造未给出的视频画面细节，若简介信息较少请如实说明。'
          : '你正在总结一篇知乎回答、问题或专栏文章。请用中文分点提炼：1) 核心观点；2) 主要论据或要点；3) 一句话结论。'

  const rules = [
    siteRule,
    '通用约束：使用精炼的中文 Markdown 列表，总字数控制在 300 字左右，不要输出开场白或套话，不要编造材料中不存在的事实，严禁输出任何网址链接、裸域名或特殊标签。',
  ]
  if (extraPrompt) {
    rules.push(`附加风格要求：${extraPrompt}`)
  }
  return rules.join('\n')
}

function buildUserContent(data: ParsedLinkData, extraContext?: string): string {
  const lines: string[] = [
    `平台：${data.siteLabel}（${data.badge}）`,
    `标题：${data.title}`,
  ]
  if (data.author) lines.push(`作者/UP主：${data.author}`)
  if (data.category) lines.push(`分类/标签：${data.category}`)
  if (data.publishedAt) lines.push(`发布时间：${data.publishedAt}`)
  if (data.metrics.length > 0) {
    lines.push(`指标：${data.metrics.map((m) => `${m.label} ${m.value}`).join('，')}`)
  }
  if (data.abstract) {
    lines.push('', `摘要/简介：\n${clipText(data.abstract, 3500)}`)
  }
  const mergedContext = extraContext ?? data.summaryContext
  if (mergedContext && mergedContext !== data.abstract) {
    lines.push('', `补充正文：\n${clipText(mergedContext, 9000)}`)
  }
  return lines.join('\n')
}

export interface SummarizeOptions {
  session: Session
  ctx: PluginContext<Config>
  config: Config
  cardId: string
  /** 是否由 QQ 回调按钮触发（true 时走 event_id 被动回复并支持返回 InteractionCode 轻提示） */
  fromButton: boolean
  /** 外部事件共享截止时间戳（例如 `/link sum <url>` 先解析再总结时扣除已耗时间） */
  deadline?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  now?: number
}

async function deliverCachedSummary(params: {
  session: Session
  ctx: PluginContext<Config>
  card: StoredCard
  sessionDedupeKey: string
  fromButton: boolean
  now: number
}): Promise<InteractionCode | void> {
  const { session, ctx, card, sessionDedupeKey, fromButton, now } = params
  if (fromButton && (await isCooldownActive(ctx.db, sessionDedupeKey, now))) {
    // 同会话 30 秒内刚发过同一张卡的总结，返回 3（重复操作）防止刷屏
    return 3
  }
  const ok = await replySmart(
    session,
    ctx,
    buildSummaryMessage({ data: card.data, summary: card.summary!, meta: card.summaryMeta, cached: true }),
  )
  if (!ok) {
    return fromButton ? 1 : undefined
  }
  // 仅在真正投递成功后才写入防连点冷却
  await setCooldown(ctx.db, sessionDedupeKey, SESSION_SUMMARY_DEDUPE_MS, now).catch(() => {})
  return undefined
}

/**
 * 按需生成或读取已缓存的 AI 总结：
 * - 未点击按钮永不调用；
 * - 命中 D1 缓存直接零费用返回；
 * - 并发点击通过带 `summary IS NULL` 条件的 D1 原子锁防 TOCTOU 重复计费，并用令牌校验释放锁；
 * - 生成结果写回 D1 并走 `session.reply()`（按钮场景自动走 `event_id` 被动回复）。
 */
export async function runSummaryFlow(options: SummarizeOptions): Promise<InteractionCode | void> {
  const { session, ctx, config, cardId, fromButton } = options
  const now = options.now ?? Date.now()
  const deadline = options.deadline ?? now + TOTAL_SUMMARY_BUDGET_MS

  if (!config.ai_summary_enabled) {
    const ok = await replySmart(
      session,
      ctx,
      fromButton ? '管理员已关闭 AI 总结功能。' : '当前未开启 AI 总结功能，可在插件配置中启用。',
    )
    return !ok && fromButton ? 1 : undefined
  }

  const llm = getOptionalLLM(ctx)
  if (!llm) {
    const ok = await replySmart(session, ctx, '未检测到可用的 llm 插件，无法生成 AI 总结。请先安装并启用 LLM 接口插件。')
    return !ok && fromButton ? 1 : undefined
  }

  const card: StoredCard | null = await loadCard(ctx.db, cardId, now)
  if (!card) {
    const ok = await replySmart(session, ctx, '该链接卡片缓存已过期，请重新发送链接或使用 `/link <链接>`。')
    return !ok && fromButton ? 1 : undefined
  }

  const sessionDedupeKey = `sum_sent:${session.scene}:${session.targetId}:${cardId}`

  // 1) 命中已有总结缓存：零模型调用、零费用
  if (card.summary) {
    return deliverCachedSummary({ session, ctx, card, sessionDedupeKey, fromButton, now })
  }

  // 2) 单用户新总结冷却（Bot 管理员不受限）
  const userCooldownKey = `sum_user:${session.userId}`
  if (!session.isBotAdmin && config.summary_cooldown_seconds > 0 && session.userId) {
    if (await isCooldownActive(ctx.db, userCooldownKey, now)) {
      if (fromButton) return 2 // 2 = 操作频繁
      await replySmart(session, ctx, `总结操作过于频繁，请 ${config.summary_cooldown_seconds} 秒后再试。`)
      return
    }
  }

  // 3) D1 原子抢锁（带 summary IS NULL 防 TOCTOU），阻止多人同时点击重复调用 LLM
  const lockToken = await acquireSummaryLock(ctx.db, cardId, 30_000, now)
  if (lockToken === null) {
    // 抢锁失败可能是另一路并发刚刚完成总结，重读一次若已有总结则直接零费用复用缓存
    const refreshed = await loadCard(ctx.db, cardId, Date.now())
    if (refreshed?.summary) {
      return deliverCachedSummary({ session, ctx, card: refreshed, sessionDedupeKey, fromButton, now: Date.now() })
    }
    if (fromButton) return 2 // 正在由他人触发生成中
    await replySmart(session, ctx, '该链接的 AI 总结正在生成中，请稍候片刻再试。')
    return
  }

  let lockHeld = true
  try {
    // 4) 按需补抓更丰富语料（如 GitHub 仓库 README.md），不在发卡片阶段做，节省常规流量与延迟
    let extraContext: string | undefined
    if (
      card.data.site === 'github' &&
      card.data.githubMeta?.kind === 'repo' &&
      !card.data.summaryContext &&
      deadline - Date.now() > 8_000
    ) {
      extraContext = await fetchGithubReadme(
        card.data.githubMeta.owner,
        card.data.githubMeta.repo,
        card.data.githubMeta.defaultBranch,
        {
          config,
          deadline: Math.min(deadline - 6_000, Date.now() + 4_000),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        },
      )
    }

    const messages: LLMChatMessage[] = [
      { role: 'system', content: buildSystemPrompt(card.data, config.summary_prompt_extra) },
      { role: 'user', content: buildUserContent(card.data, extraContext) },
    ]

    const remainingMs = deadline - Date.now()
    if (remainingMs < 2_500) {
      throw Object.assign(new Error('剩余处理时间不足'), { code: 'timeout' })
    }

    const resolvedModel = await resolveTargetModel(llm, config.llm_model)
    const tuning = planThinkingTuning(resolvedModel)
    // 思考模型（未能显式关闭思考时）至少保证 1500 tokens 余量，避免老配置 500 tokens 全耗在思考阶段导致空文本
    const effectiveMaxTokens =
      tuning.isThinking && !tuning.extraBody && tuning.reasoningEffort !== 'minimal'
        ? Math.min(4096, Math.max(config.summary_max_tokens, 1500))
        : config.summary_max_tokens

    const baseReq: LLMChatRequest = {
      ...(config.llm_model ? { model: config.llm_model } : {}),
      messages,
      temperature: 0.3,
      max_tokens: effectiveMaxTokens,
      timeout_ms: Math.min(MAX_LLM_TIMEOUT_MS, remainingMs),
      ...(options.signal ? { signal: options.signal } : {}),
    }

    const tunedReq: LLMChatRequest = {
      ...baseReq,
      ...(tuning.reasoningEffort ? { reasoning_effort: tuning.reasoningEffort } : {}),
      ...(tuning.extraBody ? { extra_body: tuning.extraBody } : {}),
    }

    let result: LLMChatResult
    let usedMaxTokens = effectiveMaxTokens
    try {
      result = await llm.chat(tunedReq)
    } catch (firstErr) {
      // 少数严格网关或特定模型 schema 若拒绝 chat_template_kwargs / reasoning_effort（bad_request），自动去掉扩展参数重试一次
      const retryRemaining = deadline - Date.now()
      if ((tuning.extraBody || tuning.reasoningEffort) && getErrorCode(firstErr) === 'bad_request' && retryRemaining >= 6_000) {
        usedMaxTokens = Math.min(4096, Math.max(config.summary_max_tokens, 1500))
        ctx.logger.warn('AI 总结思考调节参数被上游拒绝，回退标准请求重试', {
          cardId,
          model: resolvedModel?.model ?? config.llm_model,
          error: firstErr instanceof Error ? firstErr.message : String(firstErr),
        })
        result = await llm.chat({
          ...baseReq,
          max_tokens: usedMaxTokens,
          timeout_ms: Math.min(MAX_LLM_TIMEOUT_MS, retryRemaining),
        })
      } else {
        throw firstErr
      }
    }

    const summaryText = sanitizeSummaryForQQ(result.text ?? '')
    if (!summaryText) {
      ctx.logger.warn('AI 总结模型返回空文本', {
        cardId,
        site: card.data.site,
        alias: result.alias,
        model: result.model,
        finishReason: result.finish_reason ?? '',
        hasReasoning: Boolean(result.reasoning),
        outputTokens: result.usage?.output_tokens ?? 0,
      })
      if (result.finish_reason === 'length') {
        throw new Error(
          `模型在思考阶段耗尽了输出配额（max_tokens=${usedMaxTokens}），建议调大「AI 总结输出 Token 上限」或改用更快的非思考模型`,
        )
      }
      throw new Error('模型未返回有效文本')
    }

    const doneAt = Date.now()
    const meta: SummaryMeta = {
      alias: result.alias || config.llm_model || 'default',
      model: result.model || '',
      generatedAt: doneAt,
    }
    const cacheExpiresAt = doneAt + config.cache_ttl_hours * 3_600_000

    await saveCardSummary(ctx.db, cardId, summaryText, meta, cacheExpiresAt, doneAt)
    lockHeld = false

    if (!session.isBotAdmin && config.summary_cooldown_seconds > 0 && session.userId) {
      await setCooldown(ctx.db, userCooldownKey, config.summary_cooldown_seconds * 1000, doneAt).catch(() => {})
    }

    const sentOk = await replySmart(
      session,
      ctx,
      buildSummaryMessage({ data: card.data, summary: summaryText, meta, cached: false }),
    )
    if (!sentOk) {
      return fromButton ? 1 : undefined
    }
    await setCooldown(ctx.db, sessionDedupeKey, SESSION_SUMMARY_DEDUPE_MS, doneAt).catch(() => {})
    return undefined
  } catch (err) {
    ctx.logger.warn('AI 总结生成失败', {
      cardId,
      site: card.data.site,
      error: err instanceof Error ? err.message : String(err),
    })
    const replied = await replySmart(session, ctx, describeLLMError(err))
    return !replied && fromButton ? 1 : undefined
  } finally {
    if (lockHeld) {
      await releaseSummaryLock(ctx.db, cardId, lockToken).catch(() => {})
    }
  }
}
