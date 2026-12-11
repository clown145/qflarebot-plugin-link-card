import { clipText, extractPageMeta, formatDuration, formatZhCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText, resolveSafeRedirect } from '../http.js'
import {
  computeRemainingTimeout,
  ParseError,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
} from './types.js'

interface BiliViewResponse {
  code?: number
  message?: string
  data?: {
    bvid?: string
    aid?: number
    title?: string
    pic?: string
    desc?: string
    tname?: string
    tname_v2?: string
    duration?: number
    pubdate?: number
    owner?: { name?: string }
    stat?: {
      view?: number
      danmaku?: number
      like?: number
      coin?: number
      favorite?: number
      reply?: number
    }
    pages?: Array<{ page?: number; part?: string; duration?: number }>
  }
}

function upgradeHttps(url: string | undefined): string | undefined {
  if (!url) return undefined
  const trimmed = url.trim()
  if (trimmed.startsWith('//')) return `https:${trimmed}`
  if (trimmed.startsWith('http://')) return `https://${trimmed.slice(7)}`
  return trimmed.startsWith('https://') ? trimmed : undefined
}

function formatDateFromUnix(sec: number | undefined): string | undefined {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return undefined
  return new Date(sec * 1000).toISOString().slice(0, 10)
}

function extractVideoIdFromUrl(url: string): { bvid?: string; aid?: string } | null {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    if (host !== 'bilibili.com' && !host.endsWith('.bilibili.com')) return null
    const bv = /\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/i.exec(parsed.pathname)
    if (bv) return { bvid: `BV${bv[1]!.slice(2)}` }
    const av = /\/video\/av(\d+)(?:\/|$)/i.exec(parsed.pathname)
    if (av) return { aid: av[1]! }
    return null
  } catch {
    return null
  }
}

function isBilibiliInvalidPage(title: string | undefined, finalUrl: string): boolean {
  try {
    const path = new URL(finalUrl).pathname.toLowerCase()
    if (path === '/404' || path.startsWith('/404/')) return true
  } catch {
    return true
  }
  if (!title) return true
  const t = title.trim()
  return (
    t.length === 0 ||
    /^(?:哔哩哔哩|bilibili)$/i.test(t) ||
    /干杯~-bilibili/i.test(t) ||
    /^(?:视频去哪了呢|出错啦|安全验证|验证码)/i.test(t)
  )
}

const BILIBILI_API_UA = 'qflarebot-plugin-link-card/0.1'

export async function parseBilibili(
  target: Extract<ExtractedTarget, { site: 'bilibili' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  let bvid = target.kind === 'video' ? target.bvid : undefined
  let aid = target.kind === 'video' ? target.aid : undefined

  if (target.kind === 'short') {
    const redirectTimeout = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, 5000)
    if (redirectTimeout <= 0) throw new ParseError('upstream', '解析时间预算已耗尽')
    const resolved = await resolveSafeRedirect(target.rawUrl, {
      timeoutMs: redirectTimeout,
      allowHttp: false,
      headers: { 'user-agent': BILIBILI_API_UA },
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    const ids = extractVideoIdFromUrl(resolved)
    if (!ids) {
      throw new ParseError('unsupported', '该短链不是 B 站视频页面')
    }
    bvid = ids.bvid
    aid = ids.aid
  }

  const query = bvid ? `bvid=${encodeURIComponent(bvid)}` : `aid=${encodeURIComponent(aid ?? '')}`
  const apiUrl = `https://api.bilibili.com/x/web-interface/view?${query}`
  const apiTimeout = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (apiTimeout <= 0) throw new ParseError('upstream', '解析时间预算已耗尽')

  // 无 Cookie 时使用干净的非浏览器 UA（不伪造 Chrome UA/Referer），避免触发 B 站 -412 伪造浏览器风控
  const requestApi = (withCookie: boolean) => {
    const headers: Record<string, string> = withCookie
      ? {
          referer: 'https://www.bilibili.com/',
          accept: 'application/json, text/plain, */*',
          cookie: options.config.bilibili_cookie,
        }
      : {
          'user-agent': BILIBILI_API_UA,
          accept: 'application/json',
        }
    return fetchSafeText(apiUrl, {
      timeoutMs: computeRemainingTimeout(options.config.request_timeout_ms, options.deadline),
      maxBytes: 256 * 1024,
      allowHttp: false,
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
  }

  let res = await requestApi(Boolean(options.config.bilibili_cookie))
  if (options.config.bilibili_cookie && (!res.ok || !res.text.trimStart().startsWith('{'))) {
    const retryTimeout = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
    if (retryTimeout > 1000) {
      res = await requestApi(false)
    }
  }

  if (res.ok && !res.truncated) {
    try {
      const json = JSON.parse(res.text) as BiliViewResponse
      const d = json.data
      if (json.code === 0 && d?.title) {
        const videoTitle = d.title
        const resolvedBvid = d.bvid ?? bvid
        const idLabel = resolvedBvid ?? (d.aid ? `av${d.aid}` : `av${aid ?? ''}`)
        const canonicalUrl = `https://www.bilibili.com/video/${idLabel}`
        const metrics: MetricItem[] = []
        const views = formatZhCount(d.stat?.view)
        const likes = formatZhCount(d.stat?.like)
        const favs = formatZhCount(d.stat?.favorite)
        const coins = formatZhCount(d.stat?.coin)
        const duration = formatDuration(d.duration)
        if (views) metrics.push({ label: '播放', value: views })
        if (likes) metrics.push({ label: '点赞', value: likes })
        if (coins) metrics.push({ label: '投币', value: coins })
        if (favs) metrics.push({ label: '收藏', value: favs })
        if (duration) metrics.push({ label: '时长', value: duration })

        const desc = typeof d.desc === 'string' && d.desc.trim() !== '-' ? d.desc.trim() : undefined
        const pageLines = (d.pages ?? [])
          .filter((p) => p.part && p.part.trim())
          .slice(0, 12)
          .map((p, idx) => `P${p.page ?? idx + 1}: ${p.part!.trim()}`)

        const contextParts: string[] = []
        if (desc) contextParts.push(`视频简介：\n${clipText(desc, 3000)}`)
        if (pageLines.length > 1) contextParts.push(`分P目录：\n${pageLines.join('\n')}`)

        const coverUrl = upgradeHttps(d.pic)
        const publishedAt = formatDateFromUnix(d.pubdate)
        const category = d.tname?.trim() || d.tname_v2?.trim() || undefined
        return {
          site: 'bilibili',
          siteLabel: 'B站',
          badge: idLabel,
          canonicalUrl,
          canonicalKey: `bilibili:${idLabel}`,
          title: normalizeSingleLine(videoTitle, 140),
          ...(d.owner?.name ? { author: normalizeSingleLine(d.owner.name, 60) } : {}),
          ...(publishedAt ? { publishedAt } : {}),
          ...(category ? { category } : {}),
          metrics,
          ...(desc ? { abstract: clipText(desc, 1200) } : {}),
          ...(contextParts.length > 0 ? { summaryContext: contextParts.join('\n\n') } : {}),
          ...(coverUrl ? { coverUrl, coverReferer: 'https://www.bilibili.com/' } : {}),
        }
      }
      if (json.code === -404 || json.code === 62002 || json.code === 62004) {
        throw new ParseError('not_found', '该 B 站视频不存在或不可见')
      }
    } catch (err) {
      if (err instanceof ParseError) throw err
    }
  }

  // API 被风控（如 -352 / 412）或响应超限时降级抓取视频页面 OG Meta
  const fallbackTimeout = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, 6000)
  if (fallbackTimeout <= 0) throw new ParseError('blocked', 'B 站接口受限且剩余时间不足')

  const fallbackId = bvid ?? `av${aid ?? ''}`
  const pageUrl = `https://www.bilibili.com/video/${fallbackId}`
  const htmlRes = await fetchSafeText(pageUrl, {
    timeoutMs: fallbackTimeout,
    maxBytes: 128 * 1024,
    allowHttp: false,
    headers: {
      accept: 'text/html,application/xhtml+xml',
      referer: 'https://www.bilibili.com/',
      ...(options.config.bilibili_cookie ? { cookie: options.config.bilibili_cookie } : {}),
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (!htmlRes.ok) {
    throw new ParseError(htmlRes.status === 404 ? 'not_found' : 'blocked', `B 站访问受限（HTTP ${htmlRes.status}）`)
  }

  const meta = extractPageMeta(htmlRes.text)
  const rawTitle = meta.title?.replace(/_哔哩哔哩_bilibili$/i, '').trim()
  if (isBilibiliInvalidPage(rawTitle, htmlRes.url)) {
    throw new ParseError('blocked', '未能获取该 B 站视频信息（可能不存在或触发验证码风控）')
  }

  const coverUrl = upgradeHttps(meta.image)
  return {
    site: 'bilibili',
    siteLabel: 'B站',
    badge: fallbackId,
    canonicalUrl: pageUrl,
    canonicalKey: `bilibili:${fallbackId}`,
    title: normalizeSingleLine(rawTitle!, 140),
    ...(meta.author ? { author: normalizeSingleLine(meta.author, 60) } : {}),
    metrics: [],
    ...(meta.description ? { abstract: clipText(meta.description, 1000) } : {}),
    ...(coverUrl ? { coverUrl, coverReferer: 'https://www.bilibili.com/' } : {}),
    degraded: true,
  }
}
