/**
 * 零依赖轻量 HTML / XML / Markdown 与 QQ 安全文本工具，严格线性扫描以保护 Workers Free 10 ms CPU 预算。
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  rarr: '→',
  larr: '←',
  times: '×',
  middot: '·',
  copy: '©',
}

/** 预编译 <meta> 常用属性正则，避免解析循环内反复动态编译 */
const ATTR_PROPERTY_RE = /\bproperty\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i
const ATTR_NAME_RE = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i
const ATTR_ITEMPROP_RE = /\bitemprop\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i
const ATTR_CONTENT_RE = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i

function readAttrByRe(tag: string, re: RegExp): string | undefined {
  const m = re.exec(tag)
  if (!m) return undefined
  const raw = m[1] ?? m[2] ?? m[3]
  return raw !== undefined ? decodeHtmlEntities(raw).trim() : undefined
}

export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes('&')) return input
  return input.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z]{2,10}));/g, (full, hex, dec, named) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (dec) {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (named) {
      return NAMED_ENTITIES[named.toLowerCase()] ?? full
    }
    return full
  })
}

const HTML_BLOCK_NEWLINE_TAGS = new Set([
  'br',
  'p',
  'div',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'tr',
])

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isHtmlTagNameChar(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 48 && code <= 57) || code === 45 /* '-' */ || code === 58 /* ':' */
}

function isHtmlTagBoundary(ch: string | undefined): boolean {
  return ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

function findClosingRawTagEnd(html: string, from: number, tagName: 'script' | 'style'): number {
  const len = tagName.length
  const n = html.length
  let pos = from
  while (pos < n) {
    const clt = html.indexOf('</', pos)
    if (clt === -1) return -1
    if (
      clt + 2 + len <= n &&
      html.slice(clt + 2, clt + 2 + len).toLowerCase() === tagName &&
      (clt + 2 + len === n || isHtmlTagBoundary(html[clt + 2 + len]))
    ) {
      const gt = html.indexOf('>', clt + 2 + len)
      return gt !== -1 ? gt + 1 : n
    }
    pos = clt + 2
  }
  return -1
}

/** 严格 O(N) 线性剥离真实 HTML 标签/注释/声明与 `<script>`/`<style>` 块，完整保留正文中的 `<` / `>` 比较符号。 */
export function stripHtml(html: string): string {
  if (!html) return ''
  const n = html.length
  const parts: string[] = []
  let cursor = 0
  let searchPos = 0
  let cachedGt = -1

  while (searchPos < n) {
    const lt = html.indexOf('<', searchPos)
    if (lt === -1) break
    if (cachedGt <= lt) {
      cachedGt = html.indexOf('>', lt + 1)
    }
    if (cachedGt === -1) {
      break
    }

    const nextCh = html[lt + 1]
    if (nextCh === '!' || nextCh === '?') {
      parts.push(html.slice(cursor, lt))
      if (html.startsWith('<!--', lt)) {
        const commentEnd = html.indexOf('-->', lt + 4)
        if (commentEnd === -1) {
          cursor = n
          break
        }
        cursor = commentEnd + 3
      } else {
        cursor = cachedGt + 1
      }
      searchPos = cursor
      continue
    }

    let p = lt + 1
    const isClosing = p < n && html[p] === '/'
    if (isClosing) p += 1
    const nameStart = p
    if (p < n && isAsciiAlpha(html.charCodeAt(p))) {
      p += 1
      while (p < n && p - nameStart < 24 && isHtmlTagNameChar(html.charCodeAt(p))) {
        p += 1
      }
    }
    const hasTagBoundary = p > nameStart && isHtmlTagBoundary(html[p])
    if (!hasTagBoundary) {
      // 非 HTML 标签（如 `p < 0.05 and accuracy > 0.95` 或 `length < 512 -> filtered`）：保留字面 `<`
      searchPos = lt + 1
      continue
    }

    const tagName = html.slice(nameStart, p).toLowerCase()
    parts.push(html.slice(cursor, lt))

    if (!isClosing && (tagName === 'script' || tagName === 'style')) {
      parts.push(' ')
      const closeEnd = findClosingRawTagEnd(html, cachedGt + 1, tagName)
      if (closeEnd === -1) {
        cursor = n
        break
      }
      cursor = closeEnd
      searchPos = cursor
      continue
    }

    if (HTML_BLOCK_NEWLINE_TAGS.has(tagName)) {
      parts.push('\n')
    }
    cursor = cachedGt + 1
    searchPos = cursor
  }

  if (cursor < n) {
    parts.push(html.slice(cursor))
  }

  const plain = decodeHtmlEntities(parts.join(''))
  return plain
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface PageMeta {
  title?: string
  description?: string
  image?: string
  author?: string
  siteName?: string
}

/** 从 HTML 头部（前 ~128 KB）轻量提取 title 与常见 OG / Twitter / description meta 标签 */
export function extractPageMeta(html: string): PageMeta {
  const meta: PageMeta = {}
  const map = new Map<string, string>()

  const metaRe = /<meta\b[^>]{1,1500}>/gi
  let m: RegExpExecArray | null
  let count = 0
  while ((m = metaRe.exec(html)) !== null && count < 120) {
    count += 1
    const tag = m[0]
    const key = (
      readAttrByRe(tag, ATTR_PROPERTY_RE) ??
      readAttrByRe(tag, ATTR_NAME_RE) ??
      readAttrByRe(tag, ATTR_ITEMPROP_RE)
    )?.toLowerCase()
    const content = readAttrByRe(tag, ATTR_CONTENT_RE)
    if (key && content && !map.has(key)) {
      map.set(key, content)
    }
  }

  const titleMatch = /<title\b[^>]*>([\s\S]{1,400}?)<\/title>/i.exec(html)
  const docTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]!).replace(/\s+/g, ' ').trim() : undefined

  const title = map.get('og:title') ?? map.get('twitter:title') ?? map.get('name') ?? docTitle
  const description = map.get('og:description') ?? map.get('twitter:description') ?? map.get('description')
  const image = map.get('og:image') ?? map.get('twitter:image') ?? map.get('image')
  const author = map.get('author') ?? map.get('article:author')
  const siteName = map.get('og:site_name')

  if (title) meta.title = title
  if (description) meta.description = description
  if (image) meta.image = image
  if (author) meta.author = author
  if (siteName) meta.siteName = siteName
  return meta
}

export function extractXmlTag(xml: string, tag: string): string | undefined {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'i')
  const m = re.exec(xml)
  return m ? decodeHtmlEntities(m[1]!).trim() : undefined
}

export function extractXmlTags(xml: string, tag: string, limit = 20): string[] {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'gi')
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null && out.length < limit) {
    const val = decodeHtmlEntities(m[1]!).trim()
    if (val) out.push(val)
  }
  return out
}

export function clipText(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  if (maxChars <= 0 || clean.length <= maxChars) return clean
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`
}

export function normalizeSingleLine(text: string, maxChars = 160): string {
  return clipText(text.replace(/\s+/g, ' ').trim(), maxChars)
}

export function formatCompactCount(n: number | undefined): string | undefined {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return undefined
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(n))
}

export function escapeMarkdown(text: string): string {
  return text
    .replace(/([\\`*_~[\]<>|])/g, '\\$1')
    .replace(/^([ \t]*)(#{1,6})(?=\s|$)/gm, '$1\\$2')
}

/**
 * 严格 O(N) 线性状态机剥离 Markdown 图片 `![alt](target)` 与链接 `[label](target)`：
 * - 单趟栈预计算不含空白/换行的平衡 `(` → `)` 匹配表，天然支持多层平衡括号（如 Wikipedia `Foo_(bar)`）；
 * - 遇到大量未闭合 `[a](` 对抗输入时为 O(1) 查表判定，绝不退化为 O(N²)。
 */
function stripMarkdownLinksAndImages(text: string): string {
  if (!text.includes('](')) return text
  const n = text.length
  const parenMatch = new Map<number, number>()
  const stack: number[] = []
  for (let idx = 0; idx < n; idx += 1) {
    const ch = text[idx]!
    if (ch === '(') {
      stack.push(idx)
    } else if (ch === ')') {
      const open = stack.pop()
      if (open !== undefined) parenMatch.set(open, idx)
    } else if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      stack.length = 0
    }
  }

  const parts: string[] = []
  let cursor = 0
  let i = 0

  while (i < n) {
    const isImage = text[i] === '!' && i + 1 < n && text[i + 1] === '['
    const bracketStart = isImage ? i + 1 : text[i] === '[' ? i : -1
    if (bracketStart === -1) {
      i += 1
      continue
    }

    // 查找匹配的 `]`（不允许跨行或再嵌套未闭合 `[`）
    let j = bracketStart + 1
    while (j < n && text[j] !== ']' && text[j] !== '\n' && text[j] !== '[') {
      j += 1
    }
    if (j < n && text[j] === ']' && j + 1 < n && text[j + 1] === '(') {
      const closeParen = parenMatch.get(j + 1)
      const label = text.slice(bracketStart + 1, j)
      if (closeParen !== undefined && closeParen >= j + 2 && (isImage || label.length > 0)) {
        parts.push(text.slice(cursor, i), isImage ? label.trim() : label)
        cursor = closeParen + 1
        i = cursor
        continue
      }
    }

    // 若因遇到内层 `[` 中止，直接跳到该 `[`（或其前导 `!`），避免重复扫描区间
    i = j < n && text[j] === '[' ? (j > i + 1 && text[j - 1] === '!' ? j - 1 : j) : i + 1
  }

  if (cursor === 0) return text
  parts.push(text.slice(cursor))
  return parts.join('')
}

/**
 * 裸域名清洗（两档 TLD + 严格尾部边界，兼顾 QQ 外链防拒、O(N) 性能与技术文本零误伤）：
 * - `www.` 前缀：显式网址形态；
 * - 强网页后缀（com/cn/org/gov/edu/xyz/site/wiki/tv/blog/online/store/shop）：允许 `domain.tld` + 严格尾边界；
 * - 短/易与代码冲突后缀（net/io/dev/ai/app/co/me/sh/cc/top/info/pro/be/gl/de/fr/ru 等）：仅在后跟 `/path` 时视为链接，
 *   确保 `vite.config.ts`、`torch.compile`、`git.commit`、`console.info(123)`、`logger.ctx.info`、`deploy.sh`、`main.cc`、`ctx.ai`、`std.io`、`window.top`、`Node.js`、`v1.2.3` 全部原样保留。
 */
const STRONG_WEB_TLDS = 'com|cn|org|gov|edu|xyz|site|wiki|tv|blog|online|store|shop'
const CONTEXTUAL_WEB_TLDS =
  'net|io|dev|ai|app|co|me|sh|cc|gg|ly|be|gl|de|fr|ru|jp|uk|kr|hk|tw|info|biz|pro|top|vip|tech|cloud'

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const URL_PATH_CHARS = `[^\\s<>()'"\\x60\\]\\u3000-\\u303f\\uff00-\\uffef\\u4e00-\\u9fff]+`
const TAIL_BOUNDARY = '(?![a-z0-9_\\-(]|\\.[a-z0-9])'

// 1) www. 开头的任意裸域名（至少两段，上限 6 段防超长回溯）
const WWW_DOMAIN_RE = new RegExp(
  `(?<![\\w@/.-])www\\.${LABEL}(?:\\.${LABEL}){1,5}(?::\\d{2,5})?(?:\\/${URL_PATH_CHARS})?${TAIL_BOUNDARY}`,
  'gi',
)
// 2) 强网页 TLD 裸域名（允许句末句号，拒绝后接字母/数字/下划线/连字符/左括号或 `.ext`）
const STRONG_DOMAIN_RE = new RegExp(
  `(?<![\\w@/.-])${LABEL}(?:\\.${LABEL}){0,4}\\.(?:${STRONG_WEB_TLDS})(?::\\d{2,5})?(?:\\/${URL_PATH_CHARS})?${TAIL_BOUNDARY}`,
  'gi',
)
// 3) 短/技术冲突 TLD：仅在明确携带 `/path` 时视为裸链接（如 github.io/repo、t.co/abc、youtu.be/xyz）
const CONTEXTUAL_DOMAIN_RE = new RegExp(
  `(?<![\\w@/.-])${LABEL}(?:\\.${LABEL}){0,4}\\.(?:${CONTEXTUAL_WEB_TLDS})(?::\\d{2,5})?\\/${URL_PATH_CHARS}${TAIL_BOUNDARY}`,
  'gi',
)

function replaceUrlKeepingTrailingPunct(match: string): string {
  const tail = /[.,;:!?]+$/.exec(match)?.[0] ?? ''
  return `[链接]${tail}`
}

/**
 * 统一 QQ 出站文本消毒（用于卡片元数据/摘要与 AI 总结）：
 * 1. 线性时间剥离 Markdown 图片与任意 scheme 超链接（无 ReDoS）；
 * 2. 清洗裸 http(s)/mqqapi/ftp/javascript URL 及易触发 QQ 审核的裸域名（不误伤常见技术词与文件名）；
 * 3. 过滤 QQ 专有指令标签（<qqbot-...>）与伪造提及标签（<@...> / @全体成员），阻断 Prompt Injection。
 */
export function sanitizeForQQText(text: string): string {
  if (!text) return ''

  return stripMarkdownLinksAndImages(text)
    // 过滤 QQ 专有指令 / 提及标记与 @全体
    .replace(/<qqbot-[^>]*>/gi, '')
    .replace(/<@!?[^>]*>/g, '')
    .replace(/@(?:全体成员|everyone\b)/gi, '[提及]')
    // 显式协议链接（http/https/mqqapi/ftp/javascript 等）
    .replace(/\b(?:https?|mqqapi|ftp|javascript):\/\/[^\s<>()'"`\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]*/gi, replaceUrlKeepingTrailingPunct)
    .replace(/\b(?:mqqapi|javascript):[^\s<>()'"`\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi, replaceUrlKeepingTrailingPunct)
    // 分档裸域名脱敏
    .replace(WWW_DOMAIN_RE, replaceUrlKeepingTrailingPunct)
    .replace(STRONG_DOMAIN_RE, replaceUrlKeepingTrailingPunct)
    .replace(CONTEXTUAL_DOMAIN_RE, replaceUrlKeepingTrailingPunct)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 清理 LLM 总结输出：在统一外链/标签消毒基础上补齐因 max_tokens 截断留下的未闭合代码围栏 */
export function sanitizeSummaryForQQ(text: string): string {
  let clean = sanitizeForQQText(text)
  const fenceCount = (clean.match(/```/g) ?? []).length
  if (fenceCount % 2 === 1) {
    clean = `${clean}\n\`\`\``
  }
  return clean
}
