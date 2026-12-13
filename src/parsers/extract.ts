import type { Config, SiteKind } from '../config.js'
import { GITHUB_RESERVED_OWNERS, WIKI_LANG_PATTERN } from './shared.js'
import type { ExtractedTarget } from './types.js'

/**
 * 清单预筛正则（大小写不敏感 `/i`）：精准匹配 14 大受支持平台 URL 与裸 arXiv 编号，
 * 普通聊天与通用网页消息不命中正则、零加载插件。
 */
export const URL_TRIGGER_REGEX_PATTERN =
  `(?:https?:\\/\\/(?:(?:www\\.)?github\\.com\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+|(?:www\\.)?arxiv\\.org\\/(?:abs|pdf|html)\\/[A-Za-z0-9._\\/-]+|(?:(?:www\\.|mobile\\.)?(?:x|twitter)\\.com|(?:www\\.)?(?:fxtwitter|vxtwitter|fixupx|fixvx)\\.com)\\/(?:i\\/web|[A-Za-z0-9_]+)\\/status\\/\\d+|(?:(?:www\\.|m\\.)?youtube\\.com\\/(?:watch\\?[^\\s]*v=[A-Za-z0-9_-]{11}|(?:shorts|live)\\/[A-Za-z0-9_-]{11})|youtu\\.be\\/[A-Za-z0-9_-]{11})|(?:www\\.)?huggingface\\.co\\/(?:(?:datasets|spaces)\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+|papers\\/\\d{4}\\.\\d{4,5}|[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)|news\\.ycombinator\\.com\\/item\\?[^\\s]*id=\\d+|${WIKI_LANG_PATTERN}(?:\\.m)?\\.wikipedia\\.org\\/wiki\\/[^\\s#?]+|(?:www\\.)?bsky\\.app\\/profile\\/[^\\s\\/]+\\/post\\/[A-Za-z0-9]+|(?:(?:www\\.)?(?:bgm|bangumi)\\.tv|(?:www\\.)?chii\\.in)\\/subject\\/\\d+|open\\.spotify\\.com\\/(?:intl-[a-z-]+\\/)?(?:track|album|playlist|episode|show|artist)\\/[A-Za-z0-9]{16,32}|(?:www\\.)?npmjs\\.com\\/package\\/(?:@[A-Za-z0-9._-]+\\/)?[A-Za-z0-9._-]+|(?:www\\.)?pypi\\.org\\/project\\/[A-Za-z0-9._-]+|(?:www\\.)?crates\\.io\\/crates\\/[A-Za-z0-9_-]+|(?:www\\.)?gitlab\\.com\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)|\\barXiv:\\s*(?:\\d{4}\\.\\d{4,5}|[a-z-]+(?:\\.[A-Za-z-]+)?\\/\\d{7})(?:v\\d+)?\\b)`

/** GitLab 顶级非仓库保留路径 */
const GITLAB_RESERVED_ROOTS = new Set([
  '-', 'admin', 'api', 'assets', 'dashboard', 'explore', 'groups', 'help',
  'import', 'oauth', 'profile', 'projects', 'search', 'snippets', 'uploads', 'users',
])

const BANGUMI_HOSTS = new Set(['bgm.tv', 'www.bgm.tv', 'bangumi.tv', 'www.bangumi.tv', 'chii.in', 'www.chii.in'])
const NPM_PKG_SEG_RE = /^[a-z0-9][a-z0-9._-]{0,100}$/i
const PYPI_PKG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,100}[A-Za-z0-9])?$/
const CRATE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const GITLAB_SEG_RE = /^[A-Za-z0-9_.-]{1,100}$/

/** Hugging Face 顶级非模型路径黑名单 */
const HF_RESERVED_OWNERS = new Set([
  'blog', 'chat', 'collections', 'datasets', 'docs', 'enterprise', 'inference',
  'join', 'login', 'logout', 'models', 'new', 'organizations', 'papers',
  'posts', 'pricing', 'search', 'settings', 'spaces', 'tasks', 'welcome',
])

const TWITTER_HOSTS = new Set([
  'x.com', 'www.x.com', 'mobile.x.com',
  'twitter.com', 'www.twitter.com', 'mobile.twitter.com',
  'fxtwitter.com', 'www.fxtwitter.com',
  'vxtwitter.com', 'www.vxtwitter.com',
  'fixupx.com', 'www.fixupx.com',
  'fixvx.com', 'www.fixvx.com',
])

const WIKI_SKIP_PREFIXES = [
  'special:', 'file:', 'category:', 'talk:', 'user:', 'user_talk:',
  'wikipedia:', 'help:', 'template:', 'portal:', 'module:', 'draft:',
  '特殊:', '文件:', '分类:', '讨论:', '用户:', '维基百科:', '帮助:', '模板:',
]

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/
const HF_SEG_RE = /^[A-Za-z0-9_.-]{1,100}$/
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/
const WIKI_HOST_RE = new RegExp(`^(${WIKI_LANG_PATTERN})(?:\\.m)?\\.wikipedia\\.org$`)

const WIKI_URL_CHAR = `[^\\s<>()[\\]{}"，。；：！？、（）【】《》「」『』]`
const ASCII_URL_CHAR = `[^\\s<>()[\\]{}"'\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]`
const URL_EXTRACT_RE = new RegExp(
  `https?:\\/\\/(?:${WIKI_LANG_PATTERN}(?:\\.m)?\\.wikipedia\\.org\\/wiki\\/(?:${WIKI_URL_CHAR}+|\\(${WIKI_URL_CHAR}*\\))+|${ASCII_URL_CHAR}+(?:\\(${ASCII_URL_CHAR}*\\)${ASCII_URL_CHAR}*)*)`,
  'gi',
)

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

/** 检测单次或双重百分号编码（如 `%2F..%2F`、`%252e%252e`、`%5c..%5c`）构成的路径穿越段 */
function hasPathTraversal(rawPathPart: string): boolean {
  for (const seg of rawPathPart.split(/[\\/]/)) {
    const dec1 = safeDecodeSegment(seg)
    const dec2 = safeDecodeSegment(dec1)
    for (const candidate of [seg, dec1, dec2]) {
      if (candidate.split(/[\\/]/).some((part) => part === '.' || part === '..')) {
        return true
      }
    }
  }
  return false
}

function parseUrlTarget(rawToken: string): ExtractedTarget | null {
  const cleaned = stripTrailingPunctuation(rawToken)
  // 禁止原始反斜杠：WHATWG URL 会把 http(s) URL 中的 `\` 视为 authority/路径分隔符并归一为 `/`
  if (cleaned.includes('\\')) {
    return null
  }
  // 在 WHATWG new URL 折叠 `..` / `%2e%2e` / `%2f..%2f` 之前先拦截一切单/双重编码路径穿越段
  const rawPathPart = cleaned.replace(/^https?:\/\/[^/?#\\]*/i, '').split(/[?#]/)[0] ?? ''
  if (hasPathTraversal(rawPathPart)) {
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

  // 1. GitHub（仓库 / Issue / PR / Release）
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

    if ((segs[2] === 'issues' || segs[2] === 'pull') && segs[3] && /^[1-9]\d{0,9}$/.test(segs[3])) {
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
      const tagSegs: string[] = []
      for (const rawSeg of segs.slice(4)) {
        const dec = safeDecodeSegment(rawSeg)
        if (dec.includes('\\')) return null
        const parts = dec.split('/')
        if (parts.some((p) => !p || p === '.' || p === '..')) return null
        tagSegs.push(...parts)
      }
      if (tagSegs.length === 0) return null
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
    if (segs.length === 2 || segs[2] === 'tree' || segs[2] === 'blob' || (segs[2] === 'releases' && segs.length === 3) || segs[2] === 'wiki') {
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

  // 2. arXiv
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

  // 3. X / Twitter
  if (TWITTER_HOSTS.has(host)) {
    const m = /^\/([A-Za-z0-9_]{1,32})\/status\/(\d{1,25})(?:\/|$)/i.exec(path)
    if (m) {
      const user = m[1]!
      const tweetId = m[2]!
      return {
        site: 'twitter',
        kind: 'tweet',
        user,
        tweetId,
        rawUrl: `https://x.com/${user}/status/${tweetId}`,
        dedupeKey: `twitter:${tweetId}`,
      }
    }
    const webM = /^\/i\/(?:web\/)?status\/(\d{1,25})(?:\/|$)/i.exec(path)
    if (webM) {
      const tweetId = webM[1]!
      return {
        site: 'twitter',
        kind: 'tweet',
        user: 'i',
        tweetId,
        rawUrl: `https://x.com/i/status/${tweetId}`,
        dedupeKey: `twitter:${tweetId}`,
      }
    }
    return null
  }

  // 4. YouTube
  if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
    if (path === '/watch') {
      const v = parsed.searchParams.get('v') ?? ''
      if (YOUTUBE_ID_RE.test(v)) {
        return {
          site: 'youtube',
          kind: 'video',
          videoId: v,
          rawUrl: `https://www.youtube.com/watch?v=${v}`,
          dedupeKey: `youtube:${v}`,
        }
      }
      return null
    }
    const subM = /^\/(shorts|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(path)
    if (subM) {
      const kind = subM[1] === 'shorts' ? 'short' : 'live'
      const videoId = subM[2]!
      return {
        site: 'youtube',
        kind,
        videoId,
        rawUrl: kind === 'short' ? `https://www.youtube.com/shorts/${videoId}` : `https://www.youtube.com/watch?v=${videoId}`,
        dedupeKey: `youtube:${videoId}`,
      }
    }
    return null
  }
  if (host === 'youtu.be') {
    const m = /^\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(path)
    if (m) {
      const videoId = m[1]!
      return {
        site: 'youtube',
        kind: 'video',
        videoId,
        rawUrl: `https://www.youtube.com/watch?v=${videoId}`,
        dedupeKey: `youtube:${videoId}`,
      }
    }
    return null
  }

  // 5. Hugging Face（Model / Dataset / Space / Paper）
  if (host === 'huggingface.co' || host === 'www.huggingface.co') {
    const segs = path.split('/').filter(Boolean)
    if (segs[0] === 'papers' && segs[1] && /^\d{4}\.\d{4,5}$/.test(segs[1])) {
      const paperId = segs[1]
      return {
        site: 'huggingface',
        kind: 'paper',
        paperId,
        rawUrl: `https://huggingface.co/papers/${paperId}`,
        dedupeKey: `hf:paper:${paperId}`,
      }
    }
    if ((segs[0] === 'datasets' || segs[0] === 'spaces') && segs.length >= 3) {
      const kind = segs[0] === 'datasets' ? 'dataset' : 'space'
      const owner = segs[1]!
      const repo = segs[2]!
      if (!HF_SEG_RE.test(owner) || !HF_SEG_RE.test(repo)) return null
      if (segs.length === 3 || segs[3] === 'tree' || segs[3] === 'blob') {
        return {
          site: 'huggingface',
          kind,
          owner,
          repo,
          rawUrl: `https://huggingface.co/${segs[0]}/${owner}/${repo}`,
          dedupeKey: `hf:${kind}:${owner.toLowerCase()}/${repo.toLowerCase()}`,
        }
      }
      return null
    }
    if (segs.length >= 2) {
      const owner = segs[0]!
      const repo = segs[1]!
      if (HF_RESERVED_OWNERS.has(owner.toLowerCase())) return null
      if (!HF_SEG_RE.test(owner) || !HF_SEG_RE.test(repo)) return null
      // 避免命中模型子设置页等，允许主页、/tree/*、/blob/*
      if (segs.length === 2 || segs[2] === 'tree' || segs[2] === 'blob') {
        return {
          site: 'huggingface',
          kind: 'model',
          owner,
          repo,
          rawUrl: `https://huggingface.co/${owner}/${repo}`,
          dedupeKey: `hf:model:${owner.toLowerCase()}/${repo.toLowerCase()}`,
        }
      }
    }
    return null
  }

  // 6. Hacker News
  if (host === 'news.ycombinator.com' && path === '/item') {
    const id = parsed.searchParams.get('id') ?? ''
    if (/^\d{1,12}$/.test(id)) {
      return {
        site: 'hackernews',
        kind: 'item',
        itemId: id,
        rawUrl: `https://news.ycombinator.com/item?id=${id}`,
        dedupeKey: `hackernews:${id}`,
      }
    }
    return null
  }

  // 7. Wikipedia
  const wikiHostMatch = WIKI_HOST_RE.exec(host)
  if (wikiHostMatch && path.startsWith('/wiki/')) {
    const lang = wikiHostMatch[1]!
    if (lang === 'www') return null
    const rawTitle = path.slice('/wiki/'.length).replace(/\/+$/, '')
    if (!rawTitle) return null
    const decodedTitle = safeDecodeSegment(rawTitle).trim()
    if (!decodedTitle || decodedTitle.split('/').some((seg) => seg === '.' || seg === '..')) return null
    const lowerTitle = decodedTitle.toLowerCase()
    if (WIKI_SKIP_PREFIXES.some((prefix) => lowerTitle.startsWith(prefix))) return null
    const encodedPath = decodedTitle
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    return {
      site: 'wikipedia',
      kind: 'article',
      lang,
      title: decodedTitle,
      rawUrl: `https://${lang}.wikipedia.org/wiki/${encodedPath}`,
      dedupeKey: `wikipedia:${lang}:${lowerTitle.replace(/_/g, ' ')}`,
    }
  }

  // 8. Bluesky
  if (host === 'bsky.app' || host === 'www.bsky.app') {
    const m = /^\/profile\/([^/]+)\/post\/([A-Za-z0-9]{4,32})(?:\/|$)/.exec(path)
    if (m) {
      const actor = safeDecodeSegment(m[1]!).trim()
      const rkey = m[2]!
      if (!actor || !/^(?:did:[a-z]+:[A-Za-z0-9._:%-]+|[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/.test(actor)) return null
      return {
        site: 'bluesky',
        kind: 'post',
        actor,
        rkey,
        rawUrl: `https://bsky.app/profile/${encodeURIComponent(actor)}/post/${rkey}`,
        dedupeKey: `bluesky:${actor.toLowerCase()}:${rkey}`,
      }
    }
    return null
  }

  // 9. Bangumi 番组计划
  if (BANGUMI_HOSTS.has(host)) {
    const m = /^\/subject\/([1-9]\d{0,9})(?:\/|$)/.exec(path)
    if (m) {
      const subjectId = m[1]!
      return {
        site: 'bangumi',
        kind: 'subject',
        subjectId,
        rawUrl: `https://bgm.tv/subject/${subjectId}`,
        dedupeKey: `bangumi:subject:${subjectId}`,
      }
    }
    return null
  }

  // 10. Spotify
  if (host === 'open.spotify.com') {
    const m = /^\/(?:intl-[a-z-]+\/)?(track|album|playlist|episode|show|artist)\/([A-Za-z0-9]{16,32})(?:\/|$)/i.exec(path)
    if (m) {
      const kind = m[1]!.toLowerCase() as 'track' | 'album' | 'playlist' | 'episode' | 'show' | 'artist'
      const spotifyId = m[2]!
      return {
        site: 'spotify',
        kind,
        spotifyId,
        rawUrl: `https://open.spotify.com/${kind}/${spotifyId}`,
        dedupeKey: `spotify:${kind}:${spotifyId}`,
      }
    }
    return null
  }

  // 11. npm（兼容普通包与 @scope/pkg）
  if (host === 'npmjs.com' || host === 'www.npmjs.com') {
    const segs = path.split('/').filter(Boolean)
    if (segs[0] === 'package' && segs[1]) {
      const s1 = safeDecodeSegment(segs[1])
      if (s1.startsWith('@') && segs[2]) {
        const scope = s1.slice(1)
        const name = safeDecodeSegment(segs[2])
        if (NPM_PKG_SEG_RE.test(scope) && NPM_PKG_SEG_RE.test(name)) {
          const pkg = `@${scope}/${name}`
          return {
            site: 'npm',
            kind: 'package',
            pkg,
            rawUrl: `https://www.npmjs.com/package/${pkg}`,
            dedupeKey: `npm:${pkg.toLowerCase()}`,
          }
        }
      } else if (!s1.startsWith('@') && NPM_PKG_SEG_RE.test(s1)) {
        return {
          site: 'npm',
          kind: 'package',
          pkg: s1,
          rawUrl: `https://www.npmjs.com/package/${encodeURIComponent(s1)}`,
          dedupeKey: `npm:${s1.toLowerCase()}`,
        }
      }
    }
    return null
  }

  // 12. PyPI
  if (host === 'pypi.org' || host === 'www.pypi.org') {
    const m = /^\/project\/([^/]+)(?:\/|$)/.exec(path)
    if (m) {
      const pkg = safeDecodeSegment(m[1]!).trim()
      if (PYPI_PKG_RE.test(pkg)) {
        return {
          site: 'pypi',
          kind: 'package',
          pkg,
          rawUrl: `https://pypi.org/project/${encodeURIComponent(pkg)}/`,
          dedupeKey: `pypi:${pkg.toLowerCase()}`,
        }
      }
    }
    return null
  }

  // 13. crates.io
  if (host === 'crates.io' || host === 'www.crates.io') {
    const m = /^\/crates\/([^/]+)(?:\/|$)/.exec(path)
    if (m) {
      const name = safeDecodeSegment(m[1]!).trim()
      if (CRATE_NAME_RE.test(name)) {
        return {
          site: 'crates',
          kind: 'crate',
          name,
          rawUrl: `https://crates.io/crates/${encodeURIComponent(name)}`,
          dedupeKey: `crates:${name.toLowerCase()}`,
        }
      }
    }
    return null
  }

  // 14. GitLab（支持多级子组仓库、/-/issues/:iid、/-/merge_requests/:iid）
  if (host === 'gitlab.com' || host === 'www.gitlab.com') {
    const segs = path.split('/').filter(Boolean)
    if (segs.length < 2 || GITLAB_RESERVED_ROOTS.has(segs[0]!.toLowerCase())) return null
    const dashIdx = segs.indexOf('-')
    const rawProjectSegs = dashIdx === -1 ? segs : segs.slice(0, dashIdx)
    if (rawProjectSegs.length < 2 || rawProjectSegs.length > 5) return null
    const projectSegs = rawProjectSegs.map((s, idx) =>
      idx === rawProjectSegs.length - 1 && s.endsWith('.git') ? s.slice(0, -4) : s,
    )
    if (projectSegs.some((s) => !GITLAB_SEG_RE.test(s) || s === '.' || s === '..')) return null
    const projectPath = projectSegs.join('/')
    const lowerPath = projectPath.toLowerCase()

    if (dashIdx !== -1) {
      const subKind = segs[dashIdx + 1]
      const subId = segs[dashIdx + 2]
      if (subKind === 'issues' && subId && /^[1-9]\d{0,9}$/.test(subId)) {
        const iid = Number(subId)
        return {
          site: 'gitlab',
          kind: 'issue',
          projectPath,
          iid,
          rawUrl: `https://gitlab.com/${projectPath}/-/issues/${iid}`,
          dedupeKey: `gitlab:${lowerPath}#${iid}`,
        }
      }
      if (subKind === 'merge_requests' && subId && /^[1-9]\d{0,9}$/.test(subId)) {
        const iid = Number(subId)
        return {
          site: 'gitlab',
          kind: 'merge_request',
          projectPath,
          iid,
          rawUrl: `https://gitlab.com/${projectPath}/-/merge_requests/${iid}`,
          dedupeKey: `gitlab:${lowerPath}!${iid}`,
        }
      }
      if (subKind === 'tree' || subKind === 'blob' || subKind === 'releases') {
        if (subKind === 'releases' && segs.length > dashIdx + 2) return null
        return {
          site: 'gitlab',
          kind: 'project',
          projectPath,
          rawUrl: `https://gitlab.com/${projectPath}`,
          dedupeKey: `gitlab:${lowerPath}`,
        }
      }
      return null
    }

    if (segs.length === 2 || segs.length === 3) {
      return {
        site: 'gitlab',
        kind: 'project',
        projectPath,
        rawUrl: `https://gitlab.com/${projectPath}`,
        dedupeKey: `gitlab:${lowerPath}`,
      }
    }
    return null
  }

  return null
}

export interface ExtractOptions {
  /** 覆盖最大提取条数（例如 `/link sum` 仅取 1 条） */
  limit?: number
  /** 为 true 时忽略 `config.enabled_sites`（用于显式诊断） */
  ignoreEnabledSites?: boolean
}

interface PositionedMatch {
  index: number
  target: ExtractedTarget
}

/**
 * 从任意消息正文中提取受支持的 14 大站点链接与裸 arXiv 编号，按原文出现顺序去重并截断至上限。
 */
export function extractTargets(text: string, config: Config, options: ExtractOptions = {}): ExtractedTarget[] {
  if (!text) return []
  const enabled = new Set<SiteKind>(config.enabled_sites)
  const limit = Math.max(1, options.limit ?? config.max_links_per_message)
  const found: PositionedMatch[] = []
  const urlSpans: Array<[number, number]> = []

  // Wikipedia 路径允许中文/Unicode 词条名、撇号、斜杠与多组平衡括号；其余 ASCII 平台 URL 遇中文或全角标点即终止，兼容无空格粘贴
  URL_EXTRACT_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = URL_EXTRACT_RE.exec(text)) !== null) {
    urlSpans.push([m.index, m.index + m[0].length])
    const target = parseUrlTarget(m[0])
    if (target && (options.ignoreEnabledSites || enabled.has(target.site))) {
      found.push({ index: m.index, target })
    }
  }

  const insideUrl = (pos: number) => urlSpans.some(([start, end]) => pos >= start && pos < end)

  // 裸 arXiv 编号（如 arXiv:2501.12948v2 或 arXiv:hep-th/9901001）
  if (config.parse_bare_arxiv && (options.ignoreEnabledSites || enabled.has('arxiv'))) {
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
  const out: ExtractedTarget[] = []
  for (const item of found) {
    if (seen.has(item.target.dedupeKey)) continue
    seen.add(item.target.dedupeKey)
    out.push(item.target)
    if (out.length >= limit) break
  }
  return out
}
