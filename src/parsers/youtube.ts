import { normalizeSingleLine } from '../html.js'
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

const USER_AGENT = 'qflarebot-plugin-link-card/0.2'

interface YoutubeOEmbedResponse {
  title?: string
  author_name?: string
  thumbnail_url?: string
}

function tryParseJson<T>(text: string, truncated: boolean): T | null {
  if (truncated || !text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? (parsed as T) : null
  } catch {
    return null
  }
}

function resolveYoutubeThumbnail(raw: string | undefined, videoId: string): string {
  const trimmed = raw?.trim()
  if (trimmed) {
    try {
      const parsed = new URL(trimmed)
      const host = parsed.hostname.replace(/\.+$/, '').toLowerCase()
      if (parsed.protocol === 'https:' && host.endsWith('.ytimg.com')) {
        return parsed.href
      }
    } catch {
      // 忽略非法缩略图地址并回退至标准封面
    }
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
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
      'user-agent': USER_AGENT,
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (res.status === 404 || res.status === 400) {
    throw new ParseError('not_found', '该 YouTube 视频不存在或链接无效')
  }
  if (res.status === 401 || res.status === 403) {
    throw new ParseError('blocked', '该 YouTube 视频不允许嵌入或为私密视频')
  }
  if (res.status === 429) {
    throw new ParseError('rate_limit', 'YouTube 接口请求频率受限，请稍后再试')
  }
  if (!res.ok) {
    throw new ParseError('upstream', `YouTube 接口返回异常（HTTP ${res.status}）`)
  }

  const json = tryParseJson<YoutubeOEmbedResponse>(res.text, res.truncated)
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

  const coverUrl = resolveYoutubeThumbnail(json.thumbnail_url, target.videoId)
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
  proxyImageHostSuffixes: ['.ytimg.com'],
  parse: parseYoutube,
  summaryPrompt() {
    return '你正在总结一个 YouTube 视频。除非材料中附带了视频简介，否则当前仅提供了视频标题、频道名与类型等基础元信息，并未观看视频画面或字幕。请用自然清晰的中文翻译并解读该视频的主题、背景与可能看点，并如实说明未读取视频画面与字幕；严禁编造视频内具体情节、数据或结论，也不要输出任何网址链接或裸域名。'
  },
}
