import { clipText, isAsciiAlpha, isHtmlTagBoundary, normalizeSingleLine } from '../html.js'
import { isRestrictedHost } from '../url-safety.js'
import {
  ParseError,
  type CardFormatHelpers,
  type CardMetaRow,
  type MetricItem,
} from './types.js'

export const PLUGIN_USER_AGENT = 'qflarebot-plugin-link-card/0.3 (https://github.com/clown145/qflarebot-plugin-link-card)'

/** GitHub 顶级非仓库保留路径（同时用于 URL 提取过滤与重定向目标防误判） */
export const GITHUB_RESERVED_OWNERS = new Set([
  'about', 'account', 'apps', 'blog', 'codespaces', 'collections', 'contact',
  'customer-stories', 'enterprise', 'events', 'explore', 'features', 'gist',
  'issues', 'join', 'login', 'logout', 'marketplace', 'new', 'notifications',
  'organizations', 'orgs', 'packages', 'pricing', 'pulls', 'readme', 'search',
  'security', 'sessions', 'settings', 'signup', 'site', 'sponsors', 'team',
  'topics', 'trending', 'users',
])

/** 支持单段与多段维基百科语言代码（如 en、zh、simple、zh-classical、zh-min-nan、be-tarask） */
export const WIKI_LANG_PATTERN = '[a-z]{2,12}(?:-[a-z]{2,12}){0,2}'
export const PYPI_PKG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,100}[A-Za-z0-9])?$/
export const CRATE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

const ISO_DATE_RE = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?:$|[T\sZ])/
const VIDEO_EXT_RE = /\.(?:mp4|m3u8|webm)$/i
const MAX_YAML_FRONTMATTER_CHARS = 4096

const PILL_METRIC_LABELS = new Set(['协议', '语言', '状态', '版本', '领域', '类型', '任务', '框架', '平台', 'Python'])

const INLINE_STRIP_TAGS = new Set(['img', 'a', 'span', 'sub', 'sup', 'source'])
const BLOCK_STRIP_TAGS = new Set([
  'div',
  'p',
  'center',
  'br',
  'hr',
  'details',
  'summary',
  'table',
  'thead',
  'tbody',
  'tr',
  'td',
  'th',
  'picture',
])

/**
 * 严格解析 JSON 对象（拒绝截断响应、空文本、数组、null 与原始类型）。
 */
export function tryParseJsonObject<T extends Record<string, unknown>>(
  text: string,
  truncated: boolean,
): T | null {
  if (truncated || !text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    return parsed as T
  } catch {
    return null
  }
}

/** 扫描 JSON 字符串字面量（从起始 `"` 到闭合 `"`），返回闭合引号下标，未闭合返回 -1 */
export function scanJsonStringEnd(src: string, quoteIdx: number): number {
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

export function skipWhitespace(src: string, idx: number): number {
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
 * 严格 O(N) 提取顶层 JSON 对象中指定键对应的完整子对象（如 PyPI 4 MB 截断响应前部的 `"info": { ... }`）。
 * 跳过字符串字面量与转义符，精准匹配大括号配对后局部 `JSON.parse`，彻底避免截断响应失败。
 */
export function extractTopLevelJsonSubObject<T extends Record<string, unknown>>(
  text: string,
  fieldName: string,
): T | null {
  const n = text.length
  let i = skipWhitespace(text, 0)
  if (i >= n || text.charCodeAt(i) !== 123 /* '{' */) return null
  i += 1

  const readJsonString = (): string | null => {
    if (i >= n || text.charCodeAt(i) !== 34 /* '"' */) return null
    const end = scanJsonStringEnd(text, i)
    if (end === -1) return null
    const raw = text.slice(i, end + 1)
    i = end + 1
    try {
      const v: unknown = JSON.parse(raw)
      return typeof v === 'string' ? v : null
    } catch {
      return null
    }
  }

  const skipBalanced = (): number => {
    i = skipWhitespace(text, i)
    if (i >= n) return -1
    const first = text.charCodeAt(i)
    if (first === 34 /* '"' */) {
      const end = scanJsonStringEnd(text, i)
      if (end === -1) return -1
      i = end + 1
      return i
    }
    if (first === 123 /* '{' */ || first === 91 /* '[' */) {
      let depth = 0
      while (i < n) {
        const ch = text.charCodeAt(i)
        if (ch === 34 /* '"' */) {
          const end = scanJsonStringEnd(text, i)
          if (end === -1) return -1
          i = end + 1
          continue
        }
        if (ch === 123 || ch === 91) {
          depth += 1
        } else if (ch === 125 || ch === 93) {
          depth -= 1
          if (depth === 0) {
            i += 1
            return i
          }
        }
        i += 1
      }
      return -1
    }
    while (i < n) {
      const ch = text.charCodeAt(i)
      if (ch === 44 /* ',' */ || ch === 125 /* '}' */ || ch <= 32) break
      i += 1
    }
    return i
  }

  while (i < n) {
    i = skipWhitespace(text, i)
    if (i >= n || text.charCodeAt(i) === 125 /* '}' */) return null
    const key = readJsonString()
    if (key === null) return null
    i = skipWhitespace(text, i)
    if (i >= n || text.charCodeAt(i) !== 58 /* ':' */) return null
    i = skipWhitespace(text, i + 1)
    if (key === fieldName) {
      if (i >= n || text.charCodeAt(i) !== 123 /* '{' */) return null
      const objStart = i
      const objEnd = skipBalanced()
      if (objEnd === -1) return null
      return tryParseJsonObject<T>(text.slice(objStart, objEnd), false)
    }
    if (skipBalanced() === -1) return null
    i = skipWhitespace(text, i)
    if (i < n && text.charCodeAt(i) === 44 /* ',' */) {
      i += 1
    }
  }
  return null
}

/** 返回首个非空字符串（去除首尾空白）。 */
export function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

/** 严格提取 ISO-8601 日期前缀（YYYY-MM-DD），拒绝非法日期与客户端伪造字符串。 */
export function extractIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const m = ISO_DATE_RE.exec(raw.trim())
  return m?.[1]
}

/** 将正数 Unix 秒级时间戳安全转换为 ISO 日期前缀（YYYY-MM-DD）。 */
export function unixSecToIsoDate(sec: unknown): string | undefined {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return undefined
  const date = new Date(sec * 1000)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10)
}

/** 收集并按大小写不敏感去重标签，拼成 `tag1 / tag2` 形式。 */
export function collectUniqueTags(
  items: Iterable<unknown>,
  options: {
    limit?: number
    maxChars?: number
    exclude?: Iterable<string | null | undefined>
    skip?: (lowerTag: string) => boolean
  } = {},
): string | undefined {
  const limit = options.limit ?? 5
  const excluded = new Set<string>()
  if (options.exclude) {
    for (const v of options.exclude) {
      if (typeof v === 'string' && v.trim()) {
        excluded.add(v.trim().toLowerCase())
      }
    }
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    if (typeof raw !== 'string') continue
    const tag = options.maxChars !== undefined ? normalizeSingleLine(raw, options.maxChars) : raw.trim()
    if (!tag) continue
    const lower = tag.toLowerCase()
    if (excluded.has(lower) || seen.has(lower) || options.skip?.(lower)) continue
    seen.add(lower)
    out.push(tag)
    if (out.length >= limit) break
  }
  return out.length > 0 ? out.join(' / ') : undefined
}

/**
 * 从候选图片地址中选取首个合法 HTTPS 且命中官方图床域名后缀的链接，
 * 拒绝携带凭据、非 HTTPS、私网主机或视频文件扩展名的地址。
 */
export function pickAllowedHttpsImage(
  candidates: ReadonlyArray<unknown>,
  allowedSuffixes: readonly string[],
): string | undefined {
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue
      const host = parsed.hostname.replace(/\.+$/, '').toLowerCase()
      if (isRestrictedHost(host)) continue
      if (!allowedSuffixes.some((suffix) => host.endsWith(suffix))) continue
      if (VIDEO_EXT_RE.test(parsed.pathname)) continue
      return parsed.href
    } catch {
      // 忽略无效图片地址
    }
  }
  return undefined
}

/** 格式化作者列表：超出 cap 时截断并附加 `et al. (N)` / `et al. (N+)`。 */
export function formatAuthorList(
  names: readonly string[],
  cap = 4,
  hasMore = false,
): string | undefined {
  const clean = names.map((n) => n.trim()).filter(Boolean)
  if (clean.length === 0) return undefined
  if (clean.length <= cap && !hasMore) {
    return clean.join(', ')
  }
  const countLabel = hasMore ? `${clean.length}+` : String(clean.length)
  return `${clean.slice(0, cap).join(', ')} et al. (${countLabel})`
}

export function mapHttpStatusToParseError(
  status: number,
  messages: { notFound: string; blocked?: string; rateLimit?: string; upstream: string },
): ParseError {
  if (status === 404) {
    return new ParseError('not_found', messages.notFound)
  }
  if ((status === 401 || status === 403) && messages.blocked) {
    return new ParseError('blocked', messages.blocked)
  }
  if (status === 429) {
    return new ParseError('rate_limit', messages.rateLimit ?? messages.upstream)
  }
  return new ParseError('upstream', messages.upstream)
}

/**
 * 剥离文档开头的 YAML Frontmatter，并将扫描上限封顶为 4096 字符，
 * 避免正文中的 `---` 分隔线在无闭合 frontmatter 时把整篇文档吞掉。
 */
function stripYamlFrontmatter(raw: string): string {
  const input = raw.replace(/^\uFEFF/, '')
  if (!/^---\r?\n/.test(input)) return input
  const head = input.slice(0, MAX_YAML_FRONTMATTER_CHARS)
  const m = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/.exec(head)
  if (!m) return input
  return input.slice(m[0].length)
}

/** 严格 O(N) 线性移除 HTML 注释块 `<!-- ... -->`（未闭合时直接停止，无回溯）。 */
function stripHtmlCommentsLinear(str: string): string {
  if (!str.includes('<!--')) return str
  const parts: string[] = []
  let cursor = 0
  while (cursor < str.length) {
    const start = str.indexOf('<!--', cursor)
    if (start === -1) {
      parts.push(str.slice(cursor))
      break
    }
    parts.push(str.slice(cursor, start))
    const end = str.indexOf('-->', start + 4)
    if (end === -1) {
      // 未闭合注释：丢弃剩余注释体并立即终止，保持严格 O(N)
      break
    }
    cursor = end + 3
  }
  return parts.join('')
}

/** 严格 O(N) 线性移除指定成对 HTML 块（如 `<picture>...</picture>`），大小写不敏感。 */
function stripTagBlockLinear(str: string, tagName: string): string {
  if (!str.includes('<')) return str
  const lower = tagName.toLowerCase()
  const tagLen = lower.length
  const parts: string[] = []
  let cursor = 0
  let searchPos = 0
  const n = str.length

  while (searchPos < n) {
    const lt = str.indexOf('<', searchPos)
    if (lt === -1) break
    if (
      lt + 1 + tagLen < n &&
      str.slice(lt + 1, lt + 1 + tagLen).toLowerCase() === lower &&
      isHtmlTagBoundary(str[lt + 1 + tagLen])
    ) {
      const openEnd = str.indexOf('>', lt + 1 + tagLen)
      if (openEnd === -1) break
      // 自闭合 `<picture .../>`
      if (str[openEnd - 1] === '/') {
        parts.push(str.slice(cursor, lt))
        cursor = openEnd + 1
        searchPos = cursor
        continue
      }
      // 线性查找对应的 `</tagName...>`
      let closePos = openEnd + 1
      let closeEnd = -1
      while (closePos < n) {
        const clt = str.indexOf('</', closePos)
        if (clt === -1) break
        if (
          clt + 2 + tagLen < n &&
          str.slice(clt + 2, clt + 2 + tagLen).toLowerCase() === lower &&
          isHtmlTagBoundary(str[clt + 2 + tagLen])
        ) {
          const cgt = str.indexOf('>', clt + 2 + tagLen)
          if (cgt !== -1) {
            closeEnd = cgt
          }
          break
        }
        closePos = clt + 2
      }
      if (closeEnd === -1) {
        // 后续已不存在闭合 `</tagName>`，立即终止扫描保证 O(N)
        break
      }
      parts.push(str.slice(cursor, lt))
      cursor = closeEnd + 1
      searchPos = cursor
      continue
    }
    searchPos = lt + 1
  }

  if (cursor === 0) return str
  parts.push(str.slice(cursor))
  return parts.join('')
}

/**
 * 严格 O(N) 线性移除嵌套徽章图片链接 `[![alt](img)](link)` 与独立图片 `![alt](img)`：
 * 先用单趟栈预计算同行 `(` → `)` 匹配表，使任意对抗输入（如 `"[![](".repeat(12000)`）均为 O(1) 判定。
 */
function stripMarkdownImagesLinear(str: string): string {
  if (!str.includes('![')) return str
  const n = str.length
  const parenMatch = new Map<number, number>()
  const stack: number[] = []
  for (let i = 0; i < n; i += 1) {
    const ch = str[i]!
    if (ch === '(') {
      stack.push(i)
    } else if (ch === ')') {
      const open = stack.pop()
      if (open !== undefined) parenMatch.set(open, i)
    } else if (ch === '\r' || ch === '\n') {
      stack.length = 0
    }
  }

  const findCloseBracketSameLine = (start: number): number => {
    let j = start
    while (j < n) {
      const ch = str[j]!
      if (ch === ']') return j
      if (ch === '[' || ch === '\r' || ch === '\n') return -1
      j += 1
    }
    return -1
  }

  const parts: string[] = []
  let cursor = 0
  let i = 0
  while (i < n) {
    // 1) 嵌套徽章图片链接 `[![alt](img)](link)`
    if (str[i] === '[' && i + 2 < n && str[i + 1] === '!' && str[i + 2] === '[') {
      const altEnd = findCloseBracketSameLine(i + 3)
      if (altEnd !== -1 && altEnd + 1 < n && str[altEnd + 1] === '(') {
        const imgEnd = parenMatch.get(altEnd + 1)
        if (imgEnd !== undefined && imgEnd + 2 < n && str[imgEnd + 1] === ']' && str[imgEnd + 2] === '(') {
          const linkEnd = parenMatch.get(imgEnd + 2)
          if (linkEnd !== undefined) {
            parts.push(str.slice(cursor, i))
            cursor = linkEnd + 1
            i = cursor
            continue
          }
        }
      }
    }
    // 2) 独立图片 `![alt](img)`
    if (str[i] === '!' && i + 1 < n && str[i + 1] === '[') {
      const altEnd = findCloseBracketSameLine(i + 2)
      if (altEnd !== -1 && altEnd + 1 < n && str[altEnd + 1] === '(') {
        const imgEnd = parenMatch.get(altEnd + 1)
        if (imgEnd !== undefined) {
          parts.push(str.slice(cursor, i))
          cursor = imgEnd + 1
          i = cursor
          continue
        }
      }
    }
    i += 1
  }

  if (cursor === 0) return str
  parts.push(str.slice(cursor))
  return parts.join('')
}

/** 严格 O(N) 线性移除排版/图片 HTML 标签（内联标签不引入伪换行，块级标签换为 `\n`）。 */
function stripLayoutHtmlTagsLinear(str: string): string {
  if (!str.includes('<')) return str
  const n = str.length
  const parts: string[] = []
  let cursor = 0
  let searchPos = 0
  let cachedGt = -1

  while (searchPos < n) {
    const lt = str.indexOf('<', searchPos)
    if (lt === -1) break
    let p = lt + 1
    if (p < n && str[p] === '/') p += 1
    const nameStart = p
    while (p < n && p - nameStart < 12 && isAsciiAlpha(str.charCodeAt(p))) {
      p += 1
    }
    if (p > nameStart && p < n && isHtmlTagBoundary(str[p])) {
      const name = str.slice(nameStart, p).toLowerCase()
      const isInline = INLINE_STRIP_TAGS.has(name)
      const isBlock = !isInline && BLOCK_STRIP_TAGS.has(name)
      if (isInline || isBlock) {
        if (cachedGt < p) {
          cachedGt = str.indexOf('>', p)
        }
        if (cachedGt === -1) break
        parts.push(str.slice(cursor, lt))
        if (isBlock) parts.push('\n')
        cursor = cachedGt + 1
        searchPos = cursor
        continue
      }
    }
    searchPos = lt + 1
  }

  if (cursor === 0) return str
  parts.push(str.slice(cursor))
  return parts.join('')
}

/** 清洗 README 中的徽章图、HTML 排版标签与注释块，严格 O(N) 线性扫描以保护 Workers CPU 预算。 */
export function cleanReadmeForSummary(
  raw: string,
  opts?: { stripYamlFrontmatter?: boolean },
): string {
  const source = opts?.stripYamlFrontmatter ? stripYamlFrontmatter(raw) : raw
  let cleaned = stripHtmlCommentsLinear(source)
  cleaned = stripMarkdownImagesLinear(cleaned)
  cleaned = stripTagBlockLinear(cleaned, 'picture')
  cleaned = stripLayoutHtmlTagsLinear(cleaned)
  cleaned = cleaned
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return clipText(cleaned || source.trim(), 9000)
}

/** 生成 `- **数据**：Star 4.8k ｜ Fork 1.7k ｜ 协议 \`MIT\`` 行（无嵌套加粗，跳过空值胶囊）。 */
export function formatDataMetricsRow(
  metrics: readonly MetricItem[],
  helpers: CardFormatHelpers,
): CardMetaRow | null {
  const mdParts: string[] = []
  const plainParts: string[] = []
  for (const m of metrics) {
    if (PILL_METRIC_LABELS.has(m.label)) {
      const pill = helpers.formatCodePill(m.value)
      if (!pill) continue
      const cleanPlain = m.value.replace(/[`\r\n]+/g, '').trim()
      mdParts.push(`${helpers.escapeMarkdown(m.label)} ${pill}`)
      plainParts.push(`${m.label} ${cleanPlain}`)
    } else {
      const val = m.value.trim()
      if (!val) continue
      mdParts.push(`${helpers.escapeMarkdown(m.label)} ${helpers.escapeMarkdown(val)}`)
      plainParts.push(`${m.label} ${val}`)
    }
  }
  if (mdParts.length === 0) return null
  return {
    md: `- **数据**：${mdParts.join(' ｜ ')}`,
    plain: `数据：${plainParts.join(' | ')}`,
  }
}

/** 生成统一 `- **标签**：值` 结构的独立属性行（支持同行多组属性用 `｜` 分隔，跳过空值胶囊）。 */
export function formatKeyValueRow(
  items: readonly MetricItem[],
  helpers: CardFormatHelpers,
): CardMetaRow | null {
  const mdParts: string[] = []
  const plainParts: string[] = []
  for (const item of items) {
    if (PILL_METRIC_LABELS.has(item.label)) {
      const pill = helpers.formatCodePill(item.value)
      if (!pill) continue
      const cleanPlain = item.value.replace(/[`\r\n]+/g, '').trim()
      mdParts.push(`**${helpers.escapeMarkdown(item.label)}**：${pill}`)
      plainParts.push(`${item.label}：${cleanPlain}`)
    } else {
      const val = item.value.trim()
      if (!val) continue
      mdParts.push(`**${helpers.escapeMarkdown(item.label)}**：${helpers.escapeMarkdown(val)}`)
      plainParts.push(`${item.label}：${val}`)
    }
  }
  if (mdParts.length === 0) return null
  return {
    md: `- ${mdParts.join(' ｜ ')}`,
    plain: plainParts.join(' | '),
  }
}

/** 生成 `- **标签**：\`tag1\` \`tag2\`` 行。 */
export function formatTagPillsRow(
  category: string | undefined,
  helpers: CardFormatHelpers,
): CardMetaRow | null {
  if (!category) return null
  const pills = helpers.formatTagPills(category)
  if (!pills.md) return null
  return {
    md: `- **标签**：${pills.md}`,
    plain: `标签：${pills.plain}`,
  }
}
