import { clipText, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  computeRemainingTimeout,
  ParseError,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
  type SiteParserModule,
} from './types.js'

const WIKI_LANG_RE = /^[a-z]{2,3}(?:-[a-z]{2,6})?$/i
const PROXY_IMAGE_HOST_SUFFIXES = ['.wikimedia.org'] as const

interface WikipediaSummaryJson {
  type?: string
  title?: string
  description?: string
  extract?: string
  thumbnail?: {
    source?: string
  }
  content_urls?: {
    desktop?: {
      page?: string
    }
  }
  timestamp?: string
}

function extractWikimediaCoverUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed.startsWith('https://')) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined
    const host = parsed.hostname.replace(/\.+$/, '').toLowerCase()
    if (PROXY_IMAGE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
      return parsed.href
    }
  } catch {
    return undefined
  }
  return undefined
}

export async function parseWikipedia(
  target: Extract<ExtractedTarget, { site: 'wikipedia' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  if (!WIKI_LANG_RE.test(target.lang)) {
    throw new ParseError('unsupported', '不支持的维基百科语言代码')
  }
  const rawTargetTitle = target.title.trim()
  if (!rawTargetTitle) {
    throw new ParseError('not_found', '该维基百科词条不存在')
  }

  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'Wikipedia 解析时间预算已耗尽')
  }

  const lang = target.lang.toLowerCase()
  const langUpper = lang.toUpperCase()
  const apiUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(rawTargetTitle)}`

  const res = await fetchSafeText(apiUrl, {
    timeoutMs,
    maxBytes: 128 * 1024,
    allowHttp: false,
    headers: {
      accept: 'application/json',
      'user-agent': 'qflarebot-plugin-link-card/0.2',
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (res.status === 404) {
    throw new ParseError('not_found', '该维基百科词条不存在')
  }
  if (res.status === 429) {
    throw new ParseError('rate_limit', '维基百科接口限流，请稍后再试')
  }
  if (!res.ok) {
    throw new ParseError('upstream', `维基百科接口返回异常（HTTP ${res.status}）`)
  }
  if (res.truncated || !res.text) {
    throw new ParseError('upstream', '维基百科返回数据异常')
  }

  let d: WikipediaSummaryJson
  try {
    d = JSON.parse(res.text) as WikipediaSummaryJson
  } catch {
    throw new ParseError('upstream', '维基百科返回数据解析失败')
  }

  const resolvedTitle = typeof d?.title === 'string' ? d.title.trim() : ''
  if (!resolvedTitle) {
    throw new ParseError('not_found', '该维基百科词条不存在')
  }

  const title = normalizeSingleLine(resolvedTitle, 140)
  const rawDescription = typeof d.description === 'string' ? d.description.trim() : ''
  const category = rawDescription ? normalizeSingleLine(rawDescription, 160) : undefined
  const rawTimestamp = typeof d.timestamp === 'string' ? d.timestamp.trim() : ''
  const publishedAt = rawTimestamp ? rawTimestamp.slice(0, 10) : undefined

  const metrics: MetricItem[] = [{ label: '语言', value: langUpper }]
  if (d.type === 'disambiguation') {
    metrics.push({ label: '类型', value: '消歧义页' })
  }

  const rawExtract = typeof d.extract === 'string' ? d.extract.trim() : ''
  const abstract = rawExtract ? clipText(rawExtract, 1200) : undefined
  const summaryContext = rawExtract ? clipText(rawExtract, 6000) : undefined

  const coverUrl = extractWikimediaCoverUrl(d.thumbnail?.source)
  const desktopPage = typeof d.content_urls?.desktop?.page === 'string' ? d.content_urls.desktop.page.trim() : ''
  const canonicalUrl = desktopPage && /^https?:\/\//i.test(desktopPage) ? desktopPage : target.rawUrl

  return {
    site: 'wikipedia',
    siteLabel: 'Wikipedia',
    badge: langUpper,
    canonicalUrl,
    canonicalKey: `wikipedia:${lang}:${resolvedTitle.toLowerCase()}`,
    title,
    ...(publishedAt ? { publishedAt } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    ...(summaryContext ? { summaryContext } : {}),
    ...(coverUrl ? { coverUrl, coverNeedsProxy: true } : {}),
  }
}

export const wikipediaParser: SiteParserModule<'wikipedia'> = {
  site: 'wikipedia',
  displayName: 'Wikipedia',
  proxyImageHostSuffixes: PROXY_IMAGE_HOST_SUFFIXES,
  parse: parseWikipedia,
  summaryPrompt() {
    return '你正在总结一篇维基百科（Wikipedia）词条。请用清晰自然的中文分点输出（如原文为外语请准确翻译为中文并保留必要专有名词）：1) 词条定义与背景；2) 核心概念、历史脉络或主要特征；3) 关键结论与要点总结。'
  },
}
