import { clipText, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  cleanReadmeForSummary,
  extractTopLevelJsonSubObject,
  formatAuthorList,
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

const PYPI_API_MAX_BYTES = 256 * 1024
const PYPI_PKG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,100}[A-Za-z0-9])?$/
const OSI_LICENSE_PREFIX = 'license :: osi approved :: '
// 严格 O(N) 邮箱判定（域名标签排除 `.` 以避免回溯）
const BARE_EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/

type PypiInfoJson = {
  name?: unknown
  version?: unknown
  summary?: unknown
  description?: unknown
  author?: unknown
  author_email?: unknown
  license?: unknown
  license_expression?: unknown
  requires_python?: unknown
  keywords?: unknown
  classifiers?: unknown
}

type PypiRootJson = {
  info?: unknown
}

function isPlaceholderUnknown(text: string): boolean {
  return text.toUpperCase() === 'UNKNOWN'
}

function splitCommaRespectingQuotes(raw: string): string[] {
  const parts: string[] = []
  let start = 0
  let inQuotes = false
  let escaped = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && inQuotes) {
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (ch === ',' && !inQuotes) {
      parts.push(raw.slice(start, i))
      start = i + 1
    }
  }
  parts.push(raw.slice(start))
  return parts
}

function stripOuterQuotes(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && (text[start] === '"' || text[start] === "'")) start += 1
  while (end > start && (text[end - 1] === '"' || text[end - 1] === "'")) end -= 1
  return text.slice(start, end)
}

function cleanAuthorDisplayToken(raw: string): string | undefined {
  const collapsed = raw
    .replace(/<[^<>]{0,200}>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const stripped = stripOuterQuotes(collapsed).trim()
  if (!stripped || isPlaceholderUnknown(stripped) || (stripped.length <= 320 && BARE_EMAIL_RE.test(stripped))) {
    return undefined
  }
  return stripped
}

function extractPypiAuthor(info: PypiInfoJson): string | undefined {
  if (typeof info.author === 'string') {
    const direct = cleanAuthorDisplayToken(info.author)
    if (direct) return normalizeSingleLine(direct, 100)
  }

  if (typeof info.author_email === 'string') {
    const trimmed = info.author_email.trim()
    if (!trimmed || isPlaceholderUnknown(trimmed)) return undefined
    const names: string[] = []
    const seen = new Set<string>()
    for (const part of splitCommaRespectingQuotes(trimmed)) {
      const cleaned = cleanAuthorDisplayToken(part)
      if (!cleaned) continue
      const lower = cleaned.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      names.push(cleaned)
    }
    const formatted = formatAuthorList(names, 4)
    return formatted ? normalizeSingleLine(formatted, 100) : undefined
  }

  return undefined
}

function readShortSingleLineLicense(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || isPlaceholderUnknown(trimmed)) return undefined
  if (trimmed.includes('\n') || trimmed.includes('\r')) return undefined
  const single = trimmed.replace(/\s+/g, ' ')
  if (!single || single.length > maxLen) return undefined
  return single
}

function extractPypiLicense(info: PypiInfoJson): string | undefined {
  // PEP 639 复合 SPDX 表达式（如 numpy 的 50 字符表达式）允许更宽松的单行上限
  const fromExpr = readShortSingleLineLicense(info.license_expression, 64)
  if (fromExpr) return fromExpr

  const fromField = readShortSingleLineLicense(info.license, 40)
  if (fromField) return fromField

  if (Array.isArray(info.classifiers)) {
    for (const item of info.classifiers) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed.toLowerCase().startsWith(OSI_LICENSE_PREFIX)) continue
      const rest = trimmed.slice(OSI_LICENSE_PREFIX.length).trim()
      if (!rest) continue
      const segments = rest
        .split('::')
        .map((s) => s.trim())
        .filter(Boolean)
      const chosen = segments[segments.length - 1]
      if (chosen) return normalizeSingleLine(chosen, 40)
    }
  }

  return undefined
}

function normalizeRequiresPython(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .trim()
  if (!clean || isPlaceholderUnknown(clean)) return undefined
  return clipText(clean, 24)
}

function extractPypiKeywords(raw: unknown, pkgName: string): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || isPlaceholderUnknown(trimmed)) return undefined
  const excluded = pkgName.toLowerCase()
  const out: string[] = []
  const seen = new Set<string>()
  for (const token of trimmed.split(/[,;\s]+/)) {
    const tag = normalizeSingleLine(token, 40)
    if (!tag) continue
    const lower = tag.toLowerCase()
    if (lower === excluded || seen.has(lower)) continue
    seen.add(lower)
    out.push(tag)
    if (out.length >= 5) break
  }
  return out.length > 0 ? out.join(' / ') : undefined
}

export async function parsePypi(
  target: Extract<ExtractedTarget, { site: 'pypi' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const pkg = target.pkg.trim()
  if (!PYPI_PKG_RE.test(pkg)) {
    throw new ParseError('unsupported', '无效的 PyPI 包名')
  }

  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'PyPI 解析时间预算已耗尽')
  }

  const res = await fetchSafeText(`https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`, {
    timeoutMs,
    maxBytes: PYPI_API_MAX_BYTES,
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
      notFound: '该 PyPI 包不存在',
      blocked: `PyPI 访问受限（HTTP ${res.status}）`,
      rateLimit: 'PyPI 接口触发限流，请稍后再试',
      upstream: `PyPI 接口返回异常（HTTP ${res.status}）`,
    })
  }

  let info: PypiInfoJson | null = null
  if (!res.truncated) {
    const root = tryParseJsonObject<PypiRootJson>(res.text, false)
    if (root && typeof root.info === 'object' && root.info !== null && !Array.isArray(root.info)) {
      info = root.info as PypiInfoJson
    }
  } else {
    // 大型包（如 pydantic / fastapi 609 KB / botocore 3.9 MB）的 releases 排在 info 之后，截断时 O(N) 局部解析顶层 info 子对象
    info = extractTopLevelJsonSubObject<PypiInfoJson>(res.text, 'info')
  }

  if (!info) {
    throw new ParseError('upstream', 'PyPI 接口返回格式异常')
  }

  const rawName = typeof info.name === 'string' ? info.name.trim() : ''
  const name = rawName && PYPI_PKG_RE.test(rawName) ? rawName : pkg
  const rawVersion = typeof info.version === 'string' ? info.version.trim() : ''
  const version = rawVersion && !isPlaceholderUnknown(rawVersion) ? normalizeSingleLine(rawVersion, 48) : undefined
  const author = extractPypiAuthor(info)
  const license = extractPypiLicense(info)
  const requiresPython = normalizeRequiresPython(info.requires_python)
  const category = extractPypiKeywords(info.keywords, name)

  const rawSummary = typeof info.summary === 'string' ? info.summary.trim() : ''
  const abstract = rawSummary && !isPlaceholderUnknown(rawSummary) ? clipText(rawSummary, 1000) : undefined

  const rawDescription = typeof info.description === 'string' ? info.description.trim() : ''
  const cleanedDescription =
    rawDescription && !isPlaceholderUnknown(rawDescription) ? cleanReadmeForSummary(rawDescription) : ''
  const summaryContext = cleanedDescription || undefined

  const metrics: MetricItem[] = []
  if (version) metrics.push({ label: '版本', value: version })
  if (requiresPython) metrics.push({ label: 'Python', value: requiresPython })
  if (license) metrics.push({ label: '协议', value: license })

  return {
    site: 'pypi',
    siteLabel: 'PyPI',
    badge: name,
    canonicalUrl: `https://pypi.org/project/${encodeURIComponent(name)}/`,
    canonicalKey: `pypi:${name.toLowerCase()}`,
    title: normalizeSingleLine(name, 140),
    ...(author ? { author } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    ...(summaryContext ? { summaryContext } : {}),
  }
}

export const pypiParser: SiteParserModule<'pypi'> = {
  site: 'pypi',
  displayName: 'PyPI',
  parse: parsePypi,
  formatCard(data, helpers) {
    const metaRows: CardMetaRow[] = []
    const dataRow = formatDataMetricsRow(data.metrics, helpers)
    if (dataRow) metaRows.push(dataRow)
    if (data.author) {
      const authorRow = formatKeyValueRow([{ label: '作者', value: data.author }], helpers)
      if (authorRow) metaRows.push(authorRow)
    }
    const tagRow = formatTagPillsRow(data.category, helpers)
    if (tagRow) metaRows.push(tagRow)

    return {
      subtitle: 'PyPI 包',
      summarySubtitle: `PyPI · ${data.title}`,
      metaRows,
      quoteFirst: true,
    }
  },
  summaryPrompt() {
    return '你正在总结一个 PyPI 上的 Python 软件包。请用中文分点输出：1) Python 包定位与解决的核心问题；2) 核心特性与亮点；3) 适用场景与环境要求（如 Python 版本或协议说明）。'
  },
}
