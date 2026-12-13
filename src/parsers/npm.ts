import { clipText, formatCompactCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  cleanReadmeForSummary,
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
  type NpmExtraMeta,
  type ParsedLinkData,
  type ParseRuntimeOptions,
  type SiteParserModule,
} from './types.js'

const NPM_REGISTRY_MAX_BYTES = 128 * 1024
const NPM_DOWNLOADS_MAX_BYTES = 16 * 1024
const NPM_DOWNLOADS_TIMEOUT_CAP_MS = 3_000
const NPM_README_MAX_BYTES = 64 * 1024
const NPM_README_TIMEOUT_CAP_MS = 4_000
const NPM_README_FILENAMES = ['README.md', 'readme.md'] as const

type NpmAuthorJson =
  | string
  | {
      name?: unknown
      email?: unknown
      url?: unknown
    }

type NpmLicenseJson =
  | string
  | {
      type?: unknown
      url?: unknown
    }

type NpmPackageLatestJson = {
  name?: unknown
  version?: unknown
  description?: unknown
  author?: NpmAuthorJson | null
  license?: NpmLicenseJson | null
  keywords?: unknown
}

type NpmDownloadsJson = {
  downloads?: unknown
}

function parseNpmPkgSegments(raw: string): string[] | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 214 || /[\s\\?#]/.test(trimmed)) return null
  const segs = trimmed.split('/')
  if (segs.length === 1) {
    const name = segs[0]!
    if (!name || name === '.' || name === '..' || name.startsWith('@')) return null
    return [name]
  }
  if (segs.length === 2) {
    const scopeSeg = segs[0]!
    const name = segs[1]!
    if (!scopeSeg.startsWith('@')) return null
    const scope = scopeSeg.slice(1)
    if (!scope || scope === '.' || scope === '..' || !name || name === '.' || name === '..' || name.startsWith('@')) {
      return null
    }
    return [scopeSeg, name]
  }
  return null
}

/** 保留 scoped 包前导 `@`（jsDelivr 与 npmjs.com 均要求 `/@scope/pkg` 形态而非 `/%40scope/pkg`），其余字符安全编码 */
function encodeNpmPkgPath(pkg: string): string | null {
  const segs = parseNpmPkgSegments(pkg)
  if (!segs) return null
  if (segs.length === 2) {
    return `@${encodeURIComponent(segs[0]!.slice(1))}/${encodeURIComponent(segs[1]!)}`
  }
  return encodeURIComponent(segs[0]!)
}

function isSafeNpmVersion(version: string): boolean {
  return (
    version.length > 0 &&
    version.length <= 128 &&
    version !== '.' &&
    version !== '..' &&
    !/[\s/\\?#]/.test(version)
  )
}

function extractNpmAuthor(raw: NpmAuthorJson | null | undefined): string | undefined {
  let text: string | undefined
  if (typeof raw === 'string') {
    text = raw
  } else if (raw && typeof raw === 'object' && typeof raw.name === 'string') {
    text = raw.name
  }
  if (!text) return undefined
  const cleaned = text
    .replace(/<[^<>]{0,200}>/g, ' ')
    .replace(/\([^()]{0,300}\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return undefined
  return normalizeSingleLine(cleaned, 100)
}

function extractNpmLicense(raw: NpmLicenseJson | null | undefined): string | undefined {
  let text: string | undefined
  if (typeof raw === 'string') {
    text = raw
  } else if (raw && typeof raw === 'object' && typeof raw.type === 'string') {
    text = raw.type
  }
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) return undefined
  const single = trimmed.replace(/\s+/g, ' ')
  if (!single || single.length > 48) return undefined
  return single
}

function extractNpmKeywords(raw: unknown, pkgName: string): string | undefined {
  if (!Array.isArray(raw)) return undefined
  const excluded = pkgName.toLowerCase()
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const tag = normalizeSingleLine(item, 40)
    if (!tag) continue
    const lower = tag.toLowerCase()
    if (lower === excluded || seen.has(lower)) continue
    seen.add(lower)
    out.push(tag)
    if (out.length >= 5) break
  }
  return out.length > 0 ? out.join(' / ') : undefined
}

async function fetchWeeklyDownloads(
  downloadsPath: string,
  options: ParseRuntimeOptions,
): Promise<number | undefined> {
  const timeoutMs = computeRemainingTimeout(
    options.config.request_timeout_ms,
    options.deadline,
    NPM_DOWNLOADS_TIMEOUT_CAP_MS,
  )
  if (timeoutMs < 300) return undefined

  try {
    const res = await fetchSafeText(`https://api.npmjs.org/downloads/point/last-week/${downloadsPath}`, {
      timeoutMs,
      maxBytes: NPM_DOWNLOADS_MAX_BYTES,
      allowHttp: false,
      headers: {
        accept: 'application/json',
        'user-agent': PLUGIN_USER_AGENT,
      },
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (!res.ok) return undefined
    const parsed = tryParseJsonObject<NpmDownloadsJson>(res.text, res.truncated)
    const downloads = parsed?.downloads
    return typeof downloads === 'number' && Number.isFinite(downloads) && downloads > 0 ? downloads : undefined
  } catch {
    return undefined
  }
}

export async function parseNpm(
  target: Extract<ExtractedTarget, { site: 'npm' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const pkgSegs = parseNpmPkgSegments(target.pkg)
  if (!pkgSegs) {
    throw new ParseError('unsupported', '无效的 npm 包名')
  }
  const normalizedTargetPkg = pkgSegs.join('/')

  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'npm 解析时间预算已耗尽')
  }

  const pkgEncoded = encodeURIComponent(normalizedTargetPkg)
  const downloadsPath = pkgSegs.map((seg) => encodeURIComponent(seg)).join('/')

  const [registryRes, weeklyDownloads] = await Promise.all([
    fetchSafeText(`https://registry.npmjs.org/${pkgEncoded}/latest`, {
      timeoutMs,
      maxBytes: NPM_REGISTRY_MAX_BYTES,
      allowHttp: false,
      headers: {
        accept: 'application/json',
        'user-agent': PLUGIN_USER_AGENT,
      },
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    }),
    fetchWeeklyDownloads(downloadsPath, options),
  ])

  if (!registryRes.ok) {
    throw mapHttpStatusToParseError(registryRes.status, {
      notFound: '该 npm 包不存在或为私有包',
      blocked: `该 npm 包需要授权访问或受限（HTTP ${registryRes.status}）`,
      rateLimit: 'npm Registry 触发限流，请稍后再试',
      upstream: `npm Registry 返回异常（HTTP ${registryRes.status}）`,
    })
  }

  const d = tryParseJsonObject<NpmPackageLatestJson>(registryRes.text, registryRes.truncated)
  if (!d) {
    throw new ParseError('upstream', 'npm Registry 返回格式异常')
  }

  const resolvedSegs = typeof d.name === 'string' ? parseNpmPkgSegments(d.name) : null
  const name = resolvedSegs ? resolvedSegs.join('/') : normalizedTargetPkg
  const rawVersion = typeof d.version === 'string' ? d.version.trim() : ''
  const displayVersion = rawVersion ? normalizeSingleLine(rawVersion, 48) : undefined
  const author = extractNpmAuthor(d.author)
  const license = extractNpmLicense(d.license)
  const category = extractNpmKeywords(d.keywords, name)
  const rawDescription = typeof d.description === 'string' ? d.description.trim() : ''
  const abstract = rawDescription ? clipText(rawDescription, 1000) : undefined

  const metrics: MetricItem[] = []
  if (displayVersion) metrics.push({ label: '版本', value: displayVersion })
  const weeklyLabel = weeklyDownloads && weeklyDownloads > 0 ? formatCompactCount(weeklyDownloads) : undefined
  if (weeklyLabel) metrics.push({ label: '周下载', value: weeklyLabel })
  if (license) metrics.push({ label: '协议', value: license })

  const npmMeta: NpmExtraMeta | undefined =
    rawVersion && isSafeNpmVersion(rawVersion) ? { pkg: name, version: rawVersion } : undefined
  const canonicalPkgPath = encodeNpmPkgPath(name) ?? encodeURIComponent(name)

  return {
    site: 'npm',
    siteLabel: 'npm',
    badge: name,
    canonicalUrl: `https://www.npmjs.com/package/${canonicalPkgPath}`,
    canonicalKey: `npm:${name.toLowerCase()}`,
    title: normalizeSingleLine(name, 140),
    ...(author ? { author } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    ...(npmMeta ? { npmMeta } : {}),
  }
}

/** 仅在点击「AI 总结」时按需从 jsDelivr 拉取指定版本 npm 包的 README（总耗时封顶 4 秒，截断前 64 KB） */
export async function fetchNpmReadme(
  pkg: string,
  version: string,
  options: ParseRuntimeOptions,
): Promise<string | undefined> {
  const pkgPath = encodeNpmPkgPath(pkg)
  const cleanVersion = version.trim()
  if (!pkgPath || !isSafeNpmVersion(cleanVersion)) return undefined

  const readmeDeadline = Math.min(
    options.deadline ?? Date.now() + NPM_README_TIMEOUT_CAP_MS,
    Date.now() + NPM_README_TIMEOUT_CAP_MS,
  )
  const versionEncoded = encodeURIComponent(cleanVersion)

  for (const filename of NPM_README_FILENAMES) {
    const remaining = readmeDeadline - Date.now()
    if (remaining < 500) return undefined
    const rawUrl = `https://cdn.jsdelivr.net/npm/${pkgPath}@${versionEncoded}/${filename}`
    try {
      const res = await fetchSafeText(rawUrl, {
        timeoutMs: Math.min(options.config.request_timeout_ms, remaining),
        maxBytes: NPM_README_MAX_BYTES,
        allowHttp: false,
        headers: {
          accept: 'text/plain, text/markdown',
          'user-agent': PLUGIN_USER_AGENT,
        },
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
      if (res.ok && res.text.trim()) {
        const cleaned = cleanReadmeForSummary(res.text)
        return cleaned || undefined
      }
      if (res.status !== 404) {
        return undefined
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

export const npmParser: SiteParserModule<'npm'> = {
  site: 'npm',
  displayName: 'npm',
  parse: parseNpm,
  async fetchExtraContext(data, options) {
    const meta = data.npmMeta
    if (!meta || !meta.pkg || !meta.version) return undefined
    return fetchNpmReadme(meta.pkg, meta.version, options)
  },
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
      subtitle: 'npm 包',
      summarySubtitle: `npm · ${data.title}`,
      metaRows,
      quoteFirst: true,
    }
  },
  summaryPrompt() {
    return '你正在总结一个 npm 软件包。请用中文分点输出：1) 包定位与核心用途；2) 核心特性与技术优势；3) 适用场景与使用注意事项（如运行环境、版本或协议说明）。'
  },
}
