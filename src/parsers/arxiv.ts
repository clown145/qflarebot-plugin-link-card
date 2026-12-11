import { clipText, extractXmlTag, extractXmlTags, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import type { ExtractedTarget, MetricItem, ParsedLinkData, ParseRuntimeOptions } from './types.js'
import { ParseError } from './types.js'

export async function parseArxiv(
  target: Extract<ExtractedTarget, { site: 'arxiv' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const apiUrl = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(target.arxivId)}`
  const res = await fetchSafeText(apiUrl, {
    timeoutMs: options.config.request_timeout_ms,
    maxBytes: 128 * 1024,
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

  const authorBlocks = extractXmlTags(entry, 'author', 20)
  const names = authorBlocks
    .map((block) => extractXmlTag(block, 'name'))
    .filter((v): v is string => Boolean(v))
  const author =
    names.length > 4 ? `${names.slice(0, 4).join(', ')} et al. (${names.length})` : names.join(', ') || undefined

  const primaryCatMatch = /<arxiv:primary_category\b[^>]*\bterm="([^"]+)"/i.exec(entry)
  const primaryCategory = primaryCatMatch?.[1]?.trim()

  const publishedRaw = extractXmlTag(entry, 'published')
  const publishedAt = publishedRaw ? publishedRaw.slice(0, 10) : undefined

  const commentRaw = extractXmlTag(entry, 'arxiv:comment')
  const comment = commentRaw ? normalizeSingleLine(commentRaw, 100) : undefined

  const metrics: MetricItem[] = []
  if (primaryCategory) metrics.push({ label: '领域', value: primaryCategory })
  if (publishedAt) metrics.push({ label: '发表', value: publishedAt })
  if (names.length > 0) metrics.push({ label: '作者', value: `${names.length} 位` })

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
