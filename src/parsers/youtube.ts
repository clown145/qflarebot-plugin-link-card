import { normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  formatDataMetricsRow,
  formatKeyValueRow,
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

const PROXY_IMAGE_HOST_SUFFIXES = ['.ytimg.com'] as const

type YoutubeOEmbedResponse = {
  title?: string
  author_name?: string
  thumbnail_url?: string
}

export async function parseYoutube(
  target: Extract<ExtractedTarget, { site: 'youtube' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) throw new ParseError('upstream', 'YouTube 解析时间预算已耗尽')

  const watchUrl = `https://www.youtube.com/watch?v=${target.videoId}`
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`

  const res = await fetchSafeText(oembedUrl, {
    timeoutMs,
    maxBytes: 64 * 1024,
    allowHttp: false,
    headers: {
      accept: 'application/json',
      'user-agent': PLUGIN_USER_AGENT,
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (!res.ok) {
    throw mapHttpStatusToParseError(res.status === 400 ? 404 : res.status, {
      notFound: '该 YouTube 视频不存在或链接无效',
      blocked: '该 YouTube 视频不允许嵌入或为私密视频',
      rateLimit: 'YouTube 接口请求频率受限，请稍后再试',
      upstream: `YouTube 接口返回异常（HTTP ${res.status}）`,
    })
  }

  const json = tryParseJsonObject<YoutubeOEmbedResponse>(res.text, res.truncated)
  if (!json) {
    throw new ParseError('upstream', 'YouTube 接口响应解析失败')
  }

  const rawTitle = typeof json.title === 'string' ? json.title.trim() : ''
  if (!rawTitle) {
    throw new ParseError('upstream', 'YouTube 接口返回数据缺少视频标题')
  }

  const title = normalizeSingleLine(rawTitle, 140)
  const rawAuthor = typeof json.author_name === 'string' ? json.author_name.trim() : ''
  const author = rawAuthor ? normalizeSingleLine(rawAuthor, 100) : undefined
  const metrics: MetricItem[] =
    target.kind === 'short'
      ? [{ label: '类型', value: 'Shorts' }]
      : target.kind === 'live'
        ? [{ label: '类型', value: 'Live' }]
        : []

  const coverUrl =
    pickAllowedHttpsImage([json.thumbnail_url], PROXY_IMAGE_HOST_SUFFIXES) ??
    `https://i.ytimg.com/vi/${target.videoId}/hqdefault.jpg`
  const canonicalUrl =
    target.kind === 'short' ? `https://www.youtube.com/shorts/${target.videoId}` : watchUrl

  return {
    site: 'youtube',
    siteLabel: 'YouTube',
    badge: target.videoId,
    canonicalUrl,
    canonicalKey: `youtube:${target.videoId}`,
    title,
    ...(author ? { author } : {}),
    metrics,
    coverUrl,
    coverNeedsProxy: true,
  }
}

export const youtubeParser: SiteParserModule<'youtube'> = {
  site: 'youtube',
  displayName: 'YouTube',
  proxyImageHostSuffixes: PROXY_IMAGE_HOST_SUFFIXES,
  parse: parseYoutube,
  formatCard(data, helpers) {
    const typeMetric = data.metrics.find((m) => m.label === '类型')
    const subtitle = typeMetric ? `YouTube ${typeMetric.value}` : 'YouTube'
    const summarySubtitle = `YouTube · ${data.author || data.badge}`
    const metaRows: CardMetaRow[] = []

    if (data.author) {
      const row = formatKeyValueRow([{ label: '频道', value: data.author }], helpers)
      if (row) metaRows.push(row)
    }
    const otherMetrics = data.metrics.filter((m) => m.label !== '类型')
    const dataRow = formatDataMetricsRow(otherMetrics, helpers)
    if (dataRow) metaRows.push(dataRow)

    return {
      subtitle,
      summarySubtitle,
      metaRows,
      quoteFirst: false,
    }
  },
  summaryPrompt() {
    return '你正在总结一个 YouTube 视频。除非材料中附带了视频简介，否则当前仅提供了视频标题、频道名与类型等基础元信息，并未观看视频画面或字幕。请用自然清晰的中文翻译并解读该视频的主题、背景与可能看点，并如实说明未读取视频画面与字幕，切勿揣测视频内未给出的具体情节、数据或结论。'
  },
}
