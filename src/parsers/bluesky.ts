import { clipText, formatCompactCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  extractIsoDate,
  formatDataMetricsRow,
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

const PROXY_IMAGE_HOST_SUFFIXES = ['.bsky.app', '.bsky.network'] as const

type BskyImageView = {
  thumb?: string
  fullsize?: string
  alt?: string
}

type BskyExternalView = {
  uri?: string
  title?: string
  description?: string
  thumb?: string
}

type BskyAuthorView = {
  did?: string
  handle?: string
  displayName?: string
}

type BskyQuotedRecordView = {
  $type?: string
  author?: BskyAuthorView
  value?: {
    text?: string
    createdAt?: string
  }
  record?: {
    $type?: string
    author?: BskyAuthorView
    value?: {
      text?: string
      createdAt?: string
    }
  }
}

type BskyEmbedView = {
  $type?: string
  images?: BskyImageView[]
  external?: BskyExternalView
  thumbnail?: string
  media?: {
    $type?: string
    images?: BskyImageView[]
    external?: BskyExternalView
    thumbnail?: string
  }
  record?: BskyQuotedRecordView
}

type BskyPostView = {
  uri?: string
  author?: BskyAuthorView
  record?: {
    text?: string
    createdAt?: string
  }
  embed?: BskyEmbedView
  likeCount?: number
  repostCount?: number
  replyCount?: number
}

type BskyPostThreadJson = {
  thread?: {
    $type?: string
    notFound?: boolean
    blocked?: boolean
    post?: BskyPostView
  }
}

function extractBskyCoverUrl(embed: BskyEmbedView | undefined): string | undefined {
  if (!embed) return undefined
  return pickAllowedHttpsImage(
    [
      embed.images?.[0]?.thumb,
      embed.images?.[0]?.fullsize,
      embed.media?.images?.[0]?.thumb,
      embed.media?.images?.[0]?.fullsize,
      embed.thumbnail,
      embed.media?.thumbnail,
      embed.external?.thumb,
      embed.media?.external?.thumb,
    ],
    PROXY_IMAGE_HOST_SUFFIXES,
  )
}

export async function parseBluesky(
  target: Extract<ExtractedTarget, { site: 'bluesky' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const actor = target.actor.trim()
  const rkey = target.rkey.trim()
  if (!actor || !rkey || /[\s/]/.test(actor) || /[\s/]/.test(rkey)) {
    throw new ParseError('unsupported', '无效的 Bluesky 帖文链接')
  }

  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'Bluesky 解析时间预算已耗尽')
  }

  const atUri = `at://${actor}/app.bsky.feed.post/${rkey}`
  const apiUrl = `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${encodeURIComponent(atUri)}&depth=0`

  const res = await fetchSafeText(apiUrl, {
    timeoutMs,
    maxBytes: 256 * 1024,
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
      notFound: '该 Bluesky 帖文不存在或已删除',
      rateLimit: 'Bluesky 接口限流，请稍后再试',
      upstream: `Bluesky 接口返回异常（HTTP ${res.status}）`,
    })
  }

  const json = tryParseJsonObject<BskyPostThreadJson>(res.text, res.truncated)
  if (!json) {
    throw new ParseError('upstream', 'Bluesky 返回数据解析失败')
  }

  const thread = json.thread
  const post = thread?.post
  if (!post) {
    if (thread?.blocked || thread?.$type?.toLowerCase().includes('blocked')) {
      throw new ParseError('blocked', '该 Bluesky 帖文已被屏蔽或设为不可见')
    }
    throw new ParseError('not_found', '该 Bluesky 帖文不存在或已删除')
  }

  const handle = typeof post.author?.handle === 'string' && post.author.handle.trim() ? post.author.handle.trim() : actor
  const displayName = typeof post.author?.displayName === 'string' ? post.author.displayName.trim() : ''
  const title = normalizeSingleLine(displayName ? `${displayName} @${handle}` : `@${handle}`, 140)
  const badge = `@${handle}`
  const author = displayName || handle

  const publishedAt = extractIsoDate(post.record?.createdAt)

  const metrics: MetricItem[] = []
  const likes = formatCompactCount(post.likeCount)
  const reposts = formatCompactCount(post.repostCount)
  const replies = formatCompactCount(post.replyCount)
  if (likes !== undefined) metrics.push({ label: '点赞', value: likes })
  if (reposts !== undefined) metrics.push({ label: '转发', value: reposts })
  if (replies !== undefined) metrics.push({ label: '回复', value: replies })

  const text = typeof post.record?.text === 'string' ? post.record.text.trim() : ''
  const external = post.embed?.external ?? post.embed?.media?.external
  const externalTitle = typeof external?.title === 'string' ? external.title.trim() : ''
  const externalDesc = typeof external?.description === 'string' ? external.description.trim() : ''

  const quotedRecord = post.embed?.record?.value ? post.embed.record : post.embed?.record?.record
  const quotedText = typeof quotedRecord?.value?.text === 'string' ? quotedRecord.value.text.trim() : ''
  const quotedAuthor =
    (typeof quotedRecord?.author?.displayName === 'string' && quotedRecord.author.displayName.trim()) ||
    (typeof quotedRecord?.author?.handle === 'string' && quotedRecord.author.handle.trim()) ||
    ''

  const summaryParts: string[] = []
  if (text) {
    summaryParts.push(text)
  }
  if (externalTitle || externalDesc) {
    const extLines: string[] = []
    if (externalTitle) extLines.push(`标题：${externalTitle}`)
    if (externalDesc) extLines.push(`简介：${externalDesc}`)
    summaryParts.push(`附带链接卡片：\n${extLines.join('\n')}`)
  }
  if (quotedText) {
    const quotedHeader = quotedAuthor ? `引用帖文（${quotedAuthor}）：` : '引用帖文：'
    summaryParts.push(`${quotedHeader}\n${quotedText}`)
  }

  const rawAbstract = text || externalTitle
  const abstract = rawAbstract ? clipText(rawAbstract, 1200) : undefined
  const summaryContext = summaryParts.length > 0 ? clipText(summaryParts.join('\n\n'), 6000) : undefined
  const coverUrl = extractBskyCoverUrl(post.embed)

  return {
    site: 'bluesky',
    siteLabel: 'Bluesky',
    badge,
    canonicalUrl: `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${encodeURIComponent(rkey)}`,
    canonicalKey: `bluesky:${handle.toLowerCase()}:${rkey}`,
    title,
    author,
    ...(publishedAt ? { publishedAt } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    ...(summaryContext ? { summaryContext } : {}),
    ...(coverUrl ? { coverUrl, coverNeedsProxy: true } : {}),
  }
}

export const blueskyParser: SiteParserModule<'bluesky'> = {
  site: 'bluesky',
  displayName: 'Bluesky',
  proxyImageHostSuffixes: PROXY_IMAGE_HOST_SUFFIXES,
  parse: parseBluesky,
  formatCard(data, helpers) {
    const subtitle = data.publishedAt ? `Bluesky · ${data.publishedAt}` : 'Bluesky'
    const metaRows: CardMetaRow[] = []
    const dataRow = formatDataMetricsRow(data.metrics, helpers)
    if (dataRow) metaRows.push(dataRow)

    return {
      subtitle,
      summarySubtitle: `Bluesky · ${data.badge}`,
      metaRows,
      quoteFirst: true,
    }
  },
  summaryPrompt() {
    return '你正在总结一条 Bluesky 社交帖文。请用清晰自然的中文分点输出（如原文为外语请准确翻译为自然流畅的中文）：1) 核心观点与主旨；2) 关键细节及附带链接或引用上下文；3) 要点总结。'
  },
}
