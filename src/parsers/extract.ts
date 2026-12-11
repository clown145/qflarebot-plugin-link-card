import type { Config, SiteKind } from '../config.js'
import type { ExtractedTarget } from './types.js'

/**
 * 清单预筛正则 1（大小写不敏感 `/i`）：仅匹配四大站 URL 与裸 arXiv 编号。
 */
export const URL_TRIGGER_REGEX_PATTERN =
  '(?:https?:\\/\\/(?:(?:www\\.|m\\.)?bilibili\\.com\\/(?:[a-z]{2}(?:-[A-Za-z]{2,4})?\\/)?video\\/(?:BV[0-9A-Za-z]{10}|av\\d+)|(?:b23\\.tv|bili2233\\.cn|acg\\.tv)\\/[0-9A-Za-z_-]+|(?:www\\.)?github\\.com\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+|(?:www\\.)?arxiv\\.org\\/(?:abs|pdf|html)\\/[A-Za-z0-9._\\/-]+|(?:(?:www\\.|m\\.)?zhihu\\.com\\/(?:question\\/\\d+|p\\/\\d+)|zhuanlan\\.zhihu\\.com\\/p\\/\\d+))|\\barXiv:\\s*(?:\\d{4}\\.\\d{4,5}|[a-z-]+(?:\\.[A-Za-z-]+)?\\/\\d{7})(?:v\\d+)?\\b)'

/**
 * 清单预筛正则 2（大小写敏感，无 `/i`）：严格匹配 Base58 裸 BV 号，
 * 避免 `/i` 破坏 Base58 排除集，也避免误命中其他域名路径里的 `/BV1...`。
 */
export const BARE_BV_REGEX_PATTERN = '(?<![0-9A-Za-z_/-])BV1[1-9A-HJ-NP-Za-km-z]{9}(?![0-9A-Za-z_-])'

/** GitHub 顶级非仓库路径黑名单 */
const GITHUB_RESERVED_OWNERS = new Set([
  'about',
  'account',
  'apps',
  'blog',
  'codespaces',
  'collections',
  'contact',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'gist',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'organizations',
  'orgs',
  'packages',
  'pricing',
  'pulls',
  'readme',
  'search',
  'security',
  'sessions',
  'settings',
  'signup',
  'site',
  'sponsors',
  'team',
  'topics',
  'trending',
  'users',
])

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/

function stripTrailingPunctuation(raw: string): string {
  let out = raw.trim()
  while (out.length > 0) {
    const last = out[out.length - 1]!
    if (/[.,;:!?'"，。；：！？、》」】）\]>}]/.test(last)) {
      out = out.slice(0, -1)
      continue
    }
    if (last === ')') {
      const opens = (out.match(/\(/g) ?? []).length
      const closes = (out.match(/\)/g) ?? []).length
      if (closes > opens) {
        out = out.slice(0, -1)
        continue
      }
    }
    break
  }
  return out
}

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

function parseUrlTarget(rawToken: string): ExtractedTarget | null {
  const cleaned = stripTrailingPunctuation(rawToken)
  // 在 WHATWG new URL 折叠 `..` / `%2e%2e` 之前先拦截路径穿越段
  const rawPathPart = cleaned.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/)[0] ?? ''
  if (rawPathPart.split('/').some((seg) => {
    const dec = safeDecodeSegment(seg)
    return dec === '.' || dec === '..'
  })) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(cleaned)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null

  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname

  // 1. B 站视频与短链（含带语言前缀路径 /zh-Hans/video/... 及 b23.tv / bili2233.cn / acg.tv 短链）
  if (host === 'bilibili.com' || host === 'www.bilibili.com' || host === 'm.bilibili.com') {
    const bvMatch = /^(?:\/[a-z]{2}(?:-[A-Za-z]{2,4})?)?\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/i.exec(path)
    if (bvMatch) {
      const bvid = `BV${bvMatch[1]!.slice(2)}`
      return {
        site: 'bilibili',
        kind: 'video',
        bvid,
        rawUrl: `https://www.bilibili.com/video/${bvid}`,
        dedupeKey: `bilibili:${bvid}`,
      }
    }
    const avMatch = /^(?:\/[a-z]{2}(?:-[A-Za-z]{2,4})?)?\/video\/av(\d+)(?:\/|$)/i.exec(path)
    if (avMatch) {
      const aid = avMatch[1]!
      return {
        site: 'bilibili',
        kind: 'video',
        aid,
        rawUrl: `https://www.bilibili.com/video/av${aid}`,
        dedupeKey: `bilibili:av${aid}`,
      }
    }
    return null
  }
  if (host === 'b23.tv' || host === 'bili2233.cn' || host === 'acg.tv') {
    const shortMatch = /^\/([0-9A-Za-z_-]{4,32})(?:\/|$)/.exec(path)
    if (shortMatch) {
      return {
        site: 'bilibili',
        kind: 'short',
        rawUrl: `https://${host}/${shortMatch[1]!}`,
        dedupeKey: `bilibili:short:${host}:${shortMatch[1]!}`,
      }
    }
    return null
  }

  // 2. GitHub（仓库 / Issue / PR / Release）
  if (host === 'github.com' || host === 'www.github.com') {
    const segs = path.split('/').filter(Boolean)
    if (segs.length < 2) return null
    const owner = segs[0]!
    let repo = segs[1]!
    if (repo.endsWith('.git')) repo = repo.slice(0, -4)
    if (!GITHUB_OWNER_RE.test(owner) || !GITHUB_REPO_RE.test(repo) || repo === '.' || repo === '..') return null
    if (GITHUB_RESERVED_OWNERS.has(owner.toLowerCase())) return null

    const ownerLower = owner.toLowerCase()
    const repoLower = repo.toLowerCase()

    if ((segs[2] === 'issues' || segs[2] === 'pull') && segs[3] && /^\d+$/.test(segs[3])) {
      const num = Number(segs[3])
      const kind = segs[2] === 'pull' ? 'pull' : 'issue'
      return {
        site: 'github',
        kind,
        owner,
        repo,
        number: num,
        rawUrl: `https://github.com/${owner}/${repo}/${segs[2]}/${num}`,
        dedupeKey: `github:${ownerLower}/${repoLower}#${num}`,
      }
    }
    if (segs[2] === 'releases' && segs[3] === 'tag' && segs[4]) {
      const tagSegs = segs.slice(4).map(safeDecodeSegment).filter(Boolean)
      if (tagSegs.length === 0 || tagSegs.some((s) => s === '.' || s === '..')) return null
      const tag = tagSegs.join('/')
      const encodedTag = tagSegs.map((s) => encodeURIComponent(s)).join('/')
      return {
        site: 'github',
        kind: 'release',
        owner,
        repo,
        tag,
        rawUrl: `https://github.com/${owner}/${repo}/releases/tag/${encodedTag}`,
        dedupeKey: `github:${ownerLower}/${repoLower}@${tag}`,
      }
    }

    if (segs.length === 2 || segs[2] === 'tree' || segs[2] === 'blob' || segs[2] === 'releases' || segs[2] === 'wiki') {
      return {
        site: 'github',
        kind: 'repo',
        owner,
        repo,
        rawUrl: `https://github.com/${owner}/${repo}`,
        dedupeKey: `github:${ownerLower}/${repoLower}`,
      }
    }
    return null
  }

  // 3. arXiv
  if (host === 'arxiv.org' || host === 'www.arxiv.org') {
    const m = /^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Za-z-]+)?\/\d{7}(?:v\d+)?)(?:\.pdf)?(?:\/|$)/i.exec(
      path,
    )
    if (m) {
      const arxivId = m[1]!
      return {
        site: 'arxiv',
        kind: 'paper',
        arxivId,
        rawUrl: `https://arxiv.org/abs/${arxivId}`,
        dedupeKey: `arxiv:${arxivId.toLowerCase()}`,
      }
    }
    return null
  }

  // 4. 知乎（回答 / 问题 / 专栏文章）
  if (host === 'zhihu.com' || host === 'www.zhihu.com' || host === 'm.zhihu.com') {
    const ans = /^\/question\/(\d+)\/answer\/(\d+)(?:\/|$)/.exec(path)
    if (ans) {
      return {
        site: 'zhihu',
        kind: 'answer',
        questionId: ans[1]!,
        answerId: ans[2]!,
        rawUrl: `https://www.zhihu.com/question/${ans[1]!}/answer/${ans[2]!}`,
        dedupeKey: `zhihu:answer:${ans[2]!}`,
      }
    }
    const q = /^\/question\/(\d+)(?:\/|$)/.exec(path)
    if (q) {
      return {
        site: 'zhihu',
        kind: 'question',
        questionId: q[1]!,
        rawUrl: `https://www.zhihu.com/question/${q[1]!}`,
        dedupeKey: `zhihu:question:${q[1]!}`,
      }
    }
    const p = /^\/p\/(\d+)(?:\/|$)/.exec(path)
    if (p) {
      return {
        site: 'zhihu',
        kind: 'article',
        articleId: p[1]!,
        rawUrl: `https://zhuanlan.zhihu.com/p/${p[1]!}`,
        dedupeKey: `zhihu:article:${p[1]!}`,
      }
    }
    return null
  }
  if (host === 'zhuanlan.zhihu.com') {
    const p = /^\/p\/(\d+)(?:\/|$)/.exec(path)
    if (p) {
      return {
        site: 'zhihu',
        kind: 'article',
        articleId: p[1]!,
        rawUrl: `https://zhuanlan.zhihu.com/p/${p[1]!}`,
        dedupeKey: `zhihu:article:${p[1]!}`,
      }
    }
    return null
  }

  return null
}

interface PositionedTarget {
  index: number
  target: ExtractedTarget
}

/**
 * 从消息文本中按出现顺序提取受支持的链接目标，去重并按站点开关与条数上限截断。
 */
export function extractTargets(
  text: string,
  config: Pick<Config, 'enabled_sites' | 'parse_bare_bv' | 'parse_bare_arxiv' | 'max_links_per_message'>,
  options: { limit?: number; ignoreSiteToggle?: boolean } = {},
): ExtractedTarget[] {
  if (!text) return []
  const enabled = new Set<SiteKind>(config.enabled_sites)
  const allowSite = (site: SiteKind) => Boolean(options.ignoreSiteToggle) || enabled.has(site)
  const limit = Math.max(1, options.limit ?? config.max_links_per_message)

  const found: PositionedTarget[] = []
  const urlSpans: Array<[number, number]> = []

  // 1) 扫描完整 URL（在空白、常见定界符、全角中文标点与汉字处自然截断，兼容中文群聊无空格粘贴习惯）
  const urlRe = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi
  let m: RegExpExecArray | null
  while ((m = urlRe.exec(text)) !== null) {
    const raw = m[0]
    urlSpans.push([m.index, m.index + raw.length])
    const target = parseUrlTarget(raw)
    if (target && allowSite(target.site)) {
      found.push({ index: m.index, target })
    }
  }

  const insideUrl = (pos: number) => urlSpans.some(([start, end]) => pos >= start && pos < end)

  // 2) 扫描裸 BV 号（仅 Base58 字符集，降低随机串误判）
  if (config.parse_bare_bv && allowSite('bilibili')) {
    const bvRe = new RegExp(BARE_BV_REGEX_PATTERN, 'g')
    while ((m = bvRe.exec(text)) !== null) {
      if (insideUrl(m.index)) continue
      const bvid = m[0]
      found.push({
        index: m.index,
        target: {
          site: 'bilibili',
          kind: 'video',
          bvid,
          rawUrl: `https://www.bilibili.com/video/${bvid}`,
          dedupeKey: `bilibili:${bvid}`,
        },
      })
    }
  }

  // 3) 扫描裸 arXiv 编号（兼容新编号 arXiv:2401.12345 与旧编号 arXiv:hep-th/9901001）
  if (config.parse_bare_arxiv && allowSite('arxiv')) {
    const arxivRe = /\barXiv:\s*(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Za-z-]+)?\/\d{7}(?:v\d+)?)\b/gi
    while ((m = arxivRe.exec(text)) !== null) {
      if (insideUrl(m.index)) continue
      const arxivId = m[1]!
      found.push({
        index: m.index,
        target: {
          site: 'arxiv',
          kind: 'paper',
          arxivId,
          rawUrl: `https://arxiv.org/abs/${arxivId}`,
          dedupeKey: `arxiv:${arxivId.toLowerCase()}`,
        },
      })
    }
  }

  found.sort((a, b) => a.index - b.index)

  const seen = new Set<string>()
  const result: ExtractedTarget[] = []
  for (const item of found) {
    if (seen.has(item.target.dedupeKey)) continue
    seen.add(item.target.dedupeKey)
    result.push(item.target)
    if (result.length >= limit) break
  }
  return result
}
