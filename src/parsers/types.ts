import type { Config, SiteKind } from '../config.js'

export type ExtractedTarget =
  | {
      site: 'github'
      kind: 'repo' | 'issue' | 'pull' | 'release'
      owner: string
      repo: string
      number?: number
      tag?: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'arxiv'
      kind: 'paper'
      arxivId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'twitter'
      kind: 'tweet'
      user: string
      tweetId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'youtube'
      kind: 'video' | 'short' | 'live'
      videoId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'huggingface'
      kind: 'model' | 'dataset' | 'space'
      owner: string
      repo: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'huggingface'
      kind: 'paper'
      paperId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'hackernews'
      kind: 'item'
      itemId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'wikipedia'
      kind: 'article'
      lang: string
      title: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'bluesky'
      kind: 'post'
      actor: string
      rkey: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'bangumi'
      kind: 'subject'
      subjectId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'spotify'
      kind: 'track' | 'album' | 'playlist' | 'episode' | 'show' | 'artist'
      spotifyId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'npm'
      kind: 'package'
      pkg: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'pypi'
      kind: 'package'
      pkg: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'crates'
      kind: 'crate'
      name: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'gitlab'
      kind: 'project' | 'issue' | 'merge_request'
      projectPath: string
      iid?: number
      rawUrl: string
      dedupeKey: string
    }

export interface MetricItem {
  label: string
  value: string
}

export interface GithubExtraMeta {
  owner: string
  repo: string
  kind: 'repo' | 'issue' | 'pull' | 'release'
  defaultBranch?: string
}

export interface HuggingFaceExtraMeta {
  kind: 'model' | 'dataset' | 'space' | 'paper'
  repoId?: string
}

export interface NpmExtraMeta {
  pkg: string
  version: string
}

export interface GitlabExtraMeta {
  projectPath: string
  kind: 'project' | 'issue' | 'merge_request'
  defaultBranch?: string
}

export interface ParsedLinkData {
  site: SiteKind
  siteLabel: string
  /** 精炼来源标识（不含裸 URL，如 owner/repo / arXiv:2501.12948 / @jack） */
  badge: string
  canonicalUrl: string
  /** 确定性缓存与短 ID 生成键 */
  canonicalKey: string
  title: string
  author?: string
  publishedAt?: string
  category?: string
  metrics: MetricItem[]
  /** 卡片简介/摘要原文（渲染卡片时按配置截断，AI 总结时保留完整内容） */
  abstract?: string
  /** 供 AI 总结使用的补充文本上下文（如 HN 热评、引用推文、Release 正文） */
  summaryContext?: string
  /** GitHub 仓库元信息，供点击 AI 总结时按需拉取 README */
  githubMeta?: GithubExtraMeta
  /** Hugging Face 元信息，供点击 AI 总结时按需拉取模型卡/数据集卡 README */
  hfMeta?: HuggingFaceExtraMeta
  /** npm 包元信息，供点击 AI 总结时按需拉取 README */
  npmMeta?: NpmExtraMeta
  /** GitLab 项目元信息，供点击 AI 总结时按需拉取 README */
  gitlabMeta?: GitlabExtraMeta
  coverUrl?: string
  /** 是否需要通过 Worker `/p/link-card/img/:id` 代理拉图（如国内 QQ 服务器直连不到的海外图床） */
  coverNeedsProxy?: boolean
  /** 若因上游异常降级为基础信息则为 true */
  degraded?: boolean
}

export interface CardMetaRow {
  md: string
  plain: string
}

export interface CardFormatHelpers {
  escapeMarkdown(text: string): string
  formatCodePill(raw: string): string
  formatTagPills(category: string): { md: string; plain: string }
}

export interface SiteCardSpec {
  subtitle: string
  summarySubtitle: string
  metaRows: CardMetaRow[]
  quoteFirst?: boolean
}

export interface ParseRuntimeOptions {
  config: Config
  /** 全局事件截止时间戳（毫秒）；存在时会约束单次请求超时 */
  deadline?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

/**
 * 独立站点解析模块契约：每个平台拆分为单一文件，内聚抓取、卡片排版、按需补全语料、图片代理域与 AI 总结提示词，
 * 后续扩展新平台只需新增一个文件并在 registry.ts / extract.ts / config.ts 注册即可。
 */
export interface SiteParserModule<K extends SiteKind = SiteKind> {
  readonly site: K
  readonly displayName: string
  /** 该站点需要经 Worker `/img/:id` 代理拉图的官方图床后缀（如 `.twimg.com`） */
  readonly proxyImageHostSuffixes?: readonly string[]
  parse(target: Extract<ExtractedTarget, { site: K }>, options: ParseRuntimeOptions): Promise<ParsedLinkData>
  /** 点击「AI 总结」时按需补抓语料（如 GitHub / GitLab / HuggingFace / npm README）；未实现则零二次请求 */
  fetchExtraContext?(data: ParsedLinkData, options: ParseRuntimeOptions): Promise<string | undefined>
  /** 渲染站点专属卡片副标题、总结副标题、元信息行与布局顺序 */
  formatCard(data: ParsedLinkData, helpers: CardFormatHelpers): SiteCardSpec
  /** 针对该站点的 AI 总结提示词 */
  summaryPrompt(data: ParsedLinkData): string
}

export function computeRemainingTimeout(configTimeoutMs: number, deadline?: number, capMs?: number): number {
  const base = capMs !== undefined ? Math.min(configTimeoutMs, capMs) : configTimeoutMs
  if (deadline === undefined) return base
  const remaining = deadline - Date.now()
  if (remaining <= 0) return 0
  return Math.min(base, remaining)
}

export class ParseError extends Error {
  readonly code: 'blocked' | 'not_found' | 'rate_limit' | 'upstream' | 'unsupported'
  constructor(
    code: 'blocked' | 'not_found' | 'rate_limit' | 'upstream' | 'unsupported',
    message: string,
  ) {
    super(message)
    this.name = 'ParseError'
    this.code = code
  }
}
