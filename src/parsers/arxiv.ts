import { clipText, extractXmlTag, extractXmlTags, normalizeSingleLine } from '../html.js'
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

const AUTHOR_CAP = 20

export async function parseArxiv(
  target: Extract<ExtractedTarget, { site: 'arxiv' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) throw new ParseError('upstream', 'arXiv 解析时间预算已耗尽')

  const apiUrl = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(target.arxivId)}`
  const res = await fetchSafeText(apiUrl, {
    timeoutMs,
    maxBytes: 128 * 1024,
    allowHttp: false,
    headers: { accept: 'application/atom+xml, application/xml, text/xml' },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (!res.ok) {
    throw new ParseError('upstream', `arXiv 接口返回异常（HTTP ${res.status}）`)
  }

  const entry = extractXmlTag(res.text, 'entry')
  if (!entry) {
    throw new ParseError('not_found', `未找到 arXiv 论文 ${target.arxivId}`)
  }

  const rawTitle = extractXmlTag(entry, 'title')
  const rawSummary = extractXmlTag(entry, 'summary')
  if (!rawTitle || /^error$/i.test(rawTitle.trim())) {
    throw new ParseError('not_found', `未找到 arXiv 论文 ${target.arxivId}`)
  }

  const title = normalizeSingleLine(rawTitle, 200)
  const abstract = rawSummary ? clipText(rawSummary.replace(/\s+/g, ' '), 4000) : undefined

  const authorBlocks = extractXmlTags(entry, 'author', AUTHOR_CAP + 1)
  const hasMoreAuthors = authorBlocks.length > AUTHOR_CAP
  const names = authorBlocks
    .slice(0, AUTHOR_CAP)
    .map((block) => extractXmlTag(block, 'name'))
    .filter((v): v is string => Boolean(v))

  const countLabel = hasMoreAuthors ? `${AUTHOR_CAP}+` : String(names.length)
  const author =
    names.length > 4 ? `${names.slice(0, 4).join(', ')} et al. (${countLabel})` : names.join(', ') || undefined

  const primaryCatMatch = /<arxiv:primary_category\b[^>]*\bterm=["']([^"']+)["']/i.exec(entry)
  const primaryCategory = primaryCatMatch?.[1]?.trim()

  const publishedRaw = extractXmlTag(entry, 'published')
  const publishedAt = publishedRaw ? publishedRaw.slice(0, 10) : undefined

  const commentRaw = extractXmlTag(entry, 'arxiv:comment')
  const comment = commentRaw ? normalizeSingleLine(commentRaw, 100) : undefined

  const metrics: MetricItem[] = []
  if (primaryCategory) metrics.push({ label: '领域', value: primaryCategory })
  if (publishedAt) metrics.push({ label: '发表', value: publishedAt })
  if (names.length > 0) metrics.push({ label: '作者', value: `${countLabel} 位` })

  const summaryParts: string[] = []
  if (comment) summaryParts.push(`备注：${comment}`)
  if (abstract) summaryParts.push(`Abstract:\n${abstract}`)

  return {
    site: 'arxiv',
    siteLabel: 'arXiv',
    badge: `arXiv:${target.arxivId}`,
    canonicalUrl: `https://arxiv.org/abs/${target.arxivId}`,
    canonicalKey: `arxiv:${target.arxivId.toLowerCase()}`,
    title,
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(comment ? { category: comment } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    ...(summaryParts.length > 0 ? { summaryContext: summaryParts.join('\n\n') } : {}),
  }
}

export const arxivParser: SiteParserModule<'arxiv'> = {
  site: 'arxiv',
  displayName: 'arXiv',
  parse: parseArxiv,
  summaryPrompt() {
    return '你正在总结一篇学术论文（arXiv）。请用中文分点输出：1) 研究问题与背景；2) 核心方法；3) 主要结论或亮点。保留关键专业术语，清晰准确。'
  },
}
