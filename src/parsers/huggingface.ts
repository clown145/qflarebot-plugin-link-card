import { clipText, decodeHtmlEntities, formatCompactCount, normalizeSingleLine } from '../html.js'
import { fetchSafeText } from '../http.js'
import { cleanReadmeForSummary } from './github.js'
import {
  computeRemainingTimeout,
  ParseError,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
  type SiteParserModule,
} from './types.js'

const HF_API_MAX_BYTES = 256 * 1024
const HF_README_MAX_BYTES = 64 * 1024
const HF_README_TIMEOUT_CAP_MS = 4_000

const YAML_FRONTMATTER_RE = /^---\r?\n(?:[\s\S]*?\r?\n)?---\r?\n?/

const IGNORED_TAG_PREFIXES = ['region:', 'license:', 'arxiv:', 'base_model:', 'deploy:'] as const
const IGNORED_TAG_EXACT = new Set(['endpoints_compatible', 'eval-results', 'autotrain_compatible'])

interface HfCardData {
  title?: string
  license?: string | string[]
  short_description?: string
}

interface HfModelJson {
  id?: string
  modelId?: string
  author?: string
  pipeline_tag?: string | null
  library_name?: string | null
  downloads?: number
  likes?: number
  lastModified?: string
  tags?: string[]
  gated?: boolean | string
  cardData?: HfCardData
}

interface HfDatasetJson {
  id?: string
  author?: string
  downloads?: number
  likes?: number
  lastModified?: string
  description?: string | null
  tags?: string[]
  gated?: boolean | string
  cardData?: HfCardData
}

interface HfSpaceJson {
  id?: string
  author?: string
  sdk?: string | null
  likes?: number
  lastModified?: string
  tags?: string[]
  runtime?: { stage?: string | null } | null
  cardData?: HfCardData
}

interface HfPaperAuthor {
  name?: string
}

interface HfPaperJson {
  id?: string
  title?: string
  authors?: Array<HfPaperAuthor | string>
  publishedAt?: string
  upvotes?: number
  ai_summary?: string | null
  summary?: string | null
  ai_keywords?: string[]
}

function stripYamlFrontmatter(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(YAML_FRONTMATTER_RE, '')
}

function extractIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : undefined
}

function encodeRepoPath(repoId: string): string {
  return repoId
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

function extractLicense(tags: unknown, cardData?: HfCardData): string | undefined {
  if (Array.isArray(tags)) {
    for (const raw of tags) {
      if (typeof raw !== 'string') continue
      if (raw.toLowerCase().startsWith('license:')) {
        const val = raw.slice('license:'.length).trim()
        if (val) return val
      }
    }
  }
  const rawLic = cardData?.license
  if (typeof rawLic === 'string' && rawLic.trim()) {
    return rawLic.trim()
  }
  if (Array.isArray(rawLic)) {
    const first = rawLic.find((v): v is string => typeof v === 'string' && v.trim().length > 0)
    if (first) return first.trim()
  }
  return undefined
}

function extractDisplayTags(tags: unknown): string | undefined {
  if (!Array.isArray(tags)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of tags) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim()
    if (!tag) continue
    const lower = tag.toLowerCase()
    if (IGNORED_TAG_EXACT.has(lower)) continue
    if (IGNORED_TAG_PREFIXES.some((prefix) => lower.startsWith(prefix))) continue
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(tag)
    if (out.length >= 5) break
  }
  return out.length > 0 ? out.join(' / ') : undefined
}

function cleanHfDescription(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = stripYamlFrontmatter(raw).trim()
  if (!trimmed) return undefined
  const cleaned = cleanReadmeForSummary(trimmed)
  const text = decodeHtmlEntities(cleaned.replace(/<\/?[a-z][a-z0-9-]*\b[^>]*>/gi, ' '))
  const clipped = clipText(text, 1000)
  return clipped || undefined
}

async function fetchHfJson<T>(url: string, label: string, options: ParseRuntimeOptions): Promise<T> {
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline)
  if (timeoutMs <= 0) {
    throw new ParseError('upstream', 'Hugging Face 解析时间预算已耗尽')
  }

  const res = await fetchSafeText(url, {
    timeoutMs,
    maxBytes: HF_API_MAX_BYTES,
    allowHttp: false,
    headers: { accept: 'application/json' },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })

  if (!res.ok) {
    if (res.status === 404) {
      throw new ParseError('not_found', `该 Hugging Face ${label}不存在或未公开`)
    }
    if (res.status === 401 || res.status === 403) {
      throw new ParseError('blocked', `该 Hugging Face ${label}需要授权访问或受限（HTTP ${res.status}）`)
    }
    if (res.status === 429) {
      throw new ParseError('rate_limit', 'Hugging Face 接口触发限流，请稍后再试')
    }
    throw new ParseError('upstream', `Hugging Face 接口返回异常（HTTP ${res.status}）`)
  }

  if (res.truncated || !res.text.trim()) {
    throw new ParseError('upstream', `Hugging Face ${label}接口响应不完整`)
  }

  try {
    return JSON.parse(res.text) as T
  } catch {
    throw new ParseError('upstream', `Hugging Face ${label}接口返回数据无法解析`)
  }
}

export async function parseHuggingFace(
  target: Extract<ExtractedTarget, { site: 'huggingface' }>,
  options: ParseRuntimeOptions,
): Promise<ParsedLinkData> {
  if (target.kind === 'paper') {
    const apiUrl = `https://huggingface.co/api/papers/${encodeURIComponent(target.paperId)}`
    const d = await fetchHfJson<HfPaperJson>(apiUrl, '论文', options)
    const paperId = d.id?.trim() || target.paperId
    const title = normalizeSingleLine(d.title?.trim() || `Hugging Face Paper ${paperId}`, 200)

    const authorNames = (d.authors ?? [])
      .map((a) => (typeof a === 'string' ? a.trim() : typeof a?.name === 'string' ? a.name.trim() : ''))
      .filter(Boolean)
    const author =
      authorNames.length > 4 ? `${authorNames.slice(0, 4).join(', ')} et al.` : authorNames.join(', ') || undefined

    const publishedAt = extractIsoDate(d.publishedAt)
    const metrics: MetricItem[] = []
    const upvotes = formatCompactCount(d.upvotes)
    if (upvotes) metrics.push({ label: '赞同', value: upvotes })

    const keywords = Array.isArray(d.ai_keywords)
      ? d.ai_keywords
          .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
          .map((k) => k.trim())
          .slice(0, 5)
      : []
    const category = keywords.length > 0 ? keywords.join(' / ') : undefined

    const aiSummary =
      typeof d.ai_summary === 'string' && d.ai_summary.trim()
        ? clipText(d.ai_summary.replace(/\s+/g, ' '), 1000)
        : undefined
    const fullSummary =
      typeof d.summary === 'string' && d.summary.trim()
        ? clipText(d.summary.replace(/\s+/g, ' '), 4000)
        : undefined
    const abstract = aiSummary ?? fullSummary

    return {
      site: 'huggingface',
      siteLabel: 'Hugging Face',
      badge: `Paper · ${paperId}`,
      canonicalUrl: `https://huggingface.co/papers/${encodeURIComponent(paperId)}`,
      canonicalKey: `hf:paper:${paperId.toLowerCase()}`,
      title,
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(category ? { category } : {}),
      metrics,
      ...(abstract ? { abstract } : {}),
      ...(fullSummary ? { summaryContext: fullSummary } : {}),
      hfMeta: { kind: 'paper' },
    }
  }

  const ownerEnc = encodeURIComponent(target.owner)
  const repoEnc = encodeURIComponent(target.repo)
  const fallbackRepoId = `${target.owner}/${target.repo}`

  if (target.kind === 'dataset') {
    const apiUrl = `https://huggingface.co/api/datasets/${ownerEnc}/${repoEnc}`
    const d = await fetchHfJson<HfDatasetJson>(apiUrl, '数据集', options)
    const repoId = d.id?.trim() || fallbackRepoId
    const author = d.author?.trim() || repoId.split('/')[0] || target.owner
    const publishedAt = extractIsoDate(d.lastModified)
    const license = extractLicense(d.tags, d.cardData)
    const category = extractDisplayTags(d.tags)
    const abstract = cleanHfDescription(d.description ?? d.cardData?.short_description)

    const metrics: MetricItem[] = []
    const downloads = formatCompactCount(d.downloads)
    const likes = formatCompactCount(d.likes)
    if (downloads) metrics.push({ label: '下载', value: downloads })
    if (likes) metrics.push({ label: '点赞', value: likes })
    if (license) metrics.push({ label: '协议', value: license })
    if (d.gated) metrics.push({ label: '状态', value: 'Gated' })

    return {
      site: 'huggingface',
      siteLabel: 'Hugging Face',
      badge: `Dataset · ${repoId}`,
      canonicalUrl: `https://huggingface.co/datasets/${encodeRepoPath(repoId)}`,
      canonicalKey: `hf:dataset:${repoId.toLowerCase()}`,
      title: normalizeSingleLine(repoId, 140),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(category ? { category } : {}),
      metrics,
      ...(abstract ? { abstract } : {}),
      hfMeta: { kind: 'dataset', repoId },
    }
  }

  if (target.kind === 'space') {
    const apiUrl = `https://huggingface.co/api/spaces/${ownerEnc}/${repoEnc}`
    const d = await fetchHfJson<HfSpaceJson>(apiUrl, 'Space', options)
    const repoId = d.id?.trim() || fallbackRepoId
    const author = d.author?.trim() || repoId.split('/')[0] || target.owner
    const publishedAt = extractIsoDate(d.lastModified)
    const license = extractLicense(d.tags, d.cardData)
    const category = extractDisplayTags(d.tags)
    const abstract = cleanHfDescription(d.cardData?.short_description)

    const metrics: MetricItem[] = []
    const likes = formatCompactCount(d.likes)
    if (likes) metrics.push({ label: '点赞', value: likes })
    if (d.sdk?.trim()) metrics.push({ label: '框架', value: d.sdk.trim() })
    if (d.runtime?.stage?.trim()) metrics.push({ label: '状态', value: d.runtime.stage.trim() })
    if (license) metrics.push({ label: '协议', value: license })

    return {
      site: 'huggingface',
      siteLabel: 'Hugging Face',
      badge: `Space · ${repoId}`,
      canonicalUrl: `https://huggingface.co/spaces/${encodeRepoPath(repoId)}`,
      canonicalKey: `hf:space:${repoId.toLowerCase()}`,
      title: normalizeSingleLine(d.cardData?.title?.trim() || repoId, 140),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(category ? { category } : {}),
      metrics,
      ...(abstract ? { abstract } : {}),
      hfMeta: { kind: 'space', repoId },
    }
  }

  // 默认：model
  const apiUrl = `https://huggingface.co/api/models/${ownerEnc}/${repoEnc}`
  const d = await fetchHfJson<HfModelJson>(apiUrl, '模型', options)
  const repoId = d.id?.trim() || d.modelId?.trim() || fallbackRepoId
  const author = d.author?.trim() || repoId.split('/')[0] || target.owner
  const publishedAt = extractIsoDate(d.lastModified)
  const license = extractLicense(d.tags, d.cardData)
  const category = extractDisplayTags(d.tags)
  const abstract = cleanHfDescription(d.cardData?.short_description)

  const metrics: MetricItem[] = []
  const downloads = formatCompactCount(d.downloads)
  const likes = formatCompactCount(d.likes)
  if (downloads) metrics.push({ label: '下载', value: downloads })
  if (likes) metrics.push({ label: '点赞', value: likes })
  if (d.pipeline_tag?.trim()) metrics.push({ label: '任务', value: d.pipeline_tag.trim() })
  if (d.library_name?.trim()) metrics.push({ label: '框架', value: d.library_name.trim() })
  if (license) metrics.push({ label: '协议', value: license })
  if (d.gated) metrics.push({ label: '状态', value: 'Gated' })

  return {
    site: 'huggingface',
    siteLabel: 'Hugging Face',
    badge: `Model · ${repoId}`,
    canonicalUrl: `https://huggingface.co/${encodeRepoPath(repoId)}`,
    canonicalKey: `hf:model:${repoId.toLowerCase()}`,
    title: normalizeSingleLine(repoId, 140),
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(category ? { category } : {}),
    metrics,
    ...(abstract ? { abstract } : {}),
    hfMeta: { kind: 'model', repoId },
  }
}

/** 仅在点击「AI 总结」时按需拉取 Hugging Face Model / Dataset / Space 的 README（耗时封顶 4 秒，截断前 64 KB） */
export async function fetchHuggingFaceReadme(
  kind: 'model' | 'dataset' | 'space',
  repoId: string,
  options: ParseRuntimeOptions,
): Promise<string | undefined> {
  const parts = repoId.split('/').filter(Boolean)
  if (parts.length !== 2 || parts.some((p) => p === '.' || p === '..')) {
    return undefined
  }
  const timeoutMs = computeRemainingTimeout(options.config.request_timeout_ms, options.deadline, HF_README_TIMEOUT_CAP_MS)
  if (timeoutMs < 500) return undefined

  const ownerEnc = encodeURIComponent(parts[0]!)
  const repoEnc = encodeURIComponent(parts[1]!)
  const rawUrl =
    kind === 'dataset'
      ? `https://huggingface.co/datasets/${ownerEnc}/${repoEnc}/raw/main/README.md`
      : kind === 'space'
        ? `https://huggingface.co/spaces/${ownerEnc}/${repoEnc}/raw/main/README.md`
        : `https://huggingface.co/${ownerEnc}/${repoEnc}/raw/main/README.md`

  try {
    const res = await fetchSafeText(rawUrl, {
      timeoutMs,
      maxBytes: HF_README_MAX_BYTES,
      allowHttp: false,
      headers: { accept: 'text/plain, text/markdown' },
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (!res.ok || !res.text.trim()) return undefined
    const body = stripYamlFrontmatter(res.text).trim()
    if (!body) return undefined
    return cleanReadmeForSummary(body)
  } catch {
    return undefined
  }
}

export const huggingfaceParser: SiteParserModule<'huggingface'> = {
  site: 'huggingface',
  displayName: 'Hugging Face',
  parse: parseHuggingFace,
  async fetchExtraContext(data, options) {
    const meta = data.hfMeta
    if (!meta || meta.kind === 'paper' || !meta.repoId) return undefined
    return fetchHuggingFaceReadme(meta.kind, meta.repoId, options)
  },
  summaryPrompt(data) {
    const kind = data.hfMeta?.kind
    if (kind === 'paper') {
      return '你正在总结一篇 Hugging Face 收录的学术论文。请用中文分点输出：1) 研究问题与背景；2) 核心方法或创新点；3) 主要结论与应用价值。保留关键专业术语，清晰准确。'
    }
    if (kind === 'dataset') {
      return '你正在总结一个 Hugging Face 开源数据集。请用中文分点输出：1) 数据集定位与规模构成；2) 数据特点与采集/标注方式；3) 适用任务与使用注意事项（如协议或门控限制）。'
    }
    if (kind === 'space') {
      return '你正在总结一个 Hugging Face Space 在线演示应用。请用中文分点输出：1) 应用功能与演示目标；2) 核心亮点与底层模型/框架；3) 适用场景与体验参考。'
    }
    return '你正在总结一个 Hugging Face 开源模型。请用中文分点输出：1) 模型定位与核心能力；2) 架构特点、训练或评测亮点；3) 适用场景与部署/协议注意事项。'
  },
}
