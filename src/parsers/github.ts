import { clipText, extractPageMeta, formatCompactCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  computeRemainingTimeout,
  ParseError,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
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

interface GithubHtmlSignals {
  stars?: number
  forks?: number
  topics: string[]
  defaultBranch?: string
}

/**
 * 从 GitHub 仓库 HTML 内嵌的 React JSON 元数据中提取 Star / Fork / Topics / 默认分支。
 * 严格锚定 `"stargazersPath":"/<owner>/<repo>/stargazers"` 附近窗口，避免误匹配 README 正文文本。
 */
function extractGithubRepoHtmlSignals(html: string, owner: string, repo: string): GithubHtmlSignals {
  const out: GithubHtmlSignals = { topics: [] }
  const needle = `"stargazersPath":"/${owner}/${repo}/stargazers"`.toLowerCase()
  const anchorIdx = html.toLowerCase().indexOf(needle)
  if (anchorIdx !== -1) {
    const windowStr = html.slice(Math.max(0, anchorIdx - 1200), Math.min(html.length, anchorIdx + 400))
    const starMatch = /"stargazerCount"\s*:\s*(\d+)/.exec(windowStr)
    const forkMatch = /"forksCount"\s*:\s*(\d+)/.exec(windowStr)
    if (starMatch?.[1]) out.stars = Number(starMatch[1])
    if (forkMatch?.[1]) out.forks = Number(forkMatch[1])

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

async function fallbackGithubHtml(
  target: Extract<ExtractedTarget, { site: 'github' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, 6000)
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
    const code = res.status === 404 ? 'not_found' : res.status === 403 || res.status === 429 ? 'rate_limit' : 'upstream'
    throw new ParseError(code, `GitHub 访问失败（HTTP ${res.status}）`)
  }
  const meta = extractPageMeta(res.text)
  const fullName = `${target.owner}/${target.repo}`
  const fullNameRe = escapeRegExp(fullName)

  const rawTitle = meta.title ? meta.title.replace(/^GitHub\s*-\s*/i, '').trim() : fullName
  let title = rawTitle
  let description = meta.description?.trim()
  if (description) {
    description = description.replace(new RegExp(`\\s*-\\s*${fullNameRe}$`, 'i'), '').trim()
    if (/^Contribute to\s+.+\s+development by creating an account on GitHub\.?$/i.test(description)) {
      description = undefined
    }
  }

  const metrics: MetricItem[] = []
  let category: string | undefined
  let defaultBranch: string | undefined

  if (target.kind === 'repo') {
    const repoTitleMatch = new RegExp(`^${fullNameRe}(?:\\s*:\\s*(.+))?$`, 'i').exec(rawTitle)
    if (repoTitleMatch) {
      title = fullName
      if (!description && repoTitleMatch[1]?.trim()) {
        description = repoTitleMatch[1].trim()
      }
    }
    const signals = extractGithubRepoHtmlSignals(res.text, target.owner, target.repo)
    const stars = formatCompactCount(signals.stars)
    const forks = formatCompactCount(signals.forks)
    if (stars) metrics.push({ label: 'Star', value: stars })
    if (forks) metrics.push({ label: 'Fork', value: forks })
    if (signals.topics.length > 0) category = signals.topics.join(' / ')
    defaultBranch = signals.defaultBranch
  } else {
    title = rawTitle
      .replace(new RegExp(`\\s*·\\s*(?:Issue|Pull Request)\\s*#\\d+\\s*·\\s*${fullNameRe}$`, 'i'), '')
      .replace(new RegExp(`\\s*·\\s*Release\\s+[^·]+·\\s*${fullNameRe}$`, 'i'), '')
      .replace(new RegExp(`\\s*·\\s*${fullNameRe}$`, 'i'), '')
      .trim() || rawTitle
  }

  const coverUrl = meta.image?.startsWith('https://')
    ? meta.image
    : `https://opengraph.githubassets.com/1/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`

  return {
    site: 'github',
    siteLabel: 'GitHub',
    badge:
      target.kind === 'issue' || target.kind === 'pull'
        ? `${fullName}#${target.number}`
        : target.kind === 'release'
          ? `${fullName}@${target.tag}`
          : fullName,
    canonicalUrl: target.rawUrl,
    canonicalKey: target.dedupeKey,
    title: normalizeSingleLine(title, 140),
    ...(target.kind === 'repo' ? { author: target.owner } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(description ? { abstract: clipText(description, 1000) } : {}),
    githubMeta: {
      owner: target.owner,
      repo: target.repo,
      kind: target.kind,
      ...(defaultBranch ? { defaultBranch } : {}),
    },
    coverUrl,
    degraded: true,
  }
}

export async function parseGithub(
  target: Extract<ExtractedTarget, { site: 'github' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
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
    if (!d) return fallbackGithubHtml(target, options)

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
    if (!d) return fallbackGithubHtml(target, options)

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

  // 默认：仓库主页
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
  if (!d) return fallbackGithubHtml(target, options)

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

  // 优先走 raw.githubusercontent.com（不耗 GitHub REST API 限额）
  const branches = defaultBranch ? [defaultBranch] : ['main', 'master']
  for (const branch of branches) {
    const remaining = readmeDeadline - Date.now()
    if (remaining < 500) return undefined
    const rawUrl = `https://raw.githubusercontent.com/${ownerEnc}/${repoEnc}/${encodeURIComponent(branch)}/README.md`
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
        return clipText(res.text, 9000)
      }
    } catch {
      // 忽略单分支尝试失败，继续兜底
    }
  }

  const remaining = readmeDeadline - Date.now()
  if (remaining < 500) return undefined
  // 兜底：通过 GitHub API `/readme` 获取非标准命名（如 readme.rst / README.zh.md）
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
      return clipText(apiRes.text, 9000)
    }
  } catch {
    // 抓取失败时静默退回仅基于仓库描述总结
  }
  return undefined
}
