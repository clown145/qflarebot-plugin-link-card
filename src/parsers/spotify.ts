import { normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  mapHttpStatusToParseError,
  pickAllowedHttpsImage,
  PLUGIN_USER_AGENT,
  tryParseJsonObject,
} from './shared.js'
import {
  computeRemainingTimeout,
  ParseError,
  type ExtractedTarget,
  type ParsedLinkData,
  type ParseRuntimeOptions,
  type SiteParserModule,
} from './types.js'

const SPOTIFY_COVER_SUFFIXES = ['.scdn.co', '.spotifycdn.com'] as const
const SPOTIFY_OEMBED_MAX_BYTES = 64 * 1024
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{1,64}$/

type SpotifyKind = Extract<ExtractedTarget, { site: 'spotify' }>['kind']

const SPOTIFY_KIND_LABELS: Record<SpotifyKind, string> = {
  track: '单曲',
  album: '专辑',
  playlist: '歌单',
  episode: '单集',
  show: '播客',
  artist: '艺人',
}

type SpotifyOEmbedJson = {
  title?: string
  thumbnail_url?: string
}

function resolveSpotifyKindLabel(data: ParsedLinkData): string {
  const fromMetric = data.metrics.find((m) => m.label === '类型')?.value?.trim()
  if (fromMetric) return fromMetric
  const match = /^spotify:(track|album|playlist|episode|show|artist):/.exec(data.canonicalKey)
  if (match) return SPOTIFY_KIND_LABELS[match[1] as SpotifyKind]
  return '内容'
}

export async function parseSpotify(
  target: Extract<ExtractedTarget, { site: 'spotify' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const kindLabel = SPOTIFY_KIND_LABELS[target.kind]
  const spotifyId = target.spotifyId.trim()
  if (!kindLabel || !SPOTIFY_ID_RE.test(spotifyId)) {
    throw new ParseError('unsupported', '无效的 Spotify 链接')
  }

  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'Spotify 解析时间预算已耗尽')
  }

  const canonicalUrl = `https://open.spotify.com/${target.kind}/${spotifyId}`
  const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`

  const res = await fetchSafeText(oembedUrl, {
    timeoutMs,
    maxBytes: SPOTIFY_OEMBED_MAX_BYTES,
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
      notFound: '该 Spotify 链接不存在或不可公开访问',
      blocked: '该 Spotify 链接受限或不可公开访问',
      rateLimit: 'Spotify 接口触发限流，请稍后再试',
      upstream: `Spotify 接口返回异常（HTTP ${res.status}）`,
    })
  }

  const d = tryParseJsonObject<SpotifyOEmbedJson>(res.text, res.truncated)
  if (!d) {
    throw new ParseError('upstream', 'Spotify 接口响应解析失败')
  }

  const rawTitle = typeof d.title === 'string' ? d.title.trim() : ''
  if (!rawTitle) {
    throw new ParseError('upstream', 'Spotify 接口返回数据缺少标题')
  }

  const title = normalizeSingleLine(rawTitle, 140)
  const coverUrl = pickAllowedHttpsImage([d.thumbnail_url], SPOTIFY_COVER_SUFFIXES)

  return {
    site: 'spotify',
    siteLabel: 'Spotify',
    badge: `${kindLabel} · ${spotifyId}`,
    canonicalUrl,
    canonicalKey: `spotify:${target.kind}:${spotifyId}`,
    title,
    metrics: [{ label: '类型', value: kindLabel }],
    ...(coverUrl ? { coverUrl, coverNeedsProxy: true } : {}),
  }
}

export const spotifyParser: SiteParserModule<'spotify'> = {
  site: 'spotify',
  displayName: 'Spotify',
  proxyImageHostSuffixes: SPOTIFY_COVER_SUFFIXES,
  parse: parseSpotify,
  formatCard(data) {
    const kindLabel = resolveSpotifyKindLabel(data)
    const subtitle = `Spotify · ${kindLabel}`

    return {
      subtitle,
      summarySubtitle: subtitle,
      metaRows: [],
      quoteFirst: false,
    }
  },
  summaryPrompt() {
    return '你正在总结一个 Spotify 音乐或播客链接。当前仅提供来自 Spotify oEmbed 的标题与内容类型等基础元信息，未读取音频、歌词、完整演职员或曲目清单。请基于标题与类型做简洁清晰的中文介绍与解读，并如实说明仅获取到基础元信息，切勿编造未提供的歌词、音轨细节、曲目表或发布信息。'
  },
}
