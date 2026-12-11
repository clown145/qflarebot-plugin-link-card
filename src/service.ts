import type { PluginContext } from '@qqbot/sdk'
import { resolveConfig, type Config, type SiteKind } from './config.js'
import { clipText } from './html.js'
import { extractTargets, ParseError, parseTarget, type ExtractedTarget, type MetricItem, type ParsedLinkData } from './parsers/index.js'
import { loadCard, saveCardData, type StoredCard } from './store.js'
import { cardIdFromKey, UnsafeUrlError } from './url-safety.js'

/** 上游触发风控/限流降级时采用较短缓存（15 分钟），避免缺指标卡片被长期锁死 */
const DEGRADED_CACHE_TTL_MS = 15 * 60_000

export interface ToolParseOutput {
  ok: boolean
  id?: string
  site?: SiteKind
  siteLabel?: string
  badge?: string
  canonicalUrl?: string
  title?: string
  author?: string
  category?: string
  publishedAt?: string
  metrics?: MetricItem[]
  abstract?: string
  excerpt?: string
  cached?: boolean
  degraded?: boolean
  errorCode?: string
  error?: string
}

export interface LinkCardService {
  resolveTarget(
    target: ExtractedTarget,
    options?: { deadline?: number; signal?: AbortSignal; forceRefresh?: boolean; fetchImpl?: typeof fetch; now?: number },
  ): Promise<{ card: StoredCard; cached: boolean }>
  parseForTool(url: string, signal?: AbortSignal): Promise<ToolParseOutput>
}

export function createLinkCardService(
  ctx: Pick<PluginContext<Config>, 'config' | 'db' | 'logger'>,
  defaultFetch?: typeof fetch,
): LinkCardService {
  const resolveTarget: LinkCardService['resolveTarget'] = async (target, options = {}) => {
    const config = resolveConfig(ctx.config)
    const now = options.now ?? Date.now()
    const baseTtlMs = config.cache_ttl_hours * 3_600_000
    const fetchImpl = options.fetchImpl ?? defaultFetch

    // 除 b23 短链外，提取出的 dedupeKey 与规范化 canonicalKey 一致，先查 D1 缓存可做到 0 上游请求、0 D1 写入
    let prelimId: string | undefined
    if (target.site !== 'bilibili' || target.kind !== 'short') {
      prelimId = await cardIdFromKey(target.dedupeKey)
      if (!options.forceRefresh) {
        const hit = await loadCard(ctx.db, prelimId, now)
        if (hit) {
          return { card: hit, cached: true }
        }
      }
    }

    const resolved = await parseTarget(target, {
      config,
      ...(options.deadline !== undefined ? { deadline: options.deadline } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    })

    // b23 短链展开或仓库改名后可能命中已有缓存，保留已存在的 AI 总结
    if (!options.forceRefresh && resolved.id !== prelimId) {
      const hit = await loadCard(ctx.db, resolved.id, now)
      if (hit) {
        return { card: hit, cached: true }
      }
    }

    const ttlMs = resolved.data.degraded ? Math.min(baseTtlMs, DEGRADED_CACHE_TTL_MS) : baseTtlMs
    const saved = await saveCardData(ctx.db, resolved.id, resolved.data, ttlMs, now)
    return { card: saved, cached: false }
  }

  const parseForTool: LinkCardService['parseForTool'] = async (url, signal) => {
    const config = resolveConfig(ctx.config)
    const targets = extractTargets(url, config, { limit: 1 })
    const target = targets[0]
    if (!target) {
      return {
        ok: false,
        errorCode: 'unsupported',
        error: '未识别到受支持的链接（当前支持 B 站、GitHub、arXiv、知乎，或对应站点已在面板禁用）。',
      }
    }
    try {
      const { card, cached } = await resolveTarget(target, {
        deadline: Date.now() + 11_000,
        ...(signal ? { signal } : {}),
      })
      const d: ParsedLinkData = card.data
      return {
        ok: true,
        id: card.id,
        site: d.site,
        siteLabel: d.siteLabel,
        badge: d.badge,
        canonicalUrl: d.canonicalUrl,
        title: d.title,
        ...(d.author ? { author: d.author } : {}),
        ...(d.category ? { category: d.category } : {}),
        ...(d.publishedAt ? { publishedAt: d.publishedAt } : {}),
        metrics: d.metrics,
        ...(d.abstract ? { abstract: clipText(d.abstract, 1200) } : {}),
        ...(d.summaryContext && d.summaryContext !== d.abstract
          ? { excerpt: clipText(d.summaryContext, 3000) }
          : {}),
        cached,
        ...(d.degraded ? { degraded: true } : {}),
      }
    } catch (err) {
      const errorCode =
        err instanceof UnsafeUrlError ? 'unsafe_url' : err instanceof ParseError ? err.code : 'upstream'
      const error = err instanceof Error ? err.message : '链接解析失败'
      return { ok: false, errorCode, error }
    }
  }

  return { resolveTarget, parseForTool }
}
