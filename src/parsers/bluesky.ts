import { clipText, formatCompactCount, normalizeSingleLine } from '../html.js'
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

const PROXY_IMAGE_HOST_SUFFIXES = ['.bsky.app', '.bsky.network'] as const

interface BskyImageView {
  thumb?: string
  fullsize?: string
  alt?: string
}

interface BskyExternalView {
  uri?: string
  title?: string
  description?: string
  thumb?: string
}

interface BskyAuthorView {
  did?: string
  handle?: string
  displayName?: string
}

interface BskyQuotedRecordView {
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

interface BskyEmbedView {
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

interface BskyPostView {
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

interface BskyPostThreadJson {
  thread?: {
    $type?: string
    notFound?: boolean
    blocked?: boolean
    post?: BskyPostView
  }
}

function isAllowedBskyImageUrl(raw: unknown): string | undefined {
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

function extractBskyCoverUrl(embed: BskyEmbedView | undefined): string | undefined {
  if (!embed) return undefined
  const candidates = [
    embed.images?.[0]?.thumb,
    embed.images?.[0]?.fullsize,
    embed.media?.images?.[0]?.thumb,
    embed.media?.images?.[0]?.fullsize,
    embed.thumbnail,
    embed.media?.thumbnail,
    embed.external?.thumb,
    embed.media?.external?.thumb,
  ]
  for (const candidate of candidates) {
    const valid = isAllowedBskyImageUrl(candidate)
    if (valid) return valid
  }
  return undefined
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
      'user-agent': 'qflarebot-plugin-link-card/0.2',
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (res.status === 400 || res.status === 404) {
    throw new ParseError('not_found', '该 Bluesky 帖文不存在或已删除')
  }
  if (res.status === 429) {
    throw new ParseError('rate_limit', 'Bluesky 接口限流，请稍后再试')
  }
  if (!res.ok) {
    throw new ParseError('upstream', `Bluesky 接口返回异常（HTTP ${res.status}）`)
  }
  if (res.truncated || !res.text) {
    throw new ParseError('upstream', 'Bluesky 返回数据异常')
  }

  let json: BskyPostThreadJson
  try {
    json = JSON.parse(res.text) as BskyPostThreadJson
  } catch {
    throw new ParseError('upstream', 'Bluesky 返回数据解析失败')
  }

  const thread = json?.thread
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

  const rawCreatedAt = typeof post.record?.createdAt === 'string' ? post.record.createdAt.trim() : ''
  const publishedAt = rawCreatedAt ? rawCreatedAt.slice(0, 10) : undefined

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
  summaryPrompt() {
    return '你正在总结一条 Bluesky 社交帖文。请用清晰自然的中文分点输出（如原文为外语请准确翻译为自然流畅的中文）：1) 核心观点与主旨；2) 关键细节及附带链接或引用上下文；3) 要点总结。'
  },
}
