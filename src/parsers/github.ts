import { clipText, extractPageMeta, formatCompactCount, normalizeSingleLine, stripHtml } from '../html.js'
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

interface GithubRepoJson {
  full_name?: string
  description?: string | null
  html_url?: string
  stargazers_count?: number
  forks_count?: number
  open_issues_count?: number
  language?: string | null
  license?: { spdx_id?: string | null; name?: string | null } | null
  topics?: string[]
  default_branch?: string
  pushed_at?: string
  archived?: boolean
  owner?: { login?: string }
}

interface GithubIssueJson {
  number?: number
  title?: string
  state?: string
  state_reason?: string | null
  body?: string | null
  comments?: number
  created_at?: string
  user?: { login?: string }
  labels?: Array<{ name?: string }>
  pull_request?: { merged_at?: string | null }
  draft?: boolean
}

interface GithubReleaseJson {
  tag_name?: string
  name?: string | null
  body?: string | null
  published_at?: string
  prerelease?: boolean
  author?: { login?: string }
}

function githubApiHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'qflarebot-plugin-link-card',
  }
  if (token) {
    headers.authorization = `Bearer ${token}`
  }
  return headers
}

function tryParseJson<T>(text: string, truncated: boolean): T | null {
  if (truncated || !text) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

interface GithubRepoHtmlSignals {
  stars?: number
  forks?: number
  topics: string[]
  description?: string
  license?: string
  archived: boolean
  ownerLogin?: string
  repoName?: string
  defaultBranch?: string
}

function tryDecodeJsonString(escaped: string): string | undefined {
  try {
    const parsed = JSON.parse(`"${escaped}"`)
    return typeof parsed === 'string' ? parsed.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 从 GitHub 仓库 HTML 内嵌的 React SSR 元数据（sidebarAboutData / codeViewLayoutRoute）中提取完整字段。
 * 严格锚定 `"stargazersPath":"/<owner>/<repo>/stargazers"` 附近窗口，避免误匹配 README 正文文本。
 */
function extractGithubRepoHtmlSignals(html: string, owner: string, repo: string): GithubRepoHtmlSignals {
  const out: GithubRepoHtmlSignals = { topics: [], archived: false }
  const needle = `"stargazersPath":"/${owner}/${repo}/stargazers"`.toLowerCase()
  const anchorIdx = html.toLowerCase().indexOf(needle)
  if (anchorIdx !== -1) {
    const windowStr = html.slice(Math.max(0, anchorIdx - 1200), Math.min(html.length, anchorIdx + 1600))
    const starMatch = /"stargazerCount"\s*:\s*(\d+)/.exec(windowStr)
    const forkMatch = /"forksCount"\s*:\s*(\d+)/.exec(windowStr)
    if (starMatch?.[1]) out.stars = Number(starMatch[1])
    if (forkMatch?.[1]) out.forks = Number(forkMatch[1])

    const descMatch = /"sidebarAboutData"\s*:\s*\{\s*"description"\s*:\s*"((?:\\.|[^"\\]){1,1200})"/.exec(windowStr)
    if (descMatch?.[1]) {
      const decoded = tryDecodeJsonString(descMatch[1])
      if (decoded) out.description = decoded
    }

    const topicsBlock = /"topics"\s*:\s*\[([^\]]{1,1200})\]/.exec(windowStr)?.[1]
    if (topicsBlock) {
      const nameRe = /"name"\s*:\s*"([A-Za-z0-9._-]{1,50})"/g
      let m: RegExpExecArray | null
      while ((m = nameRe.exec(topicsBlock)) !== null) {
        if (m[1] && !out.topics.includes(m[1])) {
          out.topics.push(m[1])
          if (out.topics.length >= 5) break
        }
      }
    }

    const licenseMatch = /"license"\s*:\s*\{[^}]{0,240}"spdxId"\s*:\s*"([A-Za-z0-9._+-]{1,40})"/.exec(windowStr)
    if (licenseMatch?.[1] && licenseMatch[1] !== 'NOASSERTION') {
      out.license = licenseMatch[1]
    }
    if (/"isArchived"\s*:\s*true/.test(windowStr)) {
      out.archived = true
    }
    const ownerMatch = /"ownerLogin"\s*:\s*"([A-Za-z0-9_.-]{1,100})"/.exec(windowStr)
    const repoMatch = /"repoName"\s*:\s*"([A-Za-z0-9_.-]{1,100})"/.exec(windowStr)
    if (ownerMatch?.[1]) out.ownerLogin = ownerMatch[1]
    if (repoMatch?.[1]) out.repoName = repoMatch[1]
  }
  const branchMatch = /"defaultBranch"\s*:\s*"([A-Za-z0-9._/-]{1,80})"/.exec(html)
  if (branchMatch?.[1] && !branchMatch[1].includes('..')) {
    out.defaultBranch = branchMatch[1]
  }
  return out
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function resolveRepoFromUrl(urlStr: string, fallbackOwner: string, fallbackRepo: string): { owner: string; repo: string } {
  try {
    const u = new URL(urlStr)
    if (u.hostname.toLowerCase() === 'github.com') {
      const parts = u.pathname.split('/').filter(Boolean)
      if (parts.length >= 2 && parts[0] && parts[1]) {
        return { owner: parts[0], repo: parts[1] }
      }
    }
  } catch {
    // 忽略 URL 解析失败，使用原目标
  }
  return { owner: fallbackOwner, repo: fallbackRepo }
}

const CONTRIBUTE_BOILERPLATE_RE = /Contribute to\s+\S+\s+development by creating an account on GitHub\.?$/i

function cleanGithubOgDescription(raw: string | undefined, fullNameRe: string, dropIfBoilerplate = false): string | undefined {
  if (!raw) return undefined
  // GitHub 对正文为空的 PR/Issue 会把整条仓库介绍 + "Contribute to ... on GitHub." 塞进 meta description，避免错把仓库简介当 PR 正文
  if (dropIfBoilerplate && CONTRIBUTE_BOILERPLATE_RE.test(raw.trim())) {
    return undefined
  }
  const cleaned = raw
    .replace(new RegExp(`\\s*-\\s*${fullNameRe}$`, 'i'), '')
    .replace(/\s*Contribute to\s+\S+\s+development by creating an account on GitHub\.?$/i, '')
    .trim()
  return cleaned || undefined
}

/** 清洗 README 中的徽章图、HTML 排版标签与注释块，提升传给 AI 的有效信息密度 */
export function cleanReadmeForSummary(raw: string): string {
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    // 嵌套徽章图片链接 [![alt](img)](link) 与独立图片 ![alt](img)
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    // 仅起排版/图片作用的 HTML 块与标签（保留正文内容）
    .replace(/<picture\b[^>]*>[\s\S]*?<\/picture>/gi, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<\/?(?:div|p|span|a|center|br|hr|picture|source|sub|sup|details|summary|table|thead|tbody|tr|td|th)\b[^>]*>/gi, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return clipText(cleaned || raw.trim(), 9000)
}

function extractReleaseMarkdownBody(html: string): string | undefined {
  const startMatch = /<div\b[^>]*class="[^"]*\bmarkdown-body\b[^"]*"[^>]*>/i.exec(html)
  if (!startMatch || startMatch.index === undefined) return undefined
  const slice = html.slice(startMatch.index + startMatch[0].length, startMatch.index + startMatch[0].length + 12_000)
  const endIdx = slice.search(/<\/div>\s*(?:<\/div>|<div\b[^>]*class="[^"]*\b(?:release-footer|Box-footer|mt-|d-flex)\b)/i)
  const bodyHtml = endIdx !== -1 ? slice.slice(0, endIdx) : slice
  const text = stripHtml(bodyHtml)
  return text ? clipText(text, 6000) : undefined
}

async function parseGithubHtml(
  target: Extract<ExtractedTarget, { site: 'github' }>,
  options: ParseRuntimeOptions,
  opts: { degraded: boolean },
): Promise<ParsedLinkData> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, opts.degraded ? 6000 : undefined)
  if (timeoutMs <= 0) throw new ParseError('upstream', 'GitHub 解析时间预算已耗尽')

  const res = await fetchSafeText(target.rawUrl, {
    timeoutMs,
    maxBytes: 256 * 1024,
    allowHttp: false,
    headers: { accept: 'text/html,application/xhtml+xml' },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })
  if (!res.ok) {
    if (res.status === 404) {
      const label =
        target.kind === 'issue' || target.kind === 'pull'
          ? 'Issue / PR'
          : target.kind === 'release'
            ? 'Release'
            : '仓库'
      throw new ParseError('not_found', `该 GitHub ${label} 不存在或仓库私有`)
    }
    const code = res.status === 403 || res.status === 429 ? 'rate_limit' : 'upstream'
    throw new ParseError(code, `GitHub 访问失败（HTTP ${res.status}）`)
  }

  const meta = extractPageMeta(res.text)
  const redirected = resolveRepoFromUrl(res.url, target.owner, target.repo)
  let resolvedOwner = redirected.owner
  let resolvedRepo = redirected.repo
  let fullName = `${resolvedOwner}/${resolvedRepo}`
  let fullNameRe = escapeRegExp(fullName)

  const rawTitle = meta.title ? meta.title.replace(/^GitHub\s*-\s*/i, '').trim() : fullName
  let title = rawTitle
  const isIssueOrPr = target.kind === 'issue' || target.kind === 'pull'
  let description = cleanGithubOgDescription(meta.description, fullNameRe, isIssueOrPr)
  let summaryContext: string | undefined
  let author: string | undefined
  let publishedAt: string | undefined
  let category: string | undefined
  let defaultBranch: string | undefined
  let resolvedKind = target.kind
  const metrics: MetricItem[] = []

  if (target.kind === 'repo') {
    const signals = extractGithubRepoHtmlSignals(res.text, resolvedOwner, resolvedRepo)
    if (signals.ownerLogin && signals.repoName) {
      resolvedOwner = signals.ownerLogin
      resolvedRepo = signals.repoName
      fullName = `${resolvedOwner}/${resolvedRepo}`
      fullNameRe = escapeRegExp(fullName)
    }
    const repoTitleMatch = new RegExp(`^(?:${fullNameRe}|${escapeRegExp(`${target.owner}/${target.repo}`)})(?:\\s*:\\s*(.+))?$`, 'i').exec(rawTitle)
    if (repoTitleMatch) {
      title = fullName
      if (!description && repoTitleMatch[1]?.trim()) {
        description = repoTitleMatch[1].trim()
      }
    }
    if (signals.description) {
      description = signals.description
    }
    author = resolvedOwner
    const stars = formatCompactCount(signals.stars)
    const forks = formatCompactCount(signals.forks)
    if (stars) metrics.push({ label: 'Star', value: stars })
    if (forks) metrics.push({ label: 'Fork', value: forks })
    if (signals.license) metrics.push({ label: '协议', value: signals.license })
    if (signals.archived) metrics.push({ label: '状态', value: 'Archived' })
    if (signals.topics.length > 0) category = signals.topics.join(' / ')
    defaultBranch = signals.defaultBranch
  } else if (target.kind === 'issue' || target.kind === 'pull') {
    const isPr = target.kind === 'pull' || /\/pull\/\d+/i.test(res.url) || /\bPull Request\s*#\d+/i.test(rawTitle)
    resolvedKind = isPr ? 'pull' : 'issue'
    const stripped = rawTitle
      .replace(new RegExp(`\\s*·\\s*(?:Issue|Pull Request)\\s*#\\d+\\s*·\\s*${fullNameRe}$`, 'i'), '')
      .replace(new RegExp(`\\s*·\\s*${fullNameRe}$`, 'i'), '')
      .trim()
    const byMatch = isPr ? /^(.*?)\s+by\s+([A-Za-z0-9-]+)$/.exec(stripped) : null
    if (byMatch?.[1] && byMatch[2]) {
      title = byMatch[1].trim()
      author = byMatch[2].trim()
    } else {
      title = stripped || rawTitle
    }
    const stateMatch = /"state"\s*:\s*"(OPEN|CLOSED|MERGED)"/i.exec(res.text)
    const rawState = stateMatch?.[1]?.toLowerCase()
    const stateLabel =
      rawState === 'merged' ? 'Merged' : rawState === 'closed' ? 'Closed' : rawState === 'open' ? 'Open' : undefined
    metrics.push({ label: '类型', value: isPr ? 'PR' : 'Issue' })
    if (stateLabel) metrics.push({ label: '状态', value: stateLabel })
    const createdMatch = /"createdAt"\s*:\s*"(\d{4}-\d{2}-\d{2})T/.exec(res.text)
    if (createdMatch?.[1]) publishedAt = createdMatch[1]
    if (description) summaryContext = clipText(description, 4000)
  } else if (target.kind === 'release' && target.tag) {
    title =
      rawTitle
        .replace(new RegExp(`\\s*·\\s*Release\\s+[^·]+·\\s*${fullNameRe}$`, 'i'), '')
        .replace(new RegExp(`\\s*·\\s*${fullNameRe}$`, 'i'), '')
        .trim() || `${fullName} ${target.tag}`
    metrics.push({ label: '版本', value: target.tag })
    const dateMatch = /datetime="(\d{4}-\d{2}-\d{2})T/.exec(res.text)
    if (dateMatch?.[1]) publishedAt = dateMatch[1]
    const bodyText = extractReleaseMarkdownBody(res.text)
    if (bodyText) {
      summaryContext = bodyText
      if (!description) description = clipText(bodyText, 1000)
    } else if (description) {
      summaryContext = clipText(description, 4000)
    }
  }

  const coverUrl = meta.image?.startsWith('https://')
    ? meta.image
    : `https://opengraph.githubassets.com/1/${encodeURIComponent(resolvedOwner)}/${encodeURIComponent(resolvedRepo)}`

  const canonicalUrl =
    resolvedKind === 'repo'
      ? `https://github.com/${resolvedOwner}/${resolvedRepo}`
      : resolvedKind === 'pull' || resolvedKind === 'issue'
        ? `https://github.com/${resolvedOwner}/${resolvedRepo}/${resolvedKind === 'pull' ? 'pull' : 'issues'}/${target.number}`
        : target.rawUrl

  const canonicalKey =
    resolvedKind === 'repo'
      ? `github:${fullName.toLowerCase()}`
      : resolvedKind === 'pull' || resolvedKind === 'issue'
        ? `github:${fullName.toLowerCase()}#${target.number}`
        : `github:${fullName.toLowerCase()}@${target.tag}`

  return {
    site: 'github',
    siteLabel: 'GitHub',
    badge:
      resolvedKind === 'issue' || resolvedKind === 'pull'
        ? `${fullName}#${target.number}`
        : resolvedKind === 'release'
          ? `${fullName} · ${target.tag}`
          : fullName,
    canonicalUrl,
    canonicalKey,
    title: normalizeSingleLine(title, 140),
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(description ? { abstract: clipText(description, 1000) } : {}),
    ...(summaryContext ? { summaryContext } : {}),
    githubMeta: {
      owner: resolvedOwner,
      repo: resolvedRepo,
      kind: resolvedKind,
      ...(defaultBranch ? { defaultBranch } : {}),
    },
    coverUrl,
    ...(opts.degraded ? { degraded: true } : {}),
  }
}

export async function parseGithub(
  target: Extract<ExtractedTarget, { site: 'github' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  // 未配置 github_token 时直接走 GitHub 网页 SSR（类似 commits.atom），完全跳过极易 403 限流的匿名 api.github.com
  if (!options.config.github_token) {
    return parseGithubHtml(target, options, { degraded: false })
  }

  const headers = githubApiHeaders(options.config.github_token)
  const ownerEnc = encodeURIComponent(target.owner)
  const repoEnc = encodeURIComponent(target.repo)
  const fullName = `${target.owner}/${target.repo}`
  const apiTimeout = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (apiTimeout <= 0) throw new ParseError('upstream', 'GitHub 解析时间预算已耗尽')

  if (target.kind === 'issue' || target.kind === 'pull') {
    const apiUrl = `https://api.github.com/repos/${ownerEnc}/${repoEnc}/issues/${target.number}`
    const res = await fetchSafeText(apiUrl, {
      timeoutMs: apiTimeout,
      maxBytes: 256 * 1024,
      allowHttp: false,
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (res.status === 404) throw new ParseError('not_found', '该 GitHub Issue / PR 不存在或仓库私有')
    const d = res.ok ? tryParseJson<GithubIssueJson>(res.text, res.truncated) : null
    if (!d) return parseGithubHtml(target, options, { degraded: true })

    const isPr = Boolean(d.pull_request) || target.kind === 'pull'
    const stateLabel = d.pull_request?.merged_at
      ? 'Merged'
      : d.draft
        ? 'Draft'
        : d.state === 'closed'
          ? 'Closed'
          : 'Open'
    const labels = (d.labels ?? []).map((l) => l.name).filter((v): v is string => Boolean(v)).slice(0, 4)
    const metrics: MetricItem[] = [
      { label: '类型', value: isPr ? 'PR' : 'Issue' },
      { label: '状态', value: stateLabel },
    ]
    const comments = formatCompactCount(d.comments)
    if (comments) metrics.push({ label: '评论', value: comments })

    const body = typeof d.body === 'string' && d.body.trim() ? d.body.trim() : undefined
    return {
      site: 'github',
      siteLabel: 'GitHub',
      badge: `${fullName}#${d.number ?? target.number}`,
      canonicalUrl: `https://github.com/${target.owner}/${target.repo}/${isPr ? 'pull' : 'issues'}/${d.number ?? target.number}`,
      canonicalKey: `github:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${d.number ?? target.number}`,
      title: normalizeSingleLine(d.title ?? `${fullName}#${target.number}`, 140),
      ...(d.user?.login ? { author: d.user.login } : {}),
      ...(d.created_at ? { publishedAt: d.created_at.slice(0, 10) } : {}),
      ...(labels.length > 0 ? { category: labels.join(' / ') } : {}),
      metrics,
      ...(body ? { abstract: clipText(body, 1000), summaryContext: clipText(body, 8000) } : {}),
      githubMeta: { owner: target.owner, repo: target.repo, kind: isPr ? 'pull' : 'issue' },
      coverUrl: `https://opengraph.githubassets.com/1/${target.owner}/${target.repo}`,
    }
  }

  if (target.kind === 'release' && target.tag) {
    const encodedTag = target.tag
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/')
    const apiUrl = `https://api.github.com/repos/${ownerEnc}/${repoEnc}/releases/tags/${encodedTag}`
    const res = await fetchSafeText(apiUrl, {
      timeoutMs: apiTimeout,
      maxBytes: 256 * 1024,
      allowHttp: false,
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (res.status === 404) throw new ParseError('not_found', '该 GitHub Release 不存在或仓库私有')
    const d = res.ok ? tryParseJson<GithubReleaseJson>(res.text, res.truncated) : null
    if (!d) return parseGithubHtml(target, options, { degraded: true })

    const tag = d.tag_name ?? target.tag
    const body = typeof d.body === 'string' && d.body.trim() ? d.body.trim() : undefined
    const resolvedEncodedTag = tag
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/')
    return {
      site: 'github',
      siteLabel: 'GitHub',
      badge: `${fullName} · ${tag}`,
      canonicalUrl: `https://github.com/${target.owner}/${target.repo}/releases/tag/${resolvedEncodedTag}`,
      canonicalKey: `github:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}@${tag}`,
      title: normalizeSingleLine(d.name?.trim() || `${fullName} ${tag}`, 140),
      ...(d.author?.login ? { author: d.author.login } : {}),
      ...(d.published_at ? { publishedAt: d.published_at.slice(0, 10) } : {}),
      metrics: [{ label: '版本', value: d.prerelease ? `${tag} (Pre)` : tag }],
      ...(body ? { abstract: clipText(body, 1000), summaryContext: clipText(body, 8000) } : {}),
      githubMeta: { owner: target.owner, repo: target.repo, kind: 'release' },
      coverUrl: `https://opengraph.githubassets.com/1/${target.owner}/${target.repo}`,
    }
  }

  // 默认：仓库主页（鉴权 API）
  const apiUrl = `https://api.github.com/repos/${ownerEnc}/${repoEnc}`
  const res = await fetchSafeText(apiUrl, {
    timeoutMs: apiTimeout,
    maxBytes: 256 * 1024,
    allowHttp: false,
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })
  if (res.status === 404) throw new ParseError('not_found', '该 GitHub 仓库不存在或为私有仓库')
  const d = res.ok ? tryParseJson<GithubRepoJson>(res.text, res.truncated) : null
  if (!d) return parseGithubHtml(target, options, { degraded: true })

  const resolvedName = d.full_name ?? fullName
  const [resolvedOwner = target.owner, resolvedRepo = target.repo] = resolvedName.split('/')
  const metrics: MetricItem[] = []
  const stars = formatCompactCount(d.stargazers_count)
  const forks = formatCompactCount(d.forks_count)
  const issues = formatCompactCount(d.open_issues_count)
  if (stars) metrics.push({ label: 'Star', value: stars })
  if (forks) metrics.push({ label: 'Fork', value: forks })
  if (d.language) metrics.push({ label: '语言', value: d.language })
  if (issues) metrics.push({ label: 'Issues', value: issues })
  const license = d.license?.spdx_id && d.license.spdx_id !== 'NOASSERTION' ? d.license.spdx_id : undefined
  if (license) metrics.push({ label: '协议', value: license })
  if (d.archived) metrics.push({ label: '状态', value: 'Archived' })

  const topics = (d.topics ?? []).slice(0, 5)
  const desc = typeof d.description === 'string' && d.description.trim() ? d.description.trim() : undefined

  return {
    site: 'github',
    siteLabel: 'GitHub',
    badge: resolvedName,
    canonicalUrl: d.html_url ?? `https://github.com/${resolvedName}`,
    canonicalKey: `github:${resolvedName.toLowerCase()}`,
    title: resolvedName,
    ...(d.owner?.login ? { author: d.owner.login } : {}),
    ...(d.pushed_at ? { publishedAt: d.pushed_at.slice(0, 10) } : {}),
    ...(topics.length > 0 ? { category: topics.join(' / ') } : {}),
    metrics,
    ...(desc ? { abstract: clipText(desc, 1000) } : {}),
    githubMeta: {
      owner: resolvedOwner,
      repo: resolvedRepo,
      kind: 'repo',
      ...(d.default_branch ? { defaultBranch: d.default_branch } : {}),
    },
    coverUrl: `https://opengraph.githubassets.com/1/${encodeURIComponent(resolvedOwner)}/${encodeURIComponent(resolvedRepo)}`,
  }
}

/** 仅在点击「AI 总结」时按需拉取 GitHub 仓库 README 原文（总耗时封顶 4 秒，截断前 64 KB / 9000 字） */
export async function fetchGithubReadme(
  owner: string,
  repo: string,
  defaultBranch: string | undefined,
  options: ParseRuntimeOptions,
): Promise<string | undefined> {
  const readmeDeadline = Math.min(options.deadline ?? Date.now() + 4_000, Date.now() + 4_000)
  const ownerEnc = encodeURIComponent(owner)
  const repoEnc = encodeURIComponent(repo)

  // 优先走 raw.githubusercontent.com（不耗 GitHub REST API 限额），兼容 README.md 与小写 readme.md
  const branches = defaultBranch ? [defaultBranch] : ['main', 'master']
  const filenames = ['README.md', 'readme.md']
  for (const branch of branches) {
    for (const filename of filenames) {
      const remaining = readmeDeadline - Date.now()
      if (remaining < 500) return undefined
      const rawUrl = `https://raw.githubusercontent.com/${ownerEnc}/${repoEnc}/${encodeURIComponent(branch)}/${filename}`
      try {
        const res = await fetchSafeText(rawUrl, {
          timeoutMs: Math.min(options.config.request_timeout_ms, remaining),
          maxBytes: 64 * 1024,
          allowHttp: false,
          headers: { accept: 'text/plain, text/markdown' },
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
        if (res.ok && res.text.trim()) {
          return cleanReadmeForSummary(res.text)
        }
      } catch {
        // 忽略单分支/文件名尝试失败，继续兜底
      }
    }
  }

  // 仅在配置了 github_token 时才兜底调用 GitHub API `/readme`（避免无 Token 时撞匿名 403）
  if (!options.config.github_token) return undefined

  const remaining = readmeDeadline - Date.now()
  if (remaining < 500) return undefined
  try {
    const apiRes = await fetchSafeText(`https://api.github.com/repos/${ownerEnc}/${repoEnc}/readme`, {
      timeoutMs: Math.min(options.config.request_timeout_ms, remaining),
      maxBytes: 64 * 1024,
      allowHttp: false,
      headers: {
        ...githubApiHeaders(options.config.github_token),
        accept: 'application/vnd.github.raw+json',
      },
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (apiRes.ok && apiRes.text.trim()) {
      return cleanReadmeForSummary(apiRes.text)
    }
  } catch {
    // 抓取失败时静默退回仅基于仓库描述总结
  }
  return undefined
}

export const githubParser: SiteParserModule<'github'> = {
  site: 'github',
  displayName: 'GitHub',
  parse: parseGithub,
  async fetchExtraContext(data, options) {
    if (data.githubMeta?.kind !== 'repo') return undefined
    return fetchGithubReadme(data.githubMeta.owner, data.githubMeta.repo, data.githubMeta.defaultBranch, options)
  },
  summaryPrompt(data) {
    return data.githubMeta?.kind === 'repo'
      ? '你正在总结一个 GitHub 开源仓库。请用中文分点输出：1) 项目定位（一句话说清解决什么问题）；2) 核心特性与亮点；3) 技术栈与适用场景。'
      : '你正在总结一条 GitHub Issue / PR / Release。请用中文分点输出：1) 背景或目标；2) 核心内容或改动；3) 当前状态与影响结论。'
  },
}
