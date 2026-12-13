import { clipText, formatCompactCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import {
  extractIsoDate,
  formatDataMetricsRow,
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

const CRATES_API_MAX_BYTES = 64 * 1024
const CRATE_NAME_RE = /^[A-Za-z0-9_-]{1,100}$/

type CratesCrateJson = {
  id?: string | null
  name?: string | null
  max_stable_version?: string | null
  max_version?: string | null
  default_version?: string | null
  downloads?: number | null
  recent_downloads?: number | null
  description?: string | null
  updated_at?: string | null
  keywords?: unknown
}

type CratesVersionJson = {
  num?: string | null
  license?: string | null
}

type CratesKeywordJson = {
  id?: string | null
  keyword?: string | null
}

type CratesResponseJson = {
  crate?: CratesCrateJson | null
  versions?: unknown
  keywords?: unknown
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

function extractCrateVersion(c: CratesCrateJson, versions: unknown): string | undefined {
  // crates.io 在 include 省略 versions 时会把 max_stable_version 置 null、max_version 置哨兵值 "0.0.0"，
  // 真实当前版本位于 default_version 与 versions[0].num
  const fromDefault = pickNonEmptyString(c.default_version)
  if (fromDefault) return fromDefault

  if (Array.isArray(versions) && versions.length > 0) {
    const first = versions[0]
    if (typeof first === 'object' && first !== null && !Array.isArray(first)) {
      const fromFirst = pickNonEmptyString((first as CratesVersionJson).num)
      if (fromFirst) return fromFirst
    }
  }

  const fromMaxStable = pickNonEmptyString(c.max_stable_version)
  if (fromMaxStable) return fromMaxStable

  const fromMax = pickNonEmptyString(c.max_version)
  if (fromMax && fromMax !== '0.0.0') return fromMax

  return undefined
}

function extractCrateLicense(versions: unknown): string | undefined {
  if (!Array.isArray(versions) || versions.length === 0) return undefined
  const first = versions[0]
  if (typeof first !== 'object' || first === null || Array.isArray(first)) return undefined
  return pickNonEmptyString((first as CratesVersionJson).license)
}

function extractCrateKeywords(
  crateKeywords: unknown,
  topKeywords: unknown,
  crateName: string,
): string | undefined {
  const excluded = crateName.trim().toLowerCase()
  const out: string[] = []
  const seen = new Set<string>()

  const pushKeyword = (raw: unknown) => {
    if (out.length >= 5) return
    if (typeof raw !== 'string') return
    const kw = raw.trim()
    if (!kw) return
    const lower = kw.toLowerCase()
    if (lower === excluded || seen.has(lower)) return
    seen.add(lower)
    out.push(kw)
  }

  if (Array.isArray(crateKeywords)) {
    for (const item of crateKeywords) {
      pushKeyword(item)
    }
  }

  if (Array.isArray(topKeywords)) {
    for (const item of topKeywords) {
      if (typeof item === 'string') {
        pushKeyword(item)
      } else if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const rec = item as CratesKeywordJson
        pushKeyword(pickNonEmptyString(rec.keyword, rec.id))
      }
    }
  }

  return out.length > 0 ? out.join(' / ') : undefined
}

export async function parseCrates(
  target: Extract<ExtractedTarget, { site: 'crates' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  const crateName = target.name.trim()
  if (!CRATE_NAME_RE.test(crateName)) {
    throw new ParseError('unsupported', '无效的 Rust Crate 名称')
  }

  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'crates.io 解析时间预算已耗尽')
  }

  const apiUrl = `https://crates.io/api/v1/crates/${encodeURIComponent(crateName)}?include=keywords,default_version,downloads`
  const res = await fetchSafeText(apiUrl, {
    timeoutMs,
    maxBytes: CRATES_API_MAX_BYTES,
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
      notFound: '该 Rust Crate 不存在',
      rateLimit: 'crates.io 接口触发限流，请稍后再试',
      upstream: `crates.io 接口返回异常（HTTP ${res.status}）`,
    })
  }

  const d = tryParseJsonObject<CratesResponseJson>(res.text, res.truncated)
  if (!d || typeof d.crate !== 'object' || d.crate === null || Array.isArray(d.crate)) {
    throw new ParseError('upstream', 'crates.io 返回数据解析失败')
  }

  const c = d.crate
  const name = pickNonEmptyString(c.name, c.id) ?? crateName
  const version = extractCrateVersion(c, d.versions)
  const license = extractCrateLicense(d.versions)
  const category = extractCrateKeywords(c.keywords, d.keywords, name)
  const publishedAt = extractIsoDate(c.updated_at)

  const metrics: MetricItem[] = []
  if (version) metrics.push({ label: '版本', value: version })
  const recentDownloads = formatCompactCount(
    typeof c.recent_downloads === 'number' ? c.recent_downloads : undefined,
  )
  if (recentDownloads) metrics.push({ label: '近90天下载', value: recentDownloads })
  const totalDownloads = formatCompactCount(typeof c.downloads === 'number' ? c.downloads : undefined)
  if (totalDownloads) metrics.push({ label: '总下载', value: totalDownloads })
  if (license) metrics.push({ label: '协议', value: license })

  const rawDescription = pickNonEmptyString(c.description)
  const abstract = rawDescription ? clipText(rawDescription, 1000) : undefined

  return {
    site: 'crates',
    siteLabel: 'crates.io',
    badge: name,
    canonicalUrl: `https://crates.io/crates/${encodeURIComponent(name)}`,
    canonicalKey: `crates:${name.toLowerCase()}`,
    title: normalizeSingleLine(name, 140),
    ...(publishedAt ? { publishedAt } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
  }
}

export const cratesParser: SiteParserModule<'crates'> = {
  site: 'crates',
  displayName: 'crates.io',
  parse: parseCrates,
  formatCard(data, helpers) {
    const subtitle = data.publishedAt ? `crates.io · 更新 ${data.publishedAt}` : 'crates.io'
    const metaRows: CardMetaRow[] = []

    const dataRow = formatDataMetricsRow(data.metrics, helpers)
    if (dataRow) metaRows.push(dataRow)

    const tagRow = formatTagPillsRow(data.category, helpers)
    if (tagRow) metaRows.push(tagRow)

    return {
      subtitle,
      summarySubtitle: `crates.io · ${data.title}`,
      metaRows,
      quoteFirst: true,
    }
  },
  summaryPrompt() {
    return '你正在总结一个 crates.io 上的 Rust Crate。请仅依据提供的元信息与简介，不要编造未给出的 API 或性能数据，用中文分点输出：1) Crate 定位与用途（一句话说清解决什么问题）；2) 核心特性与设计亮点；3) 适用场景与 Rust 生态角色。'
  },
}
