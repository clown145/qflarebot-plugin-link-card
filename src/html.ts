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
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  middot: '·',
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

export function stripHtml(html: string): string {
  if (!html) return ''
  const noBlocks = html
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style>|$)/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote|tr)>/gi, '\n')
  const plain = decodeHtmlEntities(noBlocks.replace(/<[^>]+>/g, ''))
  return plain
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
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

export function formatZhCount(n: number | undefined): string | undefined {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return undefined
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1).replace(/\.0$/, '')}亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}万`
  return String(Math.round(n))
}

export function formatCompactCount(n: number | undefined): string | undefined {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return undefined
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(n))
}

export function formatDuration(seconds: number | undefined): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return undefined
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (v: number) => String(v).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

export function escapeMarkdown(text: string): string {
  return text
    .replace(/([\\`*_~[\]()<>|])/g, '\\$1')
    .replace(/^([ \t]*)(#{1,6})(?=\s|$)/gm, '$1\\$2')
}

const BARE_URL_TLDS =
  'com|cn|net|org|io|dev|ai|app|gov|edu|me|tv|cc|co|xyz|top|vip|site|gg|ly|be|gl|sh|ru|jp|uk|de|fr|kr|hk|tw|info|biz|pro|tech|cloud|wiki'

const BARE_DOMAIN_RE = new RegExp(
  `(?<![\\w@/.-])(?:www\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)+|[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:${BARE_URL_TLDS}))(?::\\d{2,5})?(?:\\/[^\\s<>"'\\x60\\u3000-\\u303f\\uff00-\\uffef\\u4e00-\\u9fff]*)?`,
  'gi',
)

/**
 * 统一 QQ 出站文本消毒（用于卡片元数据/摘要与 AI 总结）：
 * 1. 剥离 Markdown 图片与任意 scheme 的超链接（含括号 URL、mqqapi://、javascript: 等）；
 * 2. 清洗裸 http(s) URL 及可能触发 QQ 外链审核的裸域名（如 www.xxx.com / github.com/a/b）；
 * 3. 过滤 QQ 专有指令标签（<qqbot-...>）与伪造提及标签（<@...> / @全体成员），阻断来自外部网页正文的 Prompt Injection。
 */
export function sanitizeForQQText(text: string): string {
  if (!text) return ''

  return text
    // 过滤 QQ 专有指令 / 提及标记与 @全体
    .replace(/<qqbot-[^>]*>/gi, '')
    .replace(/<@!?[^>]*>/g, '')
    .replace(/@(?:全体成员|everyone\b)/gi, '[提及]')
    // Markdown 图片：![alt](url) -> alt（或空）
    .replace(/!\[([^\]]*)\]\((?:[^()\s]+|\([^()\s]*\))+\)/g, (_, alt: string) => alt.trim())
    // Markdown 链接：[text](url) -> text（支持一层嵌套括号与任意 scheme）
    .replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^()\s]*\))+\)/g, '$1')
    // 显式协议链接（http/https/mqqapi/ftp/javascript 等）
    .replace(/\b(?:https?|mqqapi|ftp|javascript):\/\/[^\s<>()'"`\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]*/gi, '[链接]')
    .replace(/\b(?:mqqapi|javascript):[^\s<>()'"`\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi, '[链接]')
    // 裸域名 / www. 链接（防止 QQ 审核拒收）
    .replace(BARE_DOMAIN_RE, '[链接]')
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
