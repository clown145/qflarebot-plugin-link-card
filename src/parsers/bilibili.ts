import { clipText, extractPageMeta, formatDuration, formatZhCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText, resolveSafeRedirect } from '../http.js'
import { assertSafePublicUrl } from '../url-safety.js'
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

const BILIBILI_API_UA = 'qflarebot-plugin-link-card/0.1'
const OFFICIAL_API_BASES = ['https://api.bilibili.com', 'https://api.biliapi.net', 'https://api.biliapi.com'] as const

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

function normalizeCustomApiBase(raw: string): string | null {
  if (!raw) return null
  try {
    const parsed = assertSafePublicUrl(raw, { allowHttp: false })
    return parsed.origin + parsed.pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function toParsedVideo(
  d: NonNullable<BiliViewResponse['data']>,
  fallbackBvid: string | undefined,
  fallbackAid: string | undefined,
): ParsedLinkData {
  const videoTitle = d.title!
  const resolvedBvid = d.bvid ?? fallbackBvid
  const idLabel = resolvedBvid ?? (d.aid ? `av${d.aid}` : `av${fallbackAid ?? ''}`)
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
      stopWhen: (url) => extractVideoIdFromUrl(url) !== null,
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
  const customBase = normalizeCustomApiBase(options.config.bilibili_api_base)

  // 优先走用户自建中转（不转发 Cookie），再依次尝试官方主域与备用域（api.biliapi.net / api.biliapi.com）
  const attempts: Array<{ base: string; withCookie: boolean }> = []
  if (customBase) {
    attempts.push({ base: customBase, withCookie: false })
  }
  for (const officialBase of OFFICIAL_API_BASES) {
    if (options.config.bilibili_cookie) {
      attempts.push({ base: officialBase, withCookie: true })
    }
    attempts.push({ base: officialBase, withCookie: false })
  }

  let saw412 = false
  for (const attempt of attempts) {
    const remaining = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, 5000)
    if (remaining < 800) break

    const headers: Record<string, string> = attempt.withCookie
      ? {
          referer: 'https://www.bilibili.com/',
          accept: 'application/json, text/plain, */*',
          cookie: options.config.bilibili_cookie,
        }
      : {
          'user-agent': BILIBILI_API_UA,
          accept: 'application/json',
        }

    let res
    try {
      res = await fetchSafeText(`${attempt.base}/x/web-interface/view?${query}`, {
        timeoutMs: remaining,
        maxBytes: 256 * 1024,
        allowHttp: false,
        headers,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
    } catch {
      continue
    }

    if (res.status === 412) {
      saw412 = true
      continue
    }
    if (!res.ok || res.truncated) continue

    try {
      const json = JSON.parse(res.text) as BiliViewResponse
      if (json.code === 0 && json.data?.title) {
        return toParsedVideo(json.data, bvid, aid)
      }
      if (json.code === -404 || json.code === 62002 || json.code === 62004) {
        throw new ParseError('not_found', '该 B 站视频不存在或不可见')
      }
      if (json.code === -412) {
        saw412 = true
      }
    } catch (err) {
      if (err instanceof ParseError) throw err
    }
  }

  // 所有 API 均被风控或不可达时，尝试降级抓取视频页面 OG Meta
  const fallbackTimeout = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, 5000)
  if (fallbackTimeout < 800) {
    throw new ParseError(
      'blocked',
      saw412
        ? 'B 站对当前 Cloudflare 节点 IP 返回 HTTP 412 风控，请在插件配置填写「B 站 API 中转地址」（bilibili_api_base）或有效 B 站 Cookie'
        : 'B 站接口受限且剩余时间不足',
    )
  }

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
    if (htmlRes.status === 404) {
      throw new ParseError('not_found', '该 B 站视频不存在或不可见')
    }
    if (htmlRes.status === 412 || saw412) {
      throw new ParseError(
        'blocked',
        'B 站对当前 Cloudflare 节点 IP 返回 HTTP 412 风控，请在插件配置填写「B 站 API 中转地址」（bilibili_api_base）或有效 B 站 Cookie',
      )
    }
    throw new ParseError('blocked', `B 站访问受限（HTTP ${htmlRes.status}）`)
  }

  const meta = extractPageMeta(htmlRes.text)
  const rawTitle = meta.title?.replace(/_哔哩哔哩_bilibili$/i, '').trim()
  if (isBilibiliInvalidPage(rawTitle, htmlRes.url)) {
    throw new ParseError(
      'blocked',
      saw412
        ? 'B 站对当前 Cloudflare 节点 IP 返回 HTTP 412 风控，请在插件配置填写「B 站 API 中转地址」（bilibili_api_base）或有效 B 站 Cookie'
        : '未能获取该 B 站视频信息（可能不存在或触发验证码风控）',
    )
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
