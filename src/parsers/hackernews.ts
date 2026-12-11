import { clipText, formatCompactCount, normalizeSingleLine, stripHtml } from '../html.js'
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

const HN_API_MAX_BYTES = 256 * 1024
const MAX_COMMENT_NODES = 5_000
const MAX_TOP_COMMENTS = 5
const TOP_COMMENT_MAX_CHARS = 400

interface AlgoliaItemJson {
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

function extractIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : undefined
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
 * 线性定位当前 JSON 对象顶层的 `"children": [` 键起始位置与数组 `[` 起始位置。
 */
function findChildrenArrayInObject(src: string): { keyStart: number; arrStart: number } | null {
  const start = skipWhitespace(src, 0)
  if (start >= src.length || src[start] !== '{') return null

  let i = start + 1
  let depth = 1
  const n = src.length

  while (i < n && depth > 0) {
    const ch = src[i]!
    if (ch === '"') {
      const end = scanJsonStringEnd(src, i)
      if (end === -1) return null
      if (depth === 1 && src.slice(i + 1, end) === 'children') {
        const colonIdx = skipWhitespace(src, end + 1)
        if (colonIdx < n && src[colonIdx] === ':') {
          const valIdx = skipWhitespace(src, colonIdx + 1)
          if (valIdx < n && src[valIdx] === '[') {
            return { keyStart: i, arrStart: valIdx }
          }
        }
      }
      i = end + 1
      continue
    }
    if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') depth -= 1
    i += 1
  }
  return null
}

function parsePrefixObjectBeforeKey(src: string, keyStart: number): AlgoliaItemJson | null {
  let prefix = src.slice(0, keyStart).trimEnd()
  if (prefix.endsWith(',')) {
    prefix = prefix.slice(0, -1)
  }
  try {
    const parsed = JSON.parse(`${prefix}}`) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as AlgoliaItemJson) : null
  } catch {
    return null
  }
}

/**
 * 针对超长热帖（Algolia `/api/v1/items/:id` 超过 256 KB 截断）做严格 O(N) 前缀恢复：
 * 保留帖子主信息与截断前完整/首条顶层评论，避免热门大帖因字节上限直接报错。
 */
function salvageTruncatedAlgoliaItem(raw: string): { item: AlgoliaItemJson; rawCommentFloor: number } | null {
  const loc = findChildrenArrayInObject(raw)
  if (!loc) return null

  const root = parsePrefixObjectBeforeKey(raw, loc.keyStart)
  if (!root) return null

  const children: AlgoliaItemJson[] = []
  const n = raw.length
  let i = loc.arrStart + 1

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
      try {
        const child = JSON.parse(raw.slice(objStart, i)) as AlgoliaItemJson
        if (child && typeof child === 'object') {
          children.push(child)
        }
      } catch {
        // 忽略单个异常子节点
      }
    } else {
      // 当前顶层评论因子评论过多被截断，尝试恢复该顶层评论自身头部字段
      const partialSlice = raw.slice(objStart)
      const childLoc = findChildrenArrayInObject(partialSlice)
      if (childLoc) {
        const partialChild = parsePrefixObjectBeforeKey(partialSlice, childLoc.keyStart)
        if (partialChild) children.push(partialChild)
      }
      break
    }
  }

  root.children = children
  const rawCommentFloor = (raw.slice(loc.arrStart + 1).match(/"type"\s*:\s*"comment"/g) ?? []).length
  return { item: root, rawCommentFloor }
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
    headers: { accept: 'application/json' },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (!res.ok) {
    if (res.status === 404) {
      throw new ParseError('not_found', `未找到 Hacker News 条目 #${target.itemId}`)
    }
    if (res.status === 429) {
      throw new ParseError('rate_limit', 'Hacker News 接口触发限流，请稍后再试')
    }
    throw new ParseError('upstream', `Hacker News 接口返回异常（HTTP ${res.status}）`)
  }

  let d: AlgoliaItemJson | null = null
  let truncatedComments = false
  let rawCommentFloor = 0

  if (!res.truncated) {
    try {
      const parsed = JSON.parse(res.text) as unknown
      if (parsed && typeof parsed === 'object') {
        d = parsed as AlgoliaItemJson
      }
    } catch {
      d = null
    }
  } else {
    const salvaged = salvageTruncatedAlgoliaItem(res.text)
    if (salvaged) {
      d = salvaged.item
      rawCommentFloor = salvaged.rawCommentFloor
      truncatedComments = true
    }
  }

  if (!d || (d.id === undefined && !d.title && !d.text)) {
    throw new ParseError('upstream', 'Hacker News 接口返回数据无法解析')
  }

  const itemId = d.id !== undefined && d.id !== null ? String(d.id) : target.itemId
  const author = typeof d.author === 'string' && d.author.trim() ? d.author.trim() : undefined
  const rawTitle = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : undefined
  const title = rawTitle
    ? normalizeSingleLine(rawTitle, 140)
    : normalizeSingleLine(`HN 评论 · @${author || 'unknown'}`, 140)
  const publishedAt = extractIsoDate(d.created_at)

  const commentStats = countComments(d.children)
  const totalComments = Math.max(commentStats.count, rawCommentFloor)
  const hasMoreComments = commentStats.capped || (truncatedComments && totalComments > 0)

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

  const storyText = typeof d.text === 'string' && d.text.trim() ? stripHtml(d.text) : ''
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
    badge: `HN #${itemId}`,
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
  summaryPrompt() {
    return '你正在总结一条 Hacker News 讨论帖及其社区热评。请用中文分点输出：1) 讨论主题与背景；2) 社区核心技术观点与争议焦点（综合热评中的洞察、支持与质疑）；3) 精炼结论与参考价值。'
  },
}
