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

const USER_AGENT = 'qflarebot-plugin-link-card/0.2'

interface FxTwitterAuthor {
  name?: string
  screen_name?: string
}

interface FxTwitterMediaPhoto {
  url?: string
}

interface FxTwitterMediaVideo {
  thumbnail_url?: string
}

interface FxTwitterMediaItem {
  type?: string
  url?: string
  thumbnail_url?: string
}

interface FxTwitterMedia {
  photos?: FxTwitterMediaPhoto[]
  videos?: FxTwitterMediaVideo[]
  all?: FxTwitterMediaItem[]
}

interface FxTwitterArticleBlock {
  text?: string
}

interface FxTwitterArticle {
  title?: string
  preview_text?: string
  content?: {
    blocks?: FxTwitterArticleBlock[]
  }
  cover_media?: {
    media_info?: {
      original_img_url?: string
    }
  }
}

interface FxTwitterCommunityNote {
  text?: string
}

interface FxTwitterTweet {
  id?: string
  text?: string
  created_at?: string
  created_timestamp?: number
  author?: FxTwitterAuthor
  likes?: number
  retweets?: number
  replies?: number
  views?: number | null
  media?: FxTwitterMedia
  quote?: FxTwitterTweet
  article?: FxTwitterArticle
  community_note?: FxTwitterCommunityNote
}

interface FxTwitterResponse {
  code?: number
  message?: string
  tweet?: FxTwitterTweet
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

function formatPublishedDate(timestamp?: number, createdAt?: string): string | undefined {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
    const date = new Date(timestamp * 1000)
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString().slice(0, 10)
    }
  }
  if (typeof createdAt === 'string' && createdAt.trim()) {
    const trimmed = createdAt.trim()
    const date = new Date(trimmed)
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString().slice(0, 10)
    }
    const isoPrefix = /^\d{4}-\d{2}-\d{2}/.exec(trimmed)
    if (isoPrefix) return isoPrefix[0]
  }
  return undefined
}

function pickTwimgHttpsUrl(candidates: Array<string | undefined>): string | undefined {
  for (const raw of candidates) {
    const trimmed = raw?.trim()
    if (!trimmed) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'https:') continue
      const host = parsed.hostname.replace(/\.+$/, '').toLowerCase()
      if (!host.endsWith('.twimg.com')) continue
      if (/\.(?:mp4|m3u8|webm)$/i.test(parsed.pathname)) continue
      return parsed.href
    } catch {
      // 忽略无效图片地址
    }
  }
  return undefined
}

export async function parseTwitter(
  target: Extract<ExtractedTarget, { site: 'twitter' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) throw new ParseError('upstream', 'X / Twitter 解析时间预算已耗尽')

  const apiUrl = `https://api.fxtwitter.com/${encodeURIComponent(target.user || 'i')}/status/${encodeURIComponent(target.tweetId)}`
  const res = await fetchSafeText(apiUrl, {
    timeoutMs,
    maxBytes: 256 * 1024,
    allowHttp: false,
    headers: {
      accept: 'application/json',
      'user-agent': USER_AGENT,
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (res.status === 404) {
    throw new ParseError('not_found', '该 X / 推文不存在或已设为私密')
  }
  if (res.status === 401 || res.status === 403) {
    throw new ParseError('blocked', '该 X / 推文受限或需要登录才能查看')
  }
  if (res.status === 429) {
    throw new ParseError('rate_limit', 'X / Twitter 解析接口触发限流，请稍后再试')
  }
  if (!res.ok) {
    throw new ParseError('upstream', `X / Twitter 接口返回异常（HTTP ${res.status}）`)
  }

  const json = tryParseJson<FxTwitterResponse>(res.text, res.truncated)
  if (!json) {
    throw new ParseError('upstream', 'X / Twitter 接口响应解析失败')
  }
  if (json.code === 404 || !json.tweet) {
    throw new ParseError('not_found', '该 X / 推文不存在或已设为私密')
  }

  const tweet = json.tweet
  const tweetId = typeof tweet.id === 'string' && tweet.id.trim() ? tweet.id.trim() : target.tweetId
  const authorName = typeof tweet.author?.name === 'string' ? tweet.author.name.trim() : ''
  const screenName =
    (typeof tweet.author?.screen_name === 'string' ? tweet.author.screen_name.trim() : '') ||
    target.user.trim() ||
    'i'

  const articleTitle = typeof tweet.article?.title === 'string' ? tweet.article.title.trim() : ''
  const articlePreview = typeof tweet.article?.preview_text === 'string' ? tweet.article.preview_text.trim() : ''
  const articleBlocksText = Array.isArray(tweet.article?.content?.blocks)
    ? tweet.article.content.blocks
        .map((block) => (typeof block?.text === 'string' ? block.text.trim() : ''))
        .filter(Boolean)
        .join('\n\n')
    : ''
  const isArticle = Boolean(articleTitle || articlePreview || articleBlocksText)

  const title = articleTitle
    ? normalizeSingleLine(articleTitle, 140)
    : authorName && screenName
      ? normalizeSingleLine(`${authorName} @${screenName}`, 140)
      : normalizeSingleLine(`@${screenName}`, 140)

  const badge = isArticle ? `X 长文 · @${screenName}` : `@${screenName}`
  const author = authorName || screenName
  const publishedAt = formatPublishedDate(tweet.created_timestamp, tweet.created_at)

  const metrics: MetricItem[] = []
  const likes = formatCompactCount(tweet.likes)
  const retweets = formatCompactCount(tweet.retweets)
  const replies = formatCompactCount(tweet.replies)
  if (likes !== undefined) metrics.push({ label: '点赞', value: likes })
  if (retweets !== undefined) metrics.push({ label: '转发', value: retweets })
  if (replies !== undefined) metrics.push({ label: '回复', value: replies })
  if (typeof tweet.views === 'number' && Number.isFinite(tweet.views) && tweet.views > 0) {
    const views = formatCompactCount(tweet.views)
    if (views !== undefined) metrics.push({ label: '浏览', value: views })
  }

  const tweetText = typeof tweet.text === 'string' ? tweet.text.trim() : ''
  const abstractSource = isArticle ? articlePreview || articleBlocksText || tweetText : tweetText
  const abstract = abstractSource ? clipText(abstractSource, 1200) : undefined

  const mainBody = isArticle ? articleBlocksText || articlePreview || tweetText : tweetText
  const summaryParts: string[] = []
  if (mainBody) summaryParts.push(mainBody)

  const quoteText = typeof tweet.quote?.text === 'string' ? tweet.quote.text.trim() : ''
  if (quoteText) {
    const quoteUser =
      (typeof tweet.quote?.author?.screen_name === 'string' ? tweet.quote.author.screen_name.trim() : '') ||
      (typeof tweet.quote?.author?.name === 'string' ? tweet.quote.author.name.trim() : '') ||
      'unknown'
    summaryParts.push(`引用推文（@${quoteUser}）：\n${quoteText}`)
  }

  const noteText = typeof tweet.community_note?.text === 'string' ? tweet.community_note.text.trim() : ''
  if (noteText) {
    summaryParts.push(`社区附注：\n${noteText}`)
  }

  const summaryContext = summaryParts.length > 0 ? clipText(summaryParts.join('\n\n'), 8000) : undefined

  const allFirst = tweet.media?.all?.[0]
  const coverUrl = pickTwimgHttpsUrl([
    tweet.media?.photos?.[0]?.url,
    tweet.media?.videos?.[0]?.thumbnail_url,
    allFirst?.thumbnail_url,
    allFirst?.type === 'video' ? undefined : allFirst?.url,
    tweet.article?.cover_media?.media_info?.original_img_url,
  ])

  return {
    site: 'twitter',
    siteLabel: 'X / Twitter',
    badge,
    canonicalUrl: `https://x.com/${screenName}/status/${tweetId}`,
    canonicalKey: `twitter:${tweetId}`,
    title,
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    ...(summaryContext ? { summaryContext } : {}),
    ...(coverUrl ? { coverUrl, coverNeedsProxy: true } : {}),
  }
}

export const twitterParser: SiteParserModule<'twitter'> = {
  site: 'twitter',
  displayName: 'X / Twitter',
  proxyImageHostSuffixes: ['.twimg.com'],
  parse: parseTwitter,
  summaryPrompt() {
    return '你正在总结一条 X / Twitter 推文或长文。请用自然流畅的中文分 3 点精炼输出：1) 核心观点；2) 关键信息与细节；3) 背景或延伸结论。若原文为英文或其他外语请直接翻译为自然中文，严禁编造材料中不存在的事实，也不要输出任何网址链接或裸域名。'
  },
}
