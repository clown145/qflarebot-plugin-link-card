import { clipText, extractPageMeta, formatCompactCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import type { ExtractedTarget, MetricItem, ParsedLinkData, ParseRuntimeOptions } from './types.js'
import { ParseError } from './types.js'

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

async function fallbackGithubHtml(
  target: Extract<ExtractedTarget, { site: 'github' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const res = await fetchSafeText(target.rawUrl, {
    timeoutMs: options.config.request_timeout_ms,
    maxBytes: 128 * 1024,
    headers: { accept: 'text/html,application/xhtml+xml' },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })
  if (!res.ok) {
    throw new ParseError(res.status === 404 ? 'not_found' : 'rate_limit', `GitHub 访问失败（HTTP ${res.status}）`)
  }
  const meta = extractPageMeta(res.text)
  const fullName = `${target.owner}/${target.repo}`
  const title = meta.title ? meta.title.replace(/^GitHub\s*-\s*/i, '').trim() : fullName
  const coverUrl = meta.image?.startsWith('https://')
    ? meta.image
    : `https://opengraph.githubassets.com/1/${target.owner}/${target.repo}`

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
    metrics: [],
    ...(meta.description ? { abstract: clipText(meta.description, 1000) } : {}),
    githubMeta: { owner: target.owner, repo: target.repo, kind: target.kind },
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

  if (target.kind === 'issue' || target.kind === 'pull') {
    const apiUrl = `https://api.github.com/repos/${ownerEnc}/${repoEnc}/issues/${target.number}`
    const res = await fetchSafeText(apiUrl, {
      timeoutMs: options.config.request_timeout_ms,
      maxBytes: 128 * 1024,
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (res.status === 404) throw new ParseError('not_found', '该 GitHub Issue / PR 不存在或仓库私有')
    if (!res.ok) return fallbackGithubHtml(target, options)

    const d = JSON.parse(res.text) as GithubIssueJson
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
    const apiUrl = `https://api.github.com/repos/${ownerEnc}/${repoEnc}/releases/tags/${encodeURIComponent(target.tag)}`
    const res = await fetchSafeText(apiUrl, {
      timeoutMs: options.config.request_timeout_ms,
      maxBytes: 128 * 1024,
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (res.status === 404) throw new ParseError('not_found', '该 GitHub Release 不存在或仓库私有')
    if (!res.ok) return fallbackGithubHtml(target, options)

    const d = JSON.parse(res.text) as GithubReleaseJson
    const tag = d.tag_name ?? target.tag
    const body = typeof d.body === 'string' && d.body.trim() ? d.body.trim() : undefined
    return {
      site: 'github',
      siteLabel: 'GitHub',
      badge: `${fullName} · ${tag}`,
      canonicalUrl: `https://github.com/${target.owner}/${target.repo}/releases/tag/${encodeURIComponent(tag)}`,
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
    timeoutMs: options.config.request_timeout_ms,
    maxBytes: 128 * 1024,
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })
  if (res.status === 404) throw new ParseError('not_found', '该 GitHub 仓库不存在或为私有仓库')
  if (!res.ok) return fallbackGithubHtml(target, options)

  const d = JSON.parse(res.text) as GithubRepoJson
  const resolvedName = d.full_name ?? fullName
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
      owner: target.owner,
      repo: target.repo,
      kind: 'repo',
      ...(d.default_branch ? { defaultBranch: d.default_branch } : {}),
    },
    coverUrl: `https://opengraph.githubassets.com/1/${target.owner}/${target.repo}`,
  }
}

/** 仅在点击「AI 总结」时按需拉取 GitHub 仓库 README 原文（截断至前 64 KB / 9000 字） */
export async function fetchGithubReadme(
  owner: string,
  repo: string,
  defaultBranch: string | undefined,
  options: ParseRuntimeOptions,
): Promise<string | undefined> {
  const timeoutMs = Math.min(options.config.request_timeout_ms, 5000)
  const ownerEnc = encodeURIComponent(owner)
  const repoEnc = encodeURIComponent(repo)

  // 优先走 raw.githubusercontent.com（不耗 GitHub REST API 限额）
  const branches = defaultBranch ? [defaultBranch] : ['main', 'master']
  for (const branch of branches) {
    const rawUrl = `https://raw.githubusercontent.com/${ownerEnc}/${repoEnc}/${encodeURIComponent(branch)}/README.md`
    try {
      const res = await fetchSafeText(rawUrl, {
        timeoutMs,
        maxBytes: 64 * 1024,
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

  // 兜底：通过 GitHub API `/readme` 获取非标准命名（如 readme.rst / README.zh.md）
  try {
    const apiRes = await fetchSafeText(`https://api.github.com/repos/${ownerEnc}/${repoEnc}/readme`, {
      timeoutMs,
      maxBytes: 64 * 1024,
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
