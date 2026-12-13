import type { PluginContext } from '@qqbot/sdk'

/**
 * `qflarebot-plugin-llm` 对外提供的 `llm` 服务最小契约。
 *
 * 按 QFlareBot 规范不在包依赖中引入对方源码，仅在本地声明用到的最小结构类型，
 * 并通过 `depends: { llm: 'optional' }` + `ctx.service<LLMService>('llm')` 运行时对接。
 */
export interface LLMChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type LLMReasoningEffort = 'minimal' | 'low' | 'medium' | 'high'

export interface LLMChatRequest {
  model?: string
  messages: LLMChatMessage[]
  temperature?: number
  max_tokens?: number
  reasoning_effort?: LLMReasoningEffort
  timeout_ms?: number
  signal?: AbortSignal
  extra_body?: Record<string, unknown>
}

interface LLMUsage {
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
}

export interface LLMChatResult {
  text: string
  reasoning?: string
  finish_reason?: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other'
  alias: string
  provider: string
  model: string
  usage?: LLMUsage
  latency_ms: number
}

export interface LLMResolvedModel {
  alias: string
  provider: string
  model: string
  source?: 'provider' | 'workers-ai'
  capabilities?: string[]
  reasoning_effort?: LLMReasoningEffort
}

export interface LLMService {
  readonly contractVersion?: number
  resolve?(alias?: string, opts?: { kind?: 'chat' }): Promise<LLMResolvedModel>
  chat(req: LLMChatRequest): Promise<LLMChatResult>
}

/** 安全获取可选的 `llm` 服务；未安装、被停用或缺少 chat 方法时返回 null。 */
export function getOptionalLLM(ctx: Pick<PluginContext<unknown>, 'service'>): LLMService | null {
  try {
    const svc = ctx.service<LLMService>('llm')
    if (svc && typeof svc.chat === 'function') return svc
    return null
  } catch {
    return null
  }
}

/** 从跨插件错误对象中安全读取字符串错误码（不依赖 instanceof）。 */
export function getErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined
}

/** 从跨插件错误对象中安全读取错误码与中文说明（不依赖 instanceof）。 */
export function describeLLMError(err: unknown): string {
  const code = getErrorCode(err)
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''

  switch (code) {
    case 'config':
      return 'LLM 插件尚未配置默认模型，请在面板的「LLM 接口」页面完成配置。'
    case 'unknown_model':
      return '指定的 AI 总结模型别名不存在，请检查插件配置中的模型别名。'
    case 'auth':
      return 'LLM 模型鉴权失败，请检查上游 API Key 配置。'
    case 'rate_limit':
      return 'LLM 上游触发限流，请稍后再试。'
    case 'timeout':
    case 'aborted':
      return 'AI 总结请求超时，请稍后重试或换用响应更快的模型。'
    default:
      return message ? `AI 总结生成失败：${message.slice(0, 120)}` : 'AI 总结生成失败，请稍后重试。'
  }
}
