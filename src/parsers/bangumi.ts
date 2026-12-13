import { clipText, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  extractIsoDate,
  formatDataMetricsRow,
  formatTagPillsRow,
  mapHttpStatusToParseError,
  pickAllowedHttpsImage,
  PLUGIN_USER_AGENT,
  tryParseJsonObject,
} from './shared.js'
import {
  computeRemainingTimeout,
  ParseError,
  type CardMetaRow,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
  type SiteParserModule,
} from './types.js'

const BANGUMI_COVER_SUFFIXES = ['.bgm.tv'] as const
const BANGUMI_API_MAX_BYTES = 128 * 1024
const BANGUMI_ID_RE = /^\d{1,12}$/

const SUBJECT_TYPE_LABELS: Record<number, string> = {
  1: '书籍',
  2: '动画',
  3: '音乐',
  4: '游戏',
  6: '三次元',
}

type BangumiTag = {
  name?: string
  count?: number
}

type BangumiImages = {
  small?: string
  grid?: string
  large?: string
  medium?: string
  common?: string
}

type BangumiRating = {
  rank?: number
  total?: number
  score?: number
}

type BangumiSubjectJson = {
  id?: number
  type?: number
  name?: string
  name_cn?: string
  summary?: string
  date?: string | null
  platform?: string
  images?: BangumiImages | null
  eps?: number
  total_episodes?: number
  rating?: BangumiRating | null
  tags?: BangumiTag[]
}

function mapSubjectType(type: unknown): string {
  if (typeof type === 'number' && Number.isInteger(type)) {
    return SUBJECT_TYPE_LABELS[type] ?? '条目'
  }
  return '条目'
}

function extractTopTags(rawTags: unknown): string | undefined {
  if (!Array.isArray(rawTags)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of rawTags) {
    if (!item || typeof item !== 'object') continue
    const rawName = (item as BangumiTag).name
    if (typeof rawName !== 'string') continue
    const name = normalizeSingleLine(rawName, 40)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(name)
    if (out.length >= 5) break
  }
  return out.length > 0 ? out.join(' / ') : undefined
}

export async function parseBangumi(
  target: Extract<ExtractedTarget, { site: 'bangumi' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const rawSubjectId = target.subjectId.trim()
  if (!BANGUMI_ID_RE.test(rawSubjectId)) {
    throw new ParseError('unsupported', '无效的 Bangumi 条目链接')
  }

  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'Bangumi 解析时间预算已耗尽')
  }

  const apiUrl = `https://api.bgm.tv/v0/subjects/${encodeURIComponent(rawSubjectId)}`
  const res = await fetchSafeText(apiUrl, {
    timeoutMs,
    maxBytes: BANGUMI_API_MAX_BYTES,
    allowHttp: false,
    headers: {
      accept: 'application/json',
      'user-agent': PLUGIN_USER_AGENT,
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (!res.ok) {
    throw mapHttpStatusToParseError(res.status, {
      notFound: '该 Bangumi 条目不存在',
      blocked: '该 Bangumi 条目需要登录或访问受限',
      rateLimit: 'Bangumi 接口触发限流，请稍后再试',
      upstream: `Bangumi 接口返回异常（HTTP ${res.status}）`,
    })
  }

  const d = tryParseJsonObject<BangumiSubjectJson>(res.text, res.truncated)
  if (!d) {
    throw new ParseError('upstream', 'Bangumi 接口响应解析失败')
  }

  const subjectId =
    typeof d.id === 'number' && Number.isInteger(d.id) && d.id > 0
      ? String(d.id)
      : rawSubjectId
  const typeLabel = mapSubjectType(d.type)

  const nameCn = typeof d.name_cn === 'string' ? d.name_cn.trim() : ''
  const nameOrig = typeof d.name === 'string' ? d.name.trim() : ''
  const rawTitle = nameCn || nameOrig
  if (!rawTitle) {
    throw new ParseError('upstream', 'Bangumi 接口返回数据缺少条目标题')
  }

  const title = normalizeSingleLine(rawTitle, 140)
  const normalizedOrig = nameOrig ? normalizeSingleLine(nameOrig, 140) : ''
  const publishedAt = extractIsoDate(d.date)

  const metrics: MetricItem[] = [{ label: '类型', value: typeLabel }]

  const score = d.rating?.score
  if (typeof score === 'number' && Number.isFinite(score) && score > 0) {
    metrics.push({ label: '评分', value: score.toFixed(1) })
  }

  const rank = d.rating?.rank
  if (typeof rank === 'number' && Number.isFinite(rank) && rank > 0) {
    metrics.push({ label: '排名', value: `#${Math.trunc(rank)}` })
  }

  const platform = typeof d.platform === 'string' ? normalizeSingleLine(d.platform, 40) : ''
  if (platform && platform !== typeLabel) {
    metrics.push({ label: '平台', value: platform })
  }

  const rawEps =
    typeof d.eps === 'number' && Number.isFinite(d.eps) && d.eps > 0
      ? d.eps
      : typeof d.total_episodes === 'number' && Number.isFinite(d.total_episodes) && d.total_episodes > 0
        ? d.total_episodes
        : 0
  if ((d.type === 2 || d.type === 6) && rawEps > 0) {
    metrics.push({ label: '话数', value: `${Math.trunc(rawEps)} 话` })
  }

  const category = extractTopTags(d.tags)
  const rawSummary = typeof d.summary === 'string' ? d.summary.trim() : ''
  const abstract = rawSummary ? clipText(rawSummary, 1200) : undefined

  const contextParts: string[] = []
  if (normalizedOrig && normalizedOrig !== title) {
    contextParts.push(`原名：${normalizedOrig}`)
  }
  if (rawSummary) {
    contextParts.push(rawSummary)
  }
  const summaryContext = contextParts.length > 0 ? clipText(contextParts.join('\n\n'), 6000) : undefined

  const coverUrl = pickAllowedHttpsImage(
    [d.images?.medium, d.images?.common, d.images?.large],
    BANGUMI_COVER_SUFFIXES,
  )

  return {
    site: 'bangumi',
    siteLabel: 'Bangumi',
    badge: `#${subjectId}`,
    canonicalUrl: `https://bgm.tv/subject/${subjectId}`,
    canonicalKey: `bangumi:subject:${subjectId}`,
    title,
    ...(publishedAt ? { publishedAt } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    ...(summaryContext ? { summaryContext } : {}),
    ...(coverUrl ? { coverUrl, coverNeedsProxy: true } : {}),
  }
}

export const bangumiParser: SiteParserModule<'bangumi'> = {
  site: 'bangumi',
  displayName: 'Bangumi',
  proxyImageHostSuffixes: BANGUMI_COVER_SUFFIXES,
  parse: parseBangumi,
  formatCard(data, helpers) {
    const typeLabel = data.metrics.find((m) => m.label === '类型')?.value || '条目'
    const subjectBadge = data.badge.startsWith('#')
      ? data.badge
      : /^bangumi:subject:(\d+)$/.test(data.canonicalKey)
        ? `#${data.canonicalKey.slice('bangumi:subject:'.length)}`
        : data.badge

    const subtitle = data.publishedAt
      ? `Bangumi ${typeLabel} · ${data.publishedAt}`
      : `Bangumi ${typeLabel}`
    const summarySubtitle = `Bangumi · ${typeLabel} ${subjectBadge}`

    const metaRows: CardMetaRow[] = []
    const displayMetrics = data.metrics.filter((m) => m.label !== '类型')
    const dataRow = formatDataMetricsRow(displayMetrics, helpers)
    if (dataRow) metaRows.push(dataRow)

    const tagRow = formatTagPillsRow(data.category, helpers)
    if (tagRow) metaRows.push(tagRow)

    return {
      subtitle,
      summarySubtitle,
      metaRows,
      quoteFirst: false,
    }
  },
  summaryPrompt() {
    return '你正在总结一个 Bangumi 番组计划条目。请按以下维度概括：1) 作品简介与背景设定；2) 核心看点与题材风格；3) 评分、排名与评价定位。注意避免剧透关键反转，严禁编造材料中未提供的剧情或角色细节。'
  },
}
