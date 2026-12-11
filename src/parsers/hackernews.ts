import { clipText, formatCompactCount, normalizeSingleLine, stripHtml } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  extractIsoDate,
  formatDataMetricsRow,
  formatKeyValueRow,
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

const HN_API_MAX_BYTES = 256 * 1024
const HN_FIREBASE_MAX_BYTES = 32 * 1024
const MAX_COMMENT_NODES = 5_000
const MAX_TOP_COMMENTS = 5
const TOP_COMMENT_MAX_CHARS = 400

const SCALAR_KEYS = new Set(['id', 'title', 'author', 'points', 'created_at', 'text', 'url', 'type'])

type AlgoliaItemJson = {
  id?: number | string
  title?: string | null
  author?: string | null
  points?: number | null
  created_at?: string | null
  text?: string | null
  url?: string | null
  type?: string | null
  children?: AlgoliaItemJson[] | null
}

type FirebaseItemJson = {
  id?: number
  by?: string
  title?: string
  text?: string
  score?: number
  time?: number
  descendants?: number
  type?: string
  url?: string
  deleted?: boolean
  dead?: boolean
}

type FirebaseFetchResult =
  | { status: 'ok'; item: FirebaseItemJson }
  | { status: 'not_found' }
  | { status: 'error' }

function unixSecToIsoDate(sec: unknown): string | undefined {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return undefined
  const date = new Date(sec * 1000)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10)
}

/** 扫描 JSON 字符串字面量（从起始 `"` 到闭合 `"`），返回闭合引号下标，未闭合返回 -1 */
function scanJsonStringEnd(src: string, quoteIdx: number): number {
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

function skipWhitespace(src: string, idx: number): number {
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
 * 线性扫描从 objStart 开始的 JSON 对象顶层标量字段（id / title / author / points / created_at / text / url / type）
 * 并定位同层 `"children": [` 起始位置；遇未闭合嵌套数组/对象或截断字符串时立即安全停止，绝不抛出异常或回溯。
 */
function scanTopLevelObjectFields(
  src: string,
  objStart: number,
): { obj: AlgoliaItemJson; childrenArrStart: number } | null {
  const n = src.length
  const start = skipWhitespace(src, objStart)
  if (start >= n || src[start] !== '{') return null

  const obj: Record<string, unknown> = {}
  let childrenArrStart = -1
  let i = start + 1

  while (i < n) {
    i = skipWhitespace(src, i)
    if (i >= n) break
    const ch = src[i]!
    if (ch === ',') {
      i += 1
      continue
    }
    if (ch === '}') break
    if (ch !== '"') break

    const keyEnd = scanJsonStringEnd(src, i)
    if (keyEnd === -1) break
    const key = src.slice(i + 1, keyEnd)
    i = skipWhitespace(src, keyEnd + 1)
    if (i >= n || src[i] !== ':') break
    i = skipWhitespace(src, i + 1)
    if (i >= n) break

    const vCh = src[i]!
    if (vCh === '"') {
      const valEnd = scanJsonStringEnd(src, i)
      if (valEnd === -1) break
      if (SCALAR_KEYS.has(key)) {
        try {
          obj[key] = JSON.parse(src.slice(i, valEnd + 1))
        } catch {
          // 忽略非法转义字符串
        }
      }
      i = valEnd + 1
    } else if (vCh === '{' || vCh === '[') {
      if (key === 'children' && vCh === '[' && childrenArrStart === -1) {
        childrenArrStart = i
      }
      let depth = 1
      i += 1
      while (i < n && depth > 0) {
        const c = src[i]!
        if (c === '"') {
          const sEnd = scanJsonStringEnd(src, i)
          if (sEnd === -1) {
            i = n
            break
          }
          i = sEnd + 1
          continue
        }
        if (c === '{' || c === '[') depth += 1
        else if (c === '}' || c === ']') depth -= 1
        i += 1
      }
      if (depth > 0) break
    } else {
      const valStart = i
      while (i < n) {
        const c = src[i]!
        if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\r' || c === '\n') break
        i += 1
      }
      // 仅当标量值后面仍有分隔符时才接受，避免在 EOF 截断数字（如 `1234` 被截成 `12`）
      if (i < n && SCALAR_KEYS.has(key)) {
        try {
          obj[key] = JSON.parse(src.slice(valStart, i))
        } catch {
          // 忽略异常字面量
        }
      }
    }
  }

  return { obj: obj as AlgoliaItemJson, childrenArrStart }
}

/**
 * 针对超长热帖（Algolia `/api/v1/items/:id` 超过 256 KB 截断）做严格 O(N) 恢复：
 * - 提取已接收到的顶层标量字段；
 * - 逐条收集截断前完整的顶层评论供 AI 总结使用，仅保留正文非空的评论。
 */
function salvageTruncatedAlgoliaItem(raw: string): { item: AlgoliaItemJson; rawCommentFloor: number } | null {
  const rootScan = scanTopLevelObjectFields(raw, 0)
  if (!rootScan) return null

  const root = rootScan.obj
  const children: AlgoliaItemJson[] = []
  let rawCommentFloor = 0

  if (rootScan.childrenArrStart !== -1) {
    const n = raw.length
    let i = rootScan.childrenArrStart + 1

    while (i < n) {
      i = skipWhitespace(raw, i)
      if (i >= n) break
      const ch = raw[i]!
      if (ch === ',') {
        i += 1
        continue
      }
      if (ch === ']') break
      if (ch !== '{') break

      const objStart = i
      let depth = 1
      i += 1
      while (i < n && depth > 0) {
        const c = raw[i]!
        if (c === '"') {
          const end = scanJsonStringEnd(raw, i)
          if (end === -1) {
            i = n
            break
          }
          i = end + 1
          continue
        }
        if (c === '{' || c === '[') depth += 1
        else if (c === '}' || c === ']') depth -= 1
        i += 1
      }

      if (depth === 0) {
        const parsed = tryParseJsonObject<AlgoliaItemJson>(raw.slice(objStart, i), false)
        if (parsed) {
          children.push(parsed)
        } else {
          const fallback = scanTopLevelObjectFields(raw, objStart)
          if (fallback && typeof fallback.obj.text === 'string' && fallback.obj.text.trim()) {
            children.push(fallback.obj)
          }
        }
      } else {
        // 截断的顶层评论仅当已完整读到正文 text 时才保留
        const partialScan = scanTopLevelObjectFields(raw, objStart)
        if (partialScan && typeof partialScan.obj.text === 'string' && partialScan.obj.text.trim()) {
          children.push(partialScan.obj)
        }
        break
      }
    }

    rawCommentFloor = (raw.slice(rootScan.childrenArrStart + 1).match(/"type"\s*:\s*"comment"/g) ?? []).length
  }

  if (root.id === undefined && !root.title && !root.text && !root.author && children.length === 0) {
    return null
  }
  root.children = children
  return { item: root, rawCommentFloor }
}

/**
 * 拉取官方 Firebase Item 接口（约 500 B），用于补全被 Algolia 256 KB 截断的顶层元信息
 * （title / by / score / time / descendants / text / type / deleted / dead）。
 */
async function fetchFirebaseHnItem(itemId: string, options: ParseRuntimeOptions): Promise<FirebaseFetchResult> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, 5_000)
  if (timeoutMs < 300) return { status: 'error' }

  const url = `https://hacker-news.firebaseio.com/v0/item/${encodeURIComponent(itemId)}.json`
  try {
    const res = await fetchSafeText(url, {
      timeoutMs,
      maxBytes: HN_FIREBASE_MAX_BYTES,
      allowHttp: false,
      headers: {
        accept: 'application/json',
        'user-agent': PLUGIN_USER_AGENT,
      },
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (!res.ok || res.truncated) return { status: 'error' }
    const trimmed = res.text.trim()
    if (!trimmed || trimmed === 'null') return { status: 'not_found' }
    const item = tryParseJsonObject<FirebaseItemJson>(trimmed, false)
    if (!item) return { status: 'error' }
    if (item.deleted === true || item.dead === true) return { status: 'not_found' }
    return { status: 'ok', item }
  } catch {
    return { status: 'error' }
  }
}

/** 迭代遍历统计总评论数，封顶 MAX_COMMENT_NODES 节点以保证 Workers 线性耗时且无深层递归风险 */
function countComments(children: AlgoliaItemJson[] | null | undefined): { count: number; capped: boolean } {
  if (!Array.isArray(children) || children.length === 0) {
    return { count: 0, capped: false }
  }
  const stack: AlgoliaItemJson[] = []
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i]
    if (child && typeof child === 'object') stack.push(child)
  }

  let count = 0
  while (stack.length > 0) {
    if (count >= MAX_COMMENT_NODES) {
      return { count, capped: true }
    }
    const node = stack.pop()!
    count += 1
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        const sub = node.children[i]
        if (sub && typeof sub === 'object') stack.push(sub)
      }
    }
  }
  return { count, capped: false }
}

export async function parseHackerNews(
  target: Extract<ExtractedTarget, { site: 'hackernews' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'Hacker News 解析时间预算已耗尽')
  }

  const apiUrl = `https://hn.algolia.com/api/v1/items/${encodeURIComponent(target.itemId)}`
  const res = await fetchSafeText(apiUrl, {
    timeoutMs,
    maxBytes: HN_API_MAX_BYTES,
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
      notFound: `未找到 Hacker News 条目 #${target.itemId}`,
      rateLimit: 'Hacker News 接口触发限流，请稍后再试',
      upstream: `Hacker News 接口返回异常（HTTP ${res.status}）`,
    })
  }

  let d: AlgoliaItemJson | null = null
  let truncatedComments = false
  let rawCommentFloor = 0

  if (!res.truncated) {
    d = tryParseJsonObject<AlgoliaItemJson>(res.text, false)
  } else {
    const salvaged = salvageTruncatedAlgoliaItem(res.text)
    if (salvaged) {
      d = salvaged.item
      rawCommentFloor = salvaged.rawCommentFloor
      truncatedComments = true
    }
  }

  // 未截断且 Algolia 明确返回空骨架条目（无 title/text/author）→ 判定已删除或不存在
  if (
    !res.truncated &&
    d &&
    !(typeof d.title === 'string' && d.title.trim()) &&
    !(typeof d.text === 'string' && d.text.trim()) &&
    !(typeof d.author === 'string' && d.author.trim())
  ) {
    throw new ParseError('not_found', '该 Hacker News 条目已删除或不存在')
  }

  // Algolia 响应按字母序输出（children 排在 title/points/created_at/type 之前），
  // 当响应被 256 KB 截断或非评论条目缺失 title 时，用官方 Firebase 单条 API（~500 B）补全权威元信息。
  const hasAlgoliaTitle = Boolean(d && typeof d.title === 'string' && d.title.trim())
  const isAlgoliaComment = d?.type === 'comment'
  let firebaseDescendants: number | undefined
  let firebasePublishedAt: string | undefined

  if (res.truncated || !d || (!hasAlgoliaTitle && !isAlgoliaComment)) {
    const fb = await fetchFirebaseHnItem(target.itemId, options)
    if (fb.status === 'not_found') {
      throw new ParseError('not_found', '该 Hacker News 条目已删除或不存在')
    }
    if (fb.status === 'ok') {
      const item = fb.item
      const preservedChildren = d?.children ?? []
      d = {
        ...(d ?? {}),
        id: item.id ?? d?.id ?? target.itemId,
        title: typeof item.title === 'string' && item.title.trim() ? item.title : d?.title ?? null,
        author: typeof item.by === 'string' && item.by.trim() ? item.by : d?.author ?? null,
        points: typeof item.score === 'number' ? item.score : d?.points ?? null,
        text: typeof item.text === 'string' && item.text.trim() ? item.text : d?.text ?? null,
        type: typeof item.type === 'string' && item.type.trim() ? item.type : d?.type ?? null,
        url: typeof item.url === 'string' && item.url.trim() ? item.url : d?.url ?? null,
        children: preservedChildren,
      }
      firebasePublishedAt = unixSecToIsoDate(item.time)
      if (typeof item.descendants === 'number' && Number.isFinite(item.descendants) && item.descendants >= 0) {
        firebaseDescendants = Math.trunc(item.descendants)
      }
    } else if (res.truncated && !hasAlgoliaTitle && !isAlgoliaComment) {
      // 截断后既拿不到 title，也不是明确评论条目，且 Firebase 兜底失败 → 明确报上游异常，绝不误标成「HN 评论」
      throw new ParseError('upstream', 'Hacker News 讨论内容过大，拉取元信息失败')
    }
  }

  if (!d) {
    throw new ParseError('upstream', 'Hacker News 接口返回数据无法解析')
  }

  const author = typeof d.author === 'string' && d.author.trim() ? d.author.trim() : undefined
  const rawTitle = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : undefined
  const storyText = typeof d.text === 'string' && d.text.trim() ? stripHtml(d.text) : ''

  if (!rawTitle && !storyText && !author) {
    throw new ParseError('not_found', '该 Hacker News 条目已删除或不存在')
  }

  const itemId = d.id !== undefined && d.id !== null ? String(d.id) : target.itemId
  const title = rawTitle
    ? normalizeSingleLine(rawTitle, 140)
    : normalizeSingleLine(`HN 评论 · @${author || 'unknown'}`, 140)
  const publishedAt = extractIsoDate(d.created_at) ?? firebasePublishedAt

  const commentStats = countComments(d.children)
  const totalComments =
    firebaseDescendants !== undefined ? firebaseDescendants : Math.max(commentStats.count, rawCommentFloor)
  const hasMoreComments =
    firebaseDescendants === undefined && (commentStats.capped || (truncatedComments && totalComments > 0))

  const metrics: MetricItem[] = []
  const points = typeof d.points === 'number' ? formatCompactCount(d.points) : undefined
  if (points) metrics.push({ label: '热度', value: points })
  if (totalComments > 0 || d.type !== 'comment') {
    const formattedComments = formatCompactCount(totalComments)
    if (formattedComments) {
      metrics.push({
        label: '评论',
        value: hasMoreComments ? `${formattedComments}+` : formattedComments,
      })
    }
  }

  const abstract = storyText ? clipText(storyText, 1000) : undefined

  const topComments: string[] = []
  if (Array.isArray(d.children)) {
    for (const child of d.children) {
      if (!child || typeof child.text !== 'string' || !child.text.trim()) continue
      const plain = stripHtml(child.text)
      if (!plain) continue
      const commentAuthor =
        typeof child.author === 'string' && child.author.trim() ? child.author.trim() : 'anonymous'
      topComments.push(`- @${commentAuthor}: ${clipText(plain, TOP_COMMENT_MAX_CHARS)}`)
      if (topComments.length >= MAX_TOP_COMMENTS) break
    }
  }

  const contextParts: string[] = []
  if (storyText) contextParts.push(storyText)
  if (topComments.length > 0) {
    contextParts.push(`热评摘录：\n${topComments.join('\n')}`)
  }
  const summaryContext = contextParts.length > 0 ? clipText(contextParts.join('\n\n'), 8000) : undefined

  return {
    site: 'hackernews',
    siteLabel: 'Hacker News',
    badge: `#${itemId}`,
    canonicalUrl: `https://news.ycombinator.com/item?id=${encodeURIComponent(itemId)}`,
    canonicalKey: `hackernews:${itemId}`,
    title,
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    ...(summaryContext ? { summaryContext } : {}),
  }
}

export const hackernewsParser: SiteParserModule<'hackernews'> = {
  site: 'hackernews',
  displayName: 'Hacker News',
  parse: parseHackerNews,
  formatCard(data, helpers) {
    const cleanBadge = data.badge.replace(/^HN\s+/i, '')
    const subtitle = `Hacker News · ${cleanBadge}`
    const metaRows: CardMetaRow[] = []

    const authorDateItems: Array<{ label: string; value: string }> = []
    if (data.author) authorDateItems.push({ label: '作者', value: data.author })
    if (data.publishedAt) authorDateItems.push({ label: '时间', value: data.publishedAt })
    const authorDateRow = formatKeyValueRow(authorDateItems, helpers)
    if (authorDateRow) metaRows.push(authorDateRow)

    const dataRow = formatDataMetricsRow(data.metrics, helpers)
    if (dataRow) metaRows.push(dataRow)

    return {
      subtitle,
      summarySubtitle: subtitle,
      metaRows,
      quoteFirst: false,
    }
  },
  summaryPrompt() {
    return '你正在总结一条 Hacker News 讨论帖及其社区热评。请用中文分点输出：1) 讨论主题与背景；2) 社区核心技术观点与争议焦点（综合热评中的洞察、支持与质疑）；3) 精炼结论与参考价值。'
  },
}
