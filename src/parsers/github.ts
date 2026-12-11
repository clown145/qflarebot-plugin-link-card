import { clipText, extractPageMeta, formatCompactCount, normalizeSingleLine, stripHtml } from '../html.js'
import { fetchSafeText } from '../http.js'
import { isRestrictedHost } from '../url-safety.js'
import {
  cleanReadmeForSummary,
  extractIsoDate,
  formatDataMetricsRow,
  formatKeyValueRow,
  formatTagPillsRow,
  GITHUB_RESERVED_OWNERS,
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

type GithubRepoJson = {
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

type GithubIssueJson = {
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

type GithubReleaseJson = {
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
    'user-agent': PLUGIN_USER_AGENT,
  }
  if (token) {
    headers.authorization = `Bearer ${token}`
  }
  return headers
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

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 纵深防御：严格校验 Release 标签并按 `/` 分段编码，拦截反斜杠与空/`. `/`..` 路径穿越段。 */
function encodeSafeTagPath(tag: string): string {
  if (!tag || tag.includes('\\')) {
    throw new ParseError('unsupported', '无效的 GitHub Release 标签')
  }
  const segs = tag.split('/')
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new ParseError('unsupported', '无效的 GitHub Release 标签')
  }
  return segs.map((seg) => encodeURIComponent(seg)).join('/')
}

function safeHttpsCoverUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined
    if (isRestrictedHost(parsed.hostname)) return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

/**
 * 从 GitHub 仓库 HTML 内嵌的 React SSR 元数据（sidebarAboutData / codeViewLayoutRoute）中提取完整字段。
 * 使用不区分大小写正则直接锚定 `"stargazersPath":"/<owner>/<repo>/stargazers"` 窗口，避免整页 256 KB `.toLowerCase()` 复制。
 */
function extractGithubRepoHtmlSignals(html: string, owner: string, repo: string): GithubRepoHtmlSignals {
  const out: GithubRepoHtmlSignals = { topics: [], archived: false }
  const anchorRe = new RegExp(
    `"stargazersPath"\\s*:\\s*"/${escapeRegExp(owner)}/${escapeRegExp(repo)}/stargazers"`,
    'i',
  )
  const anchorMatch = anchorRe.exec(html)
  if (anchorMatch) {
    const anchorIdx = anchorMatch.index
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

const MAX_JSON_TRAVERSE_NODES = 4_000

/** 严格 O(N) 线性提取 `<script type="application/json">...</script>` 块内容，避免正则回溯。 */
function extractJsonScriptBlocks(html: string): string[] {
  const blocks: string[] = []
  const n = html.length
  let pos = 0

  while (pos < n && blocks.length < 60) {
    const lt = html.indexOf('<', pos)
    if (lt === -1) break
    if (
      lt + 7 < n &&
      html.slice(lt + 1, lt + 7).toLowerCase() === 'script' &&
      /[\s>/]/.test(html[lt + 7]!)
    ) {
      const openEnd = html.indexOf('>', lt + 7)
      if (openEnd === -1) break
      const openTag = html.slice(lt, openEnd + 1)

      let closePos = openEnd + 1
      let closeStart = -1
      let closeEnd = -1
      while (closePos < n) {
        const clt = html.indexOf('</', closePos)
        if (clt === -1) break
        if (
          clt + 8 <= n &&
          html.slice(clt + 2, clt + 8).toLowerCase() === 'script' &&
          (clt + 8 === n || /[\s>]/.test(html[clt + 8]!))
        ) {
          closeStart = clt
          closeEnd = html.indexOf('>', clt + 8)
          break
        }
        closePos = clt + 2
      }
      const isJsonScript =
        openEnd - lt <= 2048 &&
        /\btype\s*=\s*(?:"application\/json"|'application\/json'|application\/json\b)/i.test(openTag)
      if (closeStart === -1) {
        // 页面在 256 KB 处截断导致最后一个 `<script type="application/json">` 无闭合标签时保留前缀供流式扫描
        if (isJsonScript) {
          const partial = html.slice(openEnd + 1).trim()
          if (partial) blocks.push(partial)
        }
        break
      }

      if (isJsonScript) {
        const content = html.slice(openEnd + 1, closeStart).trim()
        if (content) blocks.push(content)
      }
      pos = closeEnd !== -1 ? closeEnd + 1 : closeStart + 8
      continue
    }
    pos = lt + 1
  }

  return blocks
}

function parseValidIssueState(raw: unknown, isPr: boolean): 'open' | 'closed' | 'merged' | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'open' || lower === 'closed') return lower
  if (lower === 'merged' && isPr) return 'merged'
  return undefined
}

/**
 * 迭代遍历已解析的 JSON 树查找 Issue / PR 自身对象，读取其直接属性 `state` 与 `createdAt`：
 * - 当存在 `issueNum` 时严格要求对象自身直接属性 `number === issueNum` 且 `state` 合法，
 *   彻底杜绝 `closedByPullRequestsReferences` 中嵌套的关联 PR（MERGED）覆盖 Issue 自身状态（CLOSED）。
 * - 非 PR 的 Issue 绝不接受 `MERGED` 状态。
 */
function findIssueSignalsInParsedJson(
  root: unknown,
  issueNum: number | undefined,
  isPr: boolean,
): { exact?: { state: 'open' | 'closed' | 'merged'; publishedAt?: string }; fallback?: { state: 'open' | 'closed' | 'merged'; publishedAt?: string } } {
  const stack: Array<{ value: unknown; preferred: boolean }> = [{ value: root, preferred: false }]
  const preferredKey = isPr ? 'pullRequest' : 'issue'
  let visited = 0
  let fallback: { state: 'open' | 'closed' | 'merged'; publishedAt?: string; score: number } | undefined

  while (stack.length > 0 && visited < MAX_JSON_TRAVERSE_NODES) {
    const item = stack.pop()!
    const val = item.value
    if (!val || typeof val !== 'object') continue
    visited += 1

    if (Array.isArray(val)) {
      for (let i = val.length - 1; i >= 0; i -= 1) {
        if (val[i] && typeof val[i] === 'object') {
          stack.push({ value: val[i], preferred: false })
        }
      }
      continue
    }

    const rec = val as Record<string, unknown>
    const ownState = parseValidIssueState(rec.state, isPr)
    const ownDate = extractIsoDate(rec.createdAt) ?? extractIsoDate(rec.createdTime)
    const ownNumber = typeof rec.number === 'number' ? rec.number : undefined

    if (issueNum !== undefined && ownNumber === issueNum && ownState) {
      return {
        exact: {
          state: ownState,
          ...(ownDate ? { publishedAt: ownDate } : {}),
        },
      }
    }

    if (ownState && (ownNumber === undefined || issueNum === undefined || ownNumber === issueNum)) {
      const score = (item.preferred ? 4 : 0) + (ownDate ? 2 : 0) + (ownNumber === issueNum ? 1 : 0)
      if (!fallback || score > fallback.score) {
        fallback = {
          state: ownState,
          ...(ownDate ? { publishedAt: ownDate } : {}),
          score,
        }
      }
    }

    const keys = Object.keys(rec)
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const k = keys[i]!
      const child = rec[k]
      if (child && typeof child === 'object') {
        stack.push({ value: child, preferred: k === preferredKey })
      }
    }
  }

  return fallback
    ? {
        fallback: {
          state: fallback.state,
          ...(fallback.publishedAt ? { publishedAt: fallback.publishedAt } : {}),
        },
      }
    : {}
}

type StreamJsonFrame =
  | { isObject: true; number?: number; state?: 'open' | 'closed' | 'merged'; publishedAt?: string }
  | { isObject: false }

function scanJsonStrEnd(src: string, quoteIdx: number): number {
  let i = quoteIdx + 1
  const n = src.length
  while (i < n) {
    const ch = src[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '"') return i
    i += 1
  }
  return -1
}

function skipJsonWs(src: string, idx: number): number {
  let i = idx
  const n = src.length
  while (i < n) {
    const ch = src[i]!
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') break
    i += 1
  }
  return i
}

/**
 * 严格 O(N) 流式深度感知 JSON 扫描器，专为 >256 KB 截断的 `<script type="application/json">` 块设计：
 * - 完整处理字符串字面量与转义引号（绝不误匹配正文中的 `"state"` 或 `{`/`}`）；
 * - 仅将每个对象的直接属性（深度 0）记录到其自身帧中，嵌套的 `linkedPullRequests` / `closedByPullRequestsReferences`
 *   在子帧弹出后绝不污染外层 Issue 对象；
 * - 截断到达 EOF 时仍可从尚未闭合的栈帧中准确读取目标 `number === issueNum` 对象的 `state` 与 `createdAt`/`createdTime`。
 */
function scanTruncatedIssueJson(
  block: string,
  issueNum: number | undefined,
  isPr: boolean,
): { exact?: { state: 'open' | 'closed' | 'merged'; publishedAt?: string }; fallback?: { state: 'open' | 'closed' | 'merged'; publishedAt?: string } } {
  const n = block.length
  const stack: StreamJsonFrame[] = []
  let fallback: { state: 'open' | 'closed' | 'merged'; publishedAt?: string } | undefined
  let i = 0

  const checkFrame = (
    frame: StreamJsonFrame,
  ): { state: 'open' | 'closed' | 'merged'; publishedAt?: string } | null => {
    if (!frame.isObject || !frame.state) return null
    if (issueNum !== undefined && frame.number === issueNum) {
      return {
        state: frame.state,
        ...(frame.publishedAt ? { publishedAt: frame.publishedAt } : {}),
      }
    }
    if (!fallback && (issueNum === undefined || frame.number === undefined)) {
      fallback = {
        state: frame.state,
        ...(frame.publishedAt ? { publishedAt: frame.publishedAt } : {}),
      }
    }
    return null
  }

  while (i < n) {
    const ch = block[i]!
    if (ch === '{') {
      stack.push({ isObject: true })
      i += 1
      continue
    }
    if (ch === '[') {
      stack.push({ isObject: false })
      i += 1
      continue
    }
    if (ch === '}' || ch === ']') {
      const popped = stack.pop()
      if (popped) {
        const exact = checkFrame(popped)
        if (exact) return { exact }
      }
      i += 1
      continue
    }
    if (ch === '"') {
      const end = scanJsonStrEnd(block, i)
      if (end === -1) break
      const top = stack[stack.length - 1]
      const afterKey = skipJsonWs(block, end + 1)
      if (top?.isObject && afterKey < n && block[afterKey] === ':') {
        const key = block.slice(i + 1, end)
        const valIdx = skipJsonWs(block, afterKey + 1)
        if (valIdx >= n) break
        if (key === 'number') {
          let numEnd = valIdx
          while (numEnd < n && block.charCodeAt(numEnd) >= 48 && block.charCodeAt(numEnd) <= 57) {
            numEnd += 1
          }
          if (numEnd > valIdx) {
            if (numEnd < n && (block[numEnd] === ',' || block[numEnd] === '}' || /\s/.test(block[numEnd]!))) {
              top.number = Number(block.slice(valIdx, numEnd))
            }
            i = numEnd
            continue
          }
          i = valIdx
          continue
        }
        if (key === 'state' || key === 'createdAt' || key === 'createdTime') {
          if (block[valIdx] === '"') {
            const valEnd = scanJsonStrEnd(block, valIdx)
            if (valEnd === -1) break
            const rawVal = block.slice(valIdx + 1, valEnd)
            if (key === 'state') {
              const st = parseValidIssueState(rawVal, isPr)
              if (st) top.state = st
            } else if (!top.publishedAt) {
              const dt = extractIsoDate(rawVal)
              if (dt) top.publishedAt = dt
            }
            i = valEnd + 1
            continue
          }
        }
        i = valIdx
        continue
      }
      i = end + 1
      continue
    }
    i += 1
  }

  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const exact = checkFrame(stack[idx]!)
    if (exact) return { exact }
  }
  return fallback ? { fallback } : {}
}

/**
 * 仅在 `<script type="application/json">` 块内提取 Issue/PR 状态与创建时间：
 * 通过结构化 `JSON.parse` + 迭代遍历严格匹配自身 `number === issueNum` 对象；
 * 若因 256 KB 截断导致 JSON 不完整，则降级为严格 O(N) 深度感知流式扫描，避免嵌套关联 PR 污染。
 */
function extractIssuePrHtmlSignals(
  html: string,
  issueNum: number | undefined,
  isPr: boolean,
): { state?: 'open' | 'closed' | 'merged'; publishedAt?: string } {
  const blocks = extractJsonScriptBlocks(html)
  if (blocks.length === 0) return {}

  let fallbackCandidate: { state: 'open' | 'closed' | 'merged'; publishedAt?: string } | undefined
  const unparsedBlocks: string[] = []

  for (const block of blocks) {
    if (!block.includes('"state"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(block)
    } catch {
      unparsedBlocks.push(block)
      continue
    }
    const found = findIssueSignalsInParsedJson(parsed, issueNum, isPr)
    if (found.exact) {
      return found.exact
    }
    if (!fallbackCandidate && found.fallback) {
      fallbackCandidate = found.fallback
    }
  }

  for (const block of unparsedBlocks) {
    const streamed = scanTruncatedIssueJson(block, issueNum, isPr)
    if (streamed.exact) {
      return streamed.exact
    }
    if (!fallbackCandidate && streamed.fallback) {
      fallbackCandidate = streamed.fallback
    }
  }

  return fallbackCandidate ?? {}
}

function resolveRepoFromUrl(urlStr: string, fallbackOwner: string, fallbackRepo: string): { owner: string; repo: string } {
  try {
    const u = new URL(urlStr)
    if (u.hostname.toLowerCase() === 'github.com') {
      const parts = u.pathname.split('/').filter(Boolean)
      if (
        parts.length >= 2 &&
        parts[0] &&
        parts[1] &&
        !GITHUB_RESERVED_OWNERS.has(parts[0].toLowerCase()) &&
        parts[2]?.toLowerCase() !== 'discussions'
      ) {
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

/** 严格 O(N) 线性定位 `<div ...class="...markdown-body..."...>` 内容起始位置（有界向前扫 `<` + 单调缓存 `>` 防 DoS）。 */
function findReleaseMarkdownBodyStart(html: string): number {
  const n = html.length
  let pos = 0
  let noLtFloor = 0
  let cachedGt = -1
  while (pos < n) {
    const hit = html.indexOf('markdown-body', pos)
    if (hit === -1) return -1
    const before = hit > 0 ? html[hit - 1]! : ' '
    const after = hit + 13 < n ? html[hit + 13]! : ' '
    if (!/[A-Za-z0-9_-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) {
      const minLt = Math.max(noLtFloor, hit - 512)
      let lt = -1
      for (let k = hit - 1; k >= minLt; k -= 1) {
        if (html.charCodeAt(k) === 60 /* '<' */) {
          lt = k
          break
        }
      }
      if (lt === -1) {
        noLtFloor = hit
      } else if (
        hit - lt <= 512 &&
        lt + 4 < n &&
        html.slice(lt + 1, lt + 4).toLowerCase() === 'div' &&
        /[\s>]/.test(html[lt + 4]!)
      ) {
        if (cachedGt < hit + 13) {
          cachedGt = html.indexOf('>', hit + 13)
        }
        if (cachedGt === -1) return -1
        const gt = cachedGt
        if (gt - lt <= 1024) {
          const openTag = html.slice(lt, gt + 1)
          if (/\bclass\s*=\s*["'][^"']*\bmarkdown-body\b/i.test(openTag)) {
            return gt + 1
          }
        }
      }
    }
    pos = hit + 13
  }
  return -1
}

function extractReleaseMarkdownBody(html: string): string | undefined {
  const bodyStart = findReleaseMarkdownBodyStart(html)
  if (bodyStart === -1) return undefined
  const slice = html.slice(bodyStart, bodyStart + 12_000)

  // 严格 O(N) 追踪成对 `<div>` / `</div>` 嵌套深度，精确定位 markdown-body 闭合标签
  let depth = 1
  let endIdx = -1
  let pos = 0
  const n = slice.length
  while (pos < n) {
    const lt = slice.indexOf('<', pos)
    if (lt === -1) break
    if (
      lt + 4 < n &&
      slice.slice(lt + 1, lt + 4).toLowerCase() === 'div' &&
      /[\s>/]/.test(slice[lt + 4]!)
    ) {
      const gt = slice.indexOf('>', lt + 4)
      if (gt === -1) break
      if (slice[gt - 1] !== '/') {
        depth += 1
      }
      pos = gt + 1
      continue
    }
    if (
      lt + 5 <= n &&
      slice.slice(lt + 1, lt + 5).toLowerCase() === '/div' &&
      (lt + 5 === n || /[\s>]/.test(slice[lt + 5]!))
    ) {
      depth -= 1
      if (depth === 0) {
        endIdx = lt
        break
      }
      const gt = slice.indexOf('>', lt + 5)
      pos = gt !== -1 ? gt + 1 : lt + 5
      continue
    }
    pos = lt + 1
  }

  const bodyHtml = endIdx !== -1 ? slice.slice(0, endIdx) : slice
  const text = stripHtml(bodyHtml)
  return text ? clipText(text, 6000) : undefined
}

async function parseGithubHtml(
  target: Extract<ExtractedTarget, { site: 'github' }>,
  options: ParseRuntimeOptions,
  opts: { degraded: boolean },
): Promise<ParsedLinkData> {
  const encodedTargetTag = target.kind === 'release' ? encodeSafeTagPath(target.tag ?? '') : ''
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, opts.degraded ? 6000 : undefined)
  if (timeoutMs <= 0) throw new ParseError('upstream', 'GitHub 解析时间预算已耗尽')

  const fetchUrl =
    target.kind === 'release'
      ? `https://github.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/releases/tag/${encodedTargetTag}`
      : target.rawUrl

  const res = await fetchSafeText(fetchUrl, {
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

  let isDiscussionRedirect = false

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
    if (/\/discussions\/\d+/i.test(res.url)) {
      isDiscussionRedirect = true
      resolvedKind = 'issue'
      const ownerRe = escapeRegExp(resolvedOwner)
      const stripped = rawTitle
        .replace(new RegExp(`\\s*·\\s*(?:${fullNameRe}|${ownerRe})\\s*·\\s*Discussion\\s*#\\d+$`, 'i'), '')
        .replace(new RegExp(`\\s*·\\s*Discussion\\s*#\\d+(?:\\s*·\\s*(?:${fullNameRe}|${ownerRe}))?$`, 'i'), '')
        .replace(new RegExp(`\\s*·\\s*${fullNameRe}$`, 'i'), '')
        .trim()
      title = stripped || rawTitle
      metrics.push({ label: '类型', value: 'Discussion' })
      if (description) summaryContext = clipText(description, 4000)
    } else {
      // 若重定向落地到 `/issues/:n` 则明确判定为 Issue（即使原链接写成 `/pull/:n`）
      const isPr = /\/issues\/\d+/i.test(res.url)
        ? false
        : /\/pull\/\d+/i.test(res.url) || /\bPull Request\s*#\d+/i.test(rawTitle) || target.kind === 'pull'
      resolvedKind = isPr ? 'pull' : 'issue'
      const stripped = rawTitle
        .replace(new RegExp(`\\s*·\\s*(?:Issue|Pull Request)\\s*#\\d+\\s*·\\s*${fullNameRe}$`, 'i'), '')
        .replace(new RegExp(`\\s*·\\s*${fullNameRe}$`, 'i'), '')
        .trim()
      const byMatch = isPr ? /^(.*?)\s+by\s+([A-Za-z0-9-]+(?:\[bot\])?)$/.exec(stripped) : null
      if (byMatch?.[1] && byMatch[2]) {
        title = byMatch[1].trim()
        author = byMatch[2].trim()
      } else {
        title = stripped || rawTitle
      }
      const signals = extractIssuePrHtmlSignals(res.text, target.number, isPr)
      const stateLabel =
        signals.state === 'merged'
          ? 'Merged'
          : signals.state === 'closed'
            ? 'Closed'
            : signals.state === 'open'
              ? 'Open'
              : undefined
      metrics.push({ label: '类型', value: isPr ? 'PR' : 'Issue' })
      if (stateLabel) metrics.push({ label: '状态', value: stateLabel })
      if (signals.publishedAt) publishedAt = signals.publishedAt
      if (description) summaryContext = clipText(description, 4000)
    }
  } else if (target.kind === 'release' && target.tag) {
    title =
      rawTitle
        .replace(new RegExp(`\\s*·\\s*Release\\s+[^·]+·\\s*${fullNameRe}$`, 'i'), '')
        .replace(new RegExp(`\\s*·\\s*${fullNameRe}$`, 'i'), '')
        .trim() || `${fullName} ${target.tag}`
    metrics.push({ label: '版本', value: target.tag })
    const dateMatch = /<relative-time\b[^>]*\bdatetime=["'](\d{4}-\d{2}-\d{2})T/i.exec(res.text)
    if (dateMatch?.[1]) publishedAt = extractIsoDate(dateMatch[1])
    const bodyText = extractReleaseMarkdownBody(res.text)
    if (bodyText) {
      summaryContext = bodyText
      if (!description) description = clipText(bodyText, 1000)
    } else if (description) {
      summaryContext = clipText(description, 4000)
    }
  }

  const resolvedOwnerEnc = encodeURIComponent(resolvedOwner)
  const resolvedRepoEnc = encodeURIComponent(resolvedRepo)
  const coverUrl =
    safeHttpsCoverUrl(meta.image) ??
    `https://opengraph.githubassets.com/1/${resolvedOwnerEnc}/${resolvedRepoEnc}`

  const canonicalUrl = isDiscussionRedirect
    ? res.url
    : resolvedKind === 'repo'
      ? `https://github.com/${resolvedOwnerEnc}/${resolvedRepoEnc}`
      : resolvedKind === 'pull' || resolvedKind === 'issue'
        ? `https://github.com/${resolvedOwnerEnc}/${resolvedRepoEnc}/${resolvedKind === 'pull' ? 'pull' : 'issues'}/${target.number}`
        : `https://github.com/${resolvedOwnerEnc}/${resolvedRepoEnc}/releases/tag/${encodedTargetTag}`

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
  // 未配置 github_token 时直接走 GitHub 网页 SSR，完全跳过极易 403 限流的匿名 api.github.com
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
    const d = res.ok ? tryParseJsonObject<GithubIssueJson>(res.text, res.truncated) : null
    if (!d) return parseGithubHtml(target, options, { degraded: true })

    const isPr = Boolean(d.pull_request) || target.kind === 'pull'
    const stateLabel = d.pull_request?.merged_at
      ? 'Merged'
      : d.state === 'closed'
        ? 'Closed'
        : d.draft
          ? 'Draft'
          : 'Open'
    const labels = (d.labels ?? []).map((l) => l.name).filter((v): v is string => Boolean(v)).slice(0, 4)
    const metrics: MetricItem[] = [
      { label: '类型', value: isPr ? 'PR' : 'Issue' },
      { label: '状态', value: stateLabel },
    ]
    const comments = formatCompactCount(d.comments)
    if (comments) metrics.push({ label: '评论', value: comments })

    const body = typeof d.body === 'string' && d.body.trim() ? d.body.trim() : undefined
    const publishedAt = extractIsoDate(d.created_at)
    return {
      site: 'github',
      siteLabel: 'GitHub',
      badge: `${fullName}#${d.number ?? target.number}`,
      canonicalUrl: `https://github.com/${ownerEnc}/${repoEnc}/${isPr ? 'pull' : 'issues'}/${d.number ?? target.number}`,
      canonicalKey: `github:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${d.number ?? target.number}`,
      title: normalizeSingleLine(d.title ?? `${fullName}#${target.number}`, 140),
      ...(d.user?.login ? { author: d.user.login } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(labels.length > 0 ? { category: labels.join(' / ') } : {}),
      metrics,
      ...(body ? { abstract: clipText(body, 1000), summaryContext: clipText(body, 8000) } : {}),
      githubMeta: { owner: target.owner, repo: target.repo, kind: isPr ? 'pull' : 'issue' },
      coverUrl: `https://opengraph.githubassets.com/1/${ownerEnc}/${repoEnc}`,
    }
  }

  if (target.kind === 'release') {
    const encodedTag = encodeSafeTagPath(target.tag ?? '')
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
    const d = res.ok ? tryParseJsonObject<GithubReleaseJson>(res.text, res.truncated) : null
    if (!d) return parseGithubHtml(target, options, { degraded: true })

    const tag = d.tag_name ?? target.tag!
    const body = typeof d.body === 'string' && d.body.trim() ? d.body.trim() : undefined
    const publishedAt = extractIsoDate(d.published_at)
    const resolvedEncodedTag = encodeSafeTagPath(tag)
    return {
      site: 'github',
      siteLabel: 'GitHub',
      badge: `${fullName} · ${tag}`,
      canonicalUrl: `https://github.com/${ownerEnc}/${repoEnc}/releases/tag/${resolvedEncodedTag}`,
      canonicalKey: `github:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}@${tag}`,
      title: normalizeSingleLine(d.name?.trim() || `${fullName} ${tag}`, 140),
      ...(d.author?.login ? { author: d.author.login } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      metrics: [{ label: '版本', value: d.prerelease ? `${tag} (Pre)` : tag }],
      ...(body ? { abstract: clipText(body, 1000), summaryContext: clipText(body, 8000) } : {}),
      githubMeta: { owner: target.owner, repo: target.repo, kind: 'release' },
      coverUrl: `https://opengraph.githubassets.com/1/${ownerEnc}/${repoEnc}`,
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
  const d = res.ok ? tryParseJsonObject<GithubRepoJson>(res.text, res.truncated) : null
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
  const publishedAt = extractIsoDate(d.pushed_at)

  return {
    site: 'github',
    siteLabel: 'GitHub',
    badge: resolvedName,
    canonicalUrl: d.html_url ?? `https://github.com/${encodeURIComponent(resolvedOwner)}/${encodeURIComponent(resolvedRepo)}`,
    canonicalKey: `github:${resolvedName.toLowerCase()}`,
    title: resolvedName,
    ...(d.owner?.login ? { author: d.owner.login } : {}),
    ...(publishedAt ? { publishedAt } : {}),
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

  // 优先走 raw.githubusercontent.com（不耗 GitHub REST API 限额），兼容含 `/` 的分支名与大小写文件名
  const branches = defaultBranch ? [defaultBranch] : ['main', 'master']
  const filenames = ['README.md', 'readme.md']
  for (const branch of branches) {
    const branchSegs = branch.split('/')
    if (branchSegs.some((seg) => !seg || seg === '.' || seg === '..')) continue
    const encodedBranch = branchSegs.map((seg) => encodeURIComponent(seg)).join('/')
    for (const filename of filenames) {
      const remaining = readmeDeadline - Date.now()
      if (remaining < 500) return undefined
      const rawUrl = `https://raw.githubusercontent.com/${ownerEnc}/${repoEnc}/${encodedBranch}/${filename}`
      try {
        const res = await fetchSafeText(rawUrl, {
          timeoutMs: Math.min(options.config.request_timeout_ms, remaining),
          maxBytes: 64 * 1024,
          allowHttp: false,
          headers: {
            accept: 'text/plain, text/markdown',
            'user-agent': PLUGIN_USER_AGENT,
          },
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
  formatCard(data, helpers) {
    const ghKind = data.githubMeta?.kind ?? 'repo'
    const repoLabel = data.githubMeta ? `${data.githubMeta.owner}/${data.githubMeta.repo}` : data.badge
    const metaRows: CardMetaRow[] = []

    if (ghKind === 'repo') {
      const subtitle = data.publishedAt ? `GitHub 仓库 · 更新 ${data.publishedAt}` : 'GitHub 仓库'
      const dataRow = formatDataMetricsRow(data.metrics, helpers)
      if (dataRow) metaRows.push(dataRow)
      const tagRow = formatTagPillsRow(data.category, helpers)
      if (tagRow) metaRows.push(tagRow)
      return {
        subtitle,
        summarySubtitle: `GitHub · ${repoLabel}`,
        metaRows,
        quoteFirst: true,
      }
    }

    if (ghKind === 'pull' || ghKind === 'issue') {
      const isDiscussion = data.metrics.some((m) => m.label === '类型' && m.value === 'Discussion')
      const kindLabel = isDiscussion ? 'Discussion' : ghKind === 'pull' ? 'PR' : 'Issue'
      const subtitle = `GitHub ${kindLabel} · ${data.badge}`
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
    }

    const subtitle = `GitHub Release · ${repoLabel}`
    const relItems: Array<{ label: string; value: string }> = data.metrics.map((m) => ({
      label: m.label,
      value: m.value,
    }))
    if (data.publishedAt) relItems.push({ label: '发布', value: data.publishedAt })
    if (data.author) relItems.push({ label: '发布者', value: data.author })
    const relRow = formatKeyValueRow(relItems, helpers)
    if (relRow) metaRows.push(relRow)

    return {
      subtitle,
      summarySubtitle: subtitle,
      metaRows,
      quoteFirst: false,
    }
  },
  summaryPrompt(data) {
    return data.githubMeta?.kind === 'repo'
      ? '你正在总结一个 GitHub 开源仓库。请用中文分点输出：1) 项目定位（一句话说清解决什么问题）；2) 核心特性与亮点；3) 技术栈与适用场景。'
      : '你正在总结一条 GitHub Issue / PR / Release。请用中文分点输出：1) 背景或目标；2) 核心内容或改动；3) 当前状态与影响结论。'
  },
}
