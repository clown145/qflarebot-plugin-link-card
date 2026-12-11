import { clipText, extractPageMeta, formatZhCount, normalizeSingleLine, stripHtml } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  computeRemainingTimeout,
  ParseError,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
} from './types.js'

interface ZhihuAnswerApi {
  id?: number | string
  question?: { id?: number | string; title?: string }
  author?: { name?: string }
  voteup_count?: number
  comment_count?: number
  excerpt?: string
  content?: string
  thumbnail?: string
  created_time?: number
}

interface ZhihuArticleApi {
  id?: number | string
  title?: string
  author?: { name?: string }
  voteup_count?: number
  comment_count?: number
  excerpt?: string
  content?: string
  image_url?: string
  title_image?: string
  created?: number
}

interface ZhihuQuestionApi {
  id?: number | string
  title?: string
  excerpt?: string
  detail?: string
  answer_count?: number
  follower_count?: number
  visit_count?: number
  created?: number
}

const ZHIHU_BLOCK_PATHS = ['/account/unhuman', '/signin', '/login', '/404']

function isZhihuBlockPage(title: string | undefined, finalUrl: string): boolean {
  try {
    const path = new URL(finalUrl).pathname.toLowerCase()
    if (ZHIHU_BLOCK_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
      return true
    }
  } catch {
    return true
  }
  if (!title) return true
  const t = title.trim()
  return (
    t.length === 0 ||
    t === '知乎' ||
    /^知乎\s*[-–—]\s*(?:有问题|发现更大的世界)/.test(t) ||
    /^(?:安全验证|请登录|系统繁忙|页面不存在|无法访问|403|404)(?:\s*[-–—].*)?$/i.test(t)
  )
}

function formatUnixDate(sec: number | undefined): string | undefined {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return undefined
  return new Date(sec * 1000).toISOString().slice(0, 10)
}

function normalizeCover(
  url: string | undefined,
): { coverUrl: string; coverNeedsProxy: boolean; coverReferer: string } | undefined {
  if (!url) return undefined
  const clean = url.startsWith('//') ? `https:${url}` : url
  if (!clean.startsWith('https://') && !clean.startsWith('http://')) return undefined
  const safeUrl = clean.startsWith('http://') ? `https://${clean.slice(7)}` : clean
  return {
    coverUrl: safeUrl,
    coverNeedsProxy: true,
    coverReferer: 'https://www.zhihu.com/',
  }
}

export async function parseZhihu(
  target: Extract<ExtractedTarget, { site: 'zhihu' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const baseHeaders: Record<string, string> = {
    referer: 'https://www.zhihu.com/',
    accept: 'application/json, text/plain, */*',
  }
  if (options.config.zhihu_cookie) {
    baseHeaders.cookie = options.config.zhihu_cookie
  }

  const apiTimeout = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (apiTimeout <= 0) throw new ParseError('upstream', '知乎解析时间预算已耗尽')

  // 1) 优先尝试知乎公开 API
  if (target.kind === 'answer') {
    const apiUrl = `https://www.zhihu.com/api/v4/answers/${encodeURIComponent(target.answerId)}?include=content,excerpt,voteup_count,comment_count,thumbnail,question.title,author.name`
    const res = await fetchSafeText(apiUrl, {
      timeoutMs: apiTimeout,
      maxBytes: 256 * 1024,
      allowHttp: false,
      headers: baseHeaders,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (res.ok && !res.truncated && res.contentType.includes('json')) {
      try {
        const d = JSON.parse(res.text) as ZhihuAnswerApi
        const title = d.question?.title?.trim()
        if (title) {
          const metrics: MetricItem[] = []
          const votes = formatZhCount(d.voteup_count)
          const comments = formatZhCount(d.comment_count)
          if (votes) metrics.push({ label: '赞同', value: votes })
          if (comments) metrics.push({ label: '评论', value: comments })
          const plainContent = d.content ? stripHtml(d.content) : d.excerpt ? stripHtml(d.excerpt) : undefined
          const cover = normalizeCover(d.thumbnail)
          const publishedAt = formatUnixDate(d.created_time)
          return {
            site: 'zhihu',
            siteLabel: '知乎',
            badge: '知乎回答',
            canonicalUrl: target.rawUrl,
            canonicalKey: target.dedupeKey,
            title: normalizeSingleLine(title, 140),
            ...(d.author?.name ? { author: normalizeSingleLine(d.author.name, 60) } : {}),
            ...(publishedAt ? { publishedAt } : {}),
            metrics,
            ...(plainContent ? { abstract: clipText(plainContent, 1200), summaryContext: clipText(plainContent, 8000) } : {}),
            ...(cover ?? {}),
          }
        }
      } catch {
        // 解析失败走页面 OG 降级
      }
    }
  } else if (target.kind === 'article') {
    const apiUrl = `https://zhuanlan.zhihu.com/api/articles/${encodeURIComponent(target.articleId)}`
    const res = await fetchSafeText(apiUrl, {
      timeoutMs: apiTimeout,
      maxBytes: 256 * 1024,
      allowHttp: false,
      headers: baseHeaders,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (res.ok && !res.truncated && res.contentType.includes('json')) {
      try {
        const d = JSON.parse(res.text) as ZhihuArticleApi
        if (d.title?.trim()) {
          const metrics: MetricItem[] = []
          const votes = formatZhCount(d.voteup_count)
          const comments = formatZhCount(d.comment_count)
          if (votes) metrics.push({ label: '赞同', value: votes })
          if (comments) metrics.push({ label: '评论', value: comments })
          const plainContent = d.content ? stripHtml(d.content) : d.excerpt ? stripHtml(d.excerpt) : undefined
          const cover = normalizeCover(d.image_url ?? d.title_image)
          const publishedAt = formatUnixDate(d.created)
          return {
            site: 'zhihu',
            siteLabel: '知乎',
            badge: '知乎专栏',
            canonicalUrl: target.rawUrl,
            canonicalKey: target.dedupeKey,
            title: normalizeSingleLine(d.title, 140),
            ...(d.author?.name ? { author: normalizeSingleLine(d.author.name, 60) } : {}),
            ...(publishedAt ? { publishedAt } : {}),
            metrics,
            ...(plainContent ? { abstract: clipText(plainContent, 1200), summaryContext: clipText(plainContent, 8000) } : {}),
            ...(cover ?? {}),
          }
        }
      } catch {
        // 降级
      }
    }
  } else if (target.kind === 'question') {
    const apiUrl = `https://www.zhihu.com/api/v4/questions/${encodeURIComponent(target.questionId)}?include=detail,excerpt,answer_count,follower_count,visit_count`
    const res = await fetchSafeText(apiUrl, {
      timeoutMs: apiTimeout,
      maxBytes: 256 * 1024,
      allowHttp: false,
      headers: baseHeaders,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (res.ok && !res.truncated && res.contentType.includes('json')) {
      try {
        const d = JSON.parse(res.text) as ZhihuQuestionApi
        if (d.title?.trim()) {
          const metrics: MetricItem[] = []
          const answers = formatZhCount(d.answer_count)
          const followers = formatZhCount(d.follower_count)
          const visits = formatZhCount(d.visit_count)
          if (answers) metrics.push({ label: '回答', value: answers })
          if (followers) metrics.push({ label: '关注', value: followers })
          if (visits) metrics.push({ label: '浏览', value: visits })
          const plainContent = d.detail ? stripHtml(d.detail) : d.excerpt ? stripHtml(d.excerpt) : undefined
          const publishedAt = formatUnixDate(d.created)
          return {
            site: 'zhihu',
            siteLabel: '知乎',
            badge: '知乎问题',
            canonicalUrl: target.rawUrl,
            canonicalKey: target.dedupeKey,
            title: normalizeSingleLine(d.title, 140),
            ...(publishedAt ? { publishedAt } : {}),
            metrics,
            ...(plainContent ? { abstract: clipText(plainContent, 1200), summaryContext: clipText(plainContent, 4000) } : {}),
          }
        }
      } catch {
        // 降级
      }
    }
  }

  // 2) 降级抓取页面 HTML 提取 OG Meta
  const fallbackTimeout = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, 6000)
  if (fallbackTimeout <= 0) throw new ParseError('blocked', '知乎触发访问限制且剩余时间不足')

  const htmlRes = await fetchSafeText(target.rawUrl, {
    timeoutMs: fallbackTimeout,
    maxBytes: 128 * 1024,
    allowHttp: false,
    headers: {
      accept: 'text/html,application/xhtml+xml',
      referer: 'https://www.zhihu.com/',
      ...(options.config.zhihu_cookie ? { cookie: options.config.zhihu_cookie } : {}),
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (!htmlRes.ok) {
    throw new ParseError(htmlRes.status === 404 ? 'not_found' : 'blocked', `知乎触发访问限制（HTTP ${htmlRes.status}）`)
  }

  const meta = extractPageMeta(htmlRes.text)
  const cleanedTitle = meta.title?.replace(/\s*[-–—]\s*知乎\s*$/, '').trim()
  if (isZhihuBlockPage(cleanedTitle, htmlRes.url)) {
    throw new ParseError('blocked', '知乎触发访问限制，未能抓取内容（可在面板选填知乎 Cookie 提升成功率）')
  }

  const badge = target.kind === 'article' ? '知乎专栏' : target.kind === 'answer' ? '知乎回答' : '知乎问题'
  const cover = normalizeCover(meta.image)
  return {
    site: 'zhihu',
    siteLabel: '知乎',
    badge,
    canonicalUrl: target.rawUrl,
    canonicalKey: target.dedupeKey,
    title: normalizeSingleLine(cleanedTitle!, 140),
    ...(meta.author ? { author: normalizeSingleLine(meta.author, 60) } : {}),
    metrics: [],
    ...(meta.description ? { abstract: clipText(meta.description, 1200), summaryContext: clipText(meta.description, 3000) } : {}),
    ...(cover ?? {}),
    degraded: true,
  }
}
