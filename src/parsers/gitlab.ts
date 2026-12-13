import { clipText, formatCompactCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  cleanReadmeForSummary,
  extractIsoDate,
  formatDataMetricsRow,
  formatKeyValueRow,
  formatTagPillsRow,
  mapHttpStatusToParseError,
  PLUGIN_USER_AGENT,
  tryParseJsonObject,
} from './shared.js'
import {
  computeRemainingTimeout,
  ParseError,
  type CardMetaRow,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
  type SiteParserModule,
} from './types.js'

const GITLAB_API_MAX_BYTES = 128 * 1024
const GITLAB_README_MAX_BYTES = 64 * 1024
const GITLAB_README_TIMEOUT_CAP_MS = 4_000

type GitlabAuthorJson = {
  username?: string | null
  name?: string | null
}

type GitlabProjectJson = {
  path_with_namespace?: string | null
  description?: string | null
  star_count?: number | null
  forks_count?: number | null
  topics?: unknown
  tag_list?: unknown
  default_branch?: string | null
  last_activity_at?: string | null
  archived?: boolean | null
  web_url?: string | null
}

type GitlabIssueJson = {
  iid?: number | null
  title?: string | null
  state?: string | null
  author?: GitlabAuthorJson | null
  created_at?: string | null
  user_notes_count?: number | null
  labels?: unknown
  description?: string | null
}

type GitlabMergeRequestJson = {
  iid?: number | null
  title?: string | null
  state?: string | null
  draft?: boolean | null
  work_in_progress?: boolean | null
  author?: GitlabAuthorJson | null
  created_at?: string | null
  user_notes_count?: number | null
  labels?: unknown
  description?: string | null
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

/** 纵深防御：校验 GitLab 项目路径（支持多级子组 `group/sub/proj`），拦截空段、`.`、`..`、反斜杠与控制字符。 */
function validateGitlabProjectPath(projectPath: string): string[] {
  if (!projectPath || projectPath.includes('\\')) {
    throw new ParseError('unsupported', '无效的 GitLab 项目路径')
  }
  const segs = projectPath.split('/')
  if (
    segs.length < 2 ||
    segs.some((seg) => !seg || seg === '.' || seg === '..' || /[\s?#\u0000-\u001f\u007f]/.test(seg))
  ) {
    throw new ParseError('unsupported', '无效的 GitLab 项目路径')
  }
  return segs
}

function tryValidateGitlabProjectPath(raw: unknown): { path: string; segs: string[] } | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const segs = validateGitlabProjectPath(trimmed)
    return { path: trimmed, segs }
  } catch {
    return undefined
  }
}

function encodePathSegments(segs: readonly string[]): string {
  return segs.map((seg) => encodeURIComponent(seg)).join('/')
}

function safeGitlabWebUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined
    if (parsed.hostname.toLowerCase() !== 'gitlab.com') return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

function extractStringTags(raw: unknown, limit: number): string | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= limit) break
    let tag: string | undefined
    if (typeof item === 'string') {
      tag = item.trim()
    } else if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
      tag = pickNonEmptyString((item as { name?: unknown }).name)
    }
    if (!tag) continue
    const lower = tag.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(tag)
  }
  return out.length > 0 ? out.join(' / ') : undefined
}

function extractDescriptionFields(raw: unknown): { abstract?: string; summaryContext?: string } {
  const rawText = pickNonEmptyString(raw)
  if (!rawText) return {}
  const cleaned = cleanReadmeForSummary(rawText)
  if (!cleaned) return {}
  const abstract = clipText(cleaned, 1000)
  const summaryContext = clipText(cleaned, 8000)
  return {
    ...(abstract ? { abstract } : {}),
    ...(summaryContext ? { summaryContext } : {}),
  }
}

function resolveIssueState(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'closed') return 'Closed'
  if (lower === 'opened') return 'Open'
  return undefined
}

function resolveMergeRequestState(d: GitlabMergeRequestJson): string | undefined {
  const lower = typeof d.state === 'string' ? d.state.trim().toLowerCase() : ''
  // 优先判定终态（Merged / Closed），避免已合并或已关闭的草稿 MR 被误标为 Draft
  if (lower === 'merged') return 'Merged'
  if (lower === 'closed') return 'Closed'
  if (d.draft === true || d.work_in_progress === true) return 'Draft'
  if (lower === 'opened') return 'Open'
  return undefined
}

async function fetchGitlabJson<T extends Record<string, unknown>>(
  url: string,
  label: string,
  options: ParseRuntimeOptions,
): Promise<T> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'GitLab 解析时间预算已耗尽')
  }

  const res = await fetchSafeText(url, {
    timeoutMs,
    maxBytes: GITLAB_API_MAX_BYTES,
    allowHttp: false,
    headers: {
      accept: 'application/json',
      'user-agent': PLUGIN_USER_AGENT,
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (!res.ok) {
    throw mapHttpStatusToParseError(res.status, {
      notFound: `该 GitLab ${label}不存在或为私有项目`,
      blocked: `该 GitLab ${label}需要授权访问或受限（HTTP ${res.status}）`,
      rateLimit: 'GitLab 接口触发限流，请稍后再试',
      upstream: `GitLab 接口返回异常（HTTP ${res.status}）`,
    })
  }

  const parsed = tryParseJsonObject<T>(res.text, res.truncated)
  if (!parsed) {
    throw new ParseError('upstream', `GitLab ${label}接口返回数据无法解析`)
  }
  return parsed
}

export async function parseGitlab(
  target: Extract<ExtractedTarget, { site: 'gitlab' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const pathSegs = validateGitlabProjectPath(target.projectPath)
  const encodedPath = encodeURIComponent(target.projectPath)
  const encodedUrlPath = encodePathSegments(pathSegs)

  if (target.kind === 'issue') {
    if (typeof target.iid !== 'number' || !Number.isInteger(target.iid) || target.iid <= 0) {
      throw new ParseError('unsupported', '无效的 GitLab Issue 编号')
    }
    const apiUrl = `https://gitlab.com/api/v4/projects/${encodedPath}/issues/${target.iid}`
    const d = await fetchGitlabJson<GitlabIssueJson>(apiUrl, 'Issue', options)

    const resolvedIid =
      typeof d.iid === 'number' && Number.isInteger(d.iid) && d.iid > 0 ? d.iid : target.iid
    const badge = `${target.projectPath}#${resolvedIid}`
    const title = normalizeSingleLine(pickNonEmptyString(d.title) ?? badge, 140)
    const author = pickNonEmptyString(d.author?.username, d.author?.name)
    const publishedAt = extractIsoDate(d.created_at)
    const category = extractStringTags(d.labels, 4)

    const metrics: MetricItem[] = [{ label: '类型', value: 'Issue' }]
    const stateLabel = resolveIssueState(d.state)
    if (stateLabel) metrics.push({ label: '状态', value: stateLabel })
    const comments = formatCompactCount(
      typeof d.user_notes_count === 'number' ? d.user_notes_count : undefined,
    )
    if (comments) metrics.push({ label: '评论', value: comments })

    const { abstract, summaryContext } = extractDescriptionFields(d.description)

    return {
      site: 'gitlab',
      siteLabel: 'GitLab',
      badge,
      canonicalUrl: `https://gitlab.com/${encodedUrlPath}/-/issues/${resolvedIid}`,
      canonicalKey: `gitlab:${target.projectPath.toLowerCase()}#${resolvedIid}`,
      title,
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(category ? { category } : {}),
      metrics,
      ...(abstract ? { abstract } : {}),
      ...(summaryContext ? { summaryContext } : {}),
      gitlabMeta: {
        projectPath: target.projectPath,
        kind: 'issue',
      },
    }
  }

  if (target.kind === 'merge_request') {
    if (typeof target.iid !== 'number' || !Number.isInteger(target.iid) || target.iid <= 0) {
      throw new ParseError('unsupported', '无效的 GitLab MR 编号')
    }
    const apiUrl = `https://gitlab.com/api/v4/projects/${encodedPath}/merge_requests/${target.iid}`
    const d = await fetchGitlabJson<GitlabMergeRequestJson>(apiUrl, 'MR', options)

    const resolvedIid =
      typeof d.iid === 'number' && Number.isInteger(d.iid) && d.iid > 0 ? d.iid : target.iid
    const badge = `${target.projectPath}!${resolvedIid}`
    const title = normalizeSingleLine(pickNonEmptyString(d.title) ?? badge, 140)
    const author = pickNonEmptyString(d.author?.username, d.author?.name)
    const publishedAt = extractIsoDate(d.created_at)
    const category = extractStringTags(d.labels, 4)

    const metrics: MetricItem[] = [{ label: '类型', value: 'MR' }]
    const stateLabel = resolveMergeRequestState(d)
    if (stateLabel) metrics.push({ label: '状态', value: stateLabel })
    const comments = formatCompactCount(
      typeof d.user_notes_count === 'number' ? d.user_notes_count : undefined,
    )
    if (comments) metrics.push({ label: '评论', value: comments })

    const { abstract, summaryContext } = extractDescriptionFields(d.description)

    return {
      site: 'gitlab',
      siteLabel: 'GitLab',
      badge,
      canonicalUrl: `https://gitlab.com/${encodedUrlPath}/-/merge_requests/${resolvedIid}`,
      canonicalKey: `gitlab:${target.projectPath.toLowerCase()}!${resolvedIid}`,
      title,
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(category ? { category } : {}),
      metrics,
      ...(abstract ? { abstract } : {}),
      ...(summaryContext ? { summaryContext } : {}),
      gitlabMeta: {
        projectPath: target.projectPath,
        kind: 'merge_request',
      },
    }
  }

  // 默认：项目仓库主页
  const apiUrl = `https://gitlab.com/api/v4/projects/${encodedPath}`
  const d = await fetchGitlabJson<GitlabProjectJson>(apiUrl, '仓库', options)

  const resolved = tryValidateGitlabProjectPath(d.path_with_namespace)
  const resolvedPath = resolved ? resolved.path : target.projectPath
  const resolvedUrlPath = resolved ? encodePathSegments(resolved.segs) : encodedUrlPath
  const defaultBranch = pickNonEmptyString(d.default_branch)
  const publishedAt = extractIsoDate(d.last_activity_at)
  const category =
    extractStringTags(d.topics, 5) ?? extractStringTags(d.tag_list, 5)

  const metrics: MetricItem[] = []
  const stars = formatCompactCount(typeof d.star_count === 'number' ? d.star_count : undefined)
  const forks = formatCompactCount(typeof d.forks_count === 'number' ? d.forks_count : undefined)
  if (stars) metrics.push({ label: 'Star', value: stars })
  if (forks) metrics.push({ label: 'Fork', value: forks })
  if (d.archived === true) metrics.push({ label: '状态', value: 'Archived' })

  const rawDesc = pickNonEmptyString(d.description)
  const abstract = rawDesc ? clipText(rawDesc, 1000) : undefined
  const canonicalUrl = safeGitlabWebUrl(d.web_url) ?? `https://gitlab.com/${resolvedUrlPath}`

  return {
    site: 'gitlab',
    siteLabel: 'GitLab',
    badge: resolvedPath,
    canonicalUrl,
    canonicalKey: `gitlab:${resolvedPath.toLowerCase()}`,
    title: normalizeSingleLine(resolvedPath, 140),
    ...(publishedAt ? { publishedAt } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    gitlabMeta: {
      projectPath: resolvedPath,
      kind: 'project',
      ...(defaultBranch ? { defaultBranch } : {}),
    },
  }
}

/** 仅在点击「AI 总结」时按需拉取 GitLab 仓库 README 原文（总耗时封顶 4 秒，截断前 64 KB） */
export async function fetchGitlabReadme(
  projectPath: string,
  defaultBranch: string | undefined,
  options: ParseRuntimeOptions,
): Promise<string | undefined> {
  let pathSegs: string[]
  try {
    pathSegs = validateGitlabProjectPath(projectPath)
  } catch {
    return undefined
  }
  const encodedProjectPath = encodePathSegments(pathSegs)
  const readmeDeadline = Math.min(
    options.deadline ?? Date.now() + GITLAB_README_TIMEOUT_CAP_MS,
    Date.now() + GITLAB_README_TIMEOUT_CAP_MS,
  )

  const trimmedBranch = defaultBranch?.trim()
  const branches = trimmedBranch ? [trimmedBranch] : ['main', 'master']
  const filenames = ['README.md', 'readme.md']

  for (const branch of branches) {
    if (branch.includes('\\')) continue
    const branchSegs = branch.split('/')
    if (branchSegs.some((seg) => !seg || seg === '.' || seg === '..')) continue
    // 按 `/` 分段编码，保留分支路径中的 `/`（GitLab `/-/raw/` 不接受将 `/` 编码为 `%2F`）
    const encodedBranch = branchSegs.map((seg) => encodeURIComponent(seg)).join('/')
    for (const filename of filenames) {
      const remaining = readmeDeadline - Date.now()
      if (remaining < 500) return undefined
      const rawUrl = `https://gitlab.com/${encodedProjectPath}/-/raw/${encodedBranch}/${filename}`
      try {
        const res = await fetchSafeText(rawUrl, {
          timeoutMs: Math.min(options.config.request_timeout_ms, remaining),
          maxBytes: GITLAB_README_MAX_BYTES,
          allowHttp: false,
          headers: {
            accept: 'text/plain, text/markdown',
            'user-agent': PLUGIN_USER_AGENT,
          },
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
        // 拦截私有项目重定向到登录 HTML 页的 200 响应
        if (res.ok && res.text.trim() && !/\btext\/html\b/i.test(res.contentType)) {
          const cleaned = cleanReadmeForSummary(res.text)
          if (cleaned) return cleaned
        }
      } catch {
        // 忽略单分支/文件名尝试失败，继续兜底
      }
    }
  }

  return undefined
}

export const gitlabParser: SiteParserModule<'gitlab'> = {
  site: 'gitlab',
  displayName: 'GitLab',
  parse: parseGitlab,
  async fetchExtraContext(data, options) {
    if (data.gitlabMeta?.kind !== 'project') return undefined
    return fetchGitlabReadme(data.gitlabMeta.projectPath, data.gitlabMeta.defaultBranch, options)
  },
  formatCard(data, helpers) {
    const glKind = data.gitlabMeta?.kind ?? 'project'
    const metaRows: CardMetaRow[] = []

    if (glKind === 'project') {
      const subtitle = data.publishedAt ? `GitLab 仓库 · 更新 ${data.publishedAt}` : 'GitLab 仓库'
      const dataRow = formatDataMetricsRow(data.metrics, helpers)
      if (dataRow) metaRows.push(dataRow)
      const tagRow = formatTagPillsRow(data.category, helpers)
      if (tagRow) metaRows.push(tagRow)
      return {
        subtitle,
        summarySubtitle: `GitLab · ${data.badge}`,
        metaRows,
        quoteFirst: true,
      }
    }

    const kindLabel = glKind === 'merge_request' ? 'MR' : 'Issue'
    const subtitle = `GitLab ${kindLabel} · ${data.badge}`
    const detailMetrics = data.metrics.filter((m) => m.label !== '类型')
    const detailRow = formatKeyValueRow(detailMetrics, helpers)
    if (detailRow) metaRows.push(detailRow)

    const authorDateItems: Array<{ label: string; value: string }> = []
    if (data.author) authorDateItems.push({ label: '作者', value: data.author })
    if (data.publishedAt) authorDateItems.push({ label: '时间', value: data.publishedAt })
    const authorDateRow = formatKeyValueRow(authorDateItems, helpers)
    if (authorDateRow) metaRows.push(authorDateRow)

    const tagRow = formatTagPillsRow(data.category, helpers)
    if (tagRow) metaRows.push(tagRow)

    return {
      subtitle,
      summarySubtitle: subtitle,
      metaRows,
      quoteFirst: false,
    }
  },
  summaryPrompt(data) {
    if (!data.gitlabMeta || data.gitlabMeta.kind === 'project') {
      return '你正在总结一个 GitLab 开源项目仓库。请用中文分点输出：1) 项目定位（一句话说清解决什么问题）；2) 核心特性与亮点；3) 技术栈与适用场景。'
    }
    const kindLabel = data.gitlabMeta.kind === 'merge_request' ? 'Merge Request' : 'Issue'
    return `你正在总结一条 GitLab ${kindLabel}。请用中文分点输出：1) 背景或目标；2) 核心内容或改动要点；3) 当前状态与影响结论。`
  },
}
