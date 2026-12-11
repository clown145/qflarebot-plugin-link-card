import type { Config, SiteKind } from '../config.js'

export type ExtractedTarget =
  | {
      site: 'bilibili'
      kind: 'video'
      bvid?: string
      aid?: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'bilibili'
      kind: 'short'
      rawUrl: string
      dedupeKey: string
    }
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
      site: 'zhihu'
      kind: 'answer'
      questionId: string
      answerId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'zhihu'
      kind: 'question'
      questionId: string
      rawUrl: string
      dedupeKey: string
    }
  | {
      site: 'zhihu'
      kind: 'article'
      articleId: string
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

export interface ParsedLinkData {
  site: SiteKind
  siteLabel: string
  /** 精炼来源标识（不含裸 URL，如 BV1xx... / owner/repo / arXiv:2401.12345） */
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
  /** 供 AI 总结使用的补充文本上下文（如 B 站分 P、Issue/PR 正文、知乎正文片段） */
  summaryContext?: string
  /** GitHub 仓库元信息，供点击 AI 总结时按需拉取 README */
  githubMeta?: GithubExtraMeta
  coverUrl?: string
  coverNeedsProxy?: boolean
  coverReferer?: string
  /** 若因上游风控/限流降级为页面 OG 解析则为 true */
  degraded?: boolean
}

export interface ParseRuntimeOptions {
  config: Config
  /** 全局事件截止时间戳（毫秒）；存在时会约束单次请求超时 */
  deadline?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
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
