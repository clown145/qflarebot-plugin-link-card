import { assertSafePublicUrl } from './url-safety.js'

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const SENSITIVE_HEADERS = ['authorization', 'cookie', 'proxy-authorization']

export interface SafeFetchOptions {
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
  /** 是否允许 http://（含重定向降级）；对 HTTPS API 请求默认可传 false 强制 HTTPS */
  allowHttp?: boolean
  headers?: Record<string, string>
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

export interface SafeTextResponse {
  ok: boolean
  status: number
  url: string
  contentType: string
  text: string
  truncated: boolean
}

function linkAbortSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort(external?.reason)
  if (external) {
    if (external.aborted) controller.abort(external.reason)
    else external.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), Math.max(100, timeoutMs))
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      if (external) external.removeEventListener('abort', onExternalAbort)
    },
  }
}

async function readBodyCapped(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    const raw = await response.text()
    if (raw.length <= maxBytes) return { text: raw, truncated: false }
    return { text: raw.slice(0, maxBytes), truncated: true }
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        truncated = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return {
    text: new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(merged),
    truncated,
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function buildHopHeaders(
  base: Record<string, string> | undefined,
  sameOriginAndScheme: boolean,
): Headers {
  const headers = new Headers({
    'user-agent': DEFAULT_USER_AGENT,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...base,
  })
  if (!sameOriginAndScheme) {
    for (const key of SENSITIVE_HEADERS) {
      headers.delete(key)
    }
  }
  return headers
}

/**
 * 带逐跳 SSRF 校验、跨源/协议降级凭据剥离、超时控制与字节流上限的文本抓取。
 */
export async function fetchSafeText(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeTextResponse> {
  const fetchFn = options.fetchImpl ?? fetch
  const maxRedirects = options.maxRedirects ?? 3
  const maxBytes = options.maxBytes ?? 128 * 1024
  const timeoutMs = options.timeoutMs ?? 8000
  const allowHttp = options.allowHttp ?? true
  const { signal, cleanup } = linkAbortSignal(timeoutMs, options.signal)

  try {
    const initial = assertSafePublicUrl(rawUrl, { allowHttp })
    let current = initial
    // 单调不可逆标志：一旦任一跳发生跨源或协议变更，后续即使折返原源也不再附带敏感凭据
    let sendSensitive = true
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (current.origin !== initial.origin || current.protocol !== initial.protocol) {
        sendSensitive = false
      }
      const headers = buildHopHeaders(options.headers, sendSensitive)
      const res = await fetchFn(current.href, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal,
      })

      if (isRedirectStatus(res.status)) {
        const location = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!location || hop === maxRedirects) {
          return {
            ok: false,
            status: res.status,
            url: current.href,
            contentType: res.headers.get('content-type') ?? '',
            text: '',
            truncated: false,
          }
        }
        const nextHref = new URL(location, current.href).href
        current = assertSafePublicUrl(nextHref, { allowHttp })
        continue
      }

      const contentType = res.headers.get('content-type') ?? ''
      const { text, truncated } = await readBodyCapped(res, maxBytes)
      return {
        ok: res.ok,
        status: res.status,
        url: current.href,
        contentType,
        text,
        truncated,
      }
    }

    throw new Error('重定向次数超出上限')
  } finally {
    cleanup()
  }
}

/** 安全追踪短链跳转（如 b23.tv / bili2233.cn），只读 Location 头、不下载响应正文，每跳均做 SSRF 校验与跨源凭据剥离。 */
export async function resolveSafeRedirect(
  rawUrl: string,
  options: Pick<SafeFetchOptions, 'timeoutMs' | 'maxRedirects' | 'allowHttp' | 'headers' | 'signal' | 'fetchImpl'> & {
    /** 命中目标地址格式后提前终止后续跳转（如已解析出 B 站 BV/av 号，避免继续访问 www.bilibili.com 触发 412） */
    stopWhen?: (url: string) => boolean
  } = {},
): Promise<string> {
  const fetchFn = options.fetchImpl ?? fetch
  const maxRedirects = options.maxRedirects ?? 3
  const timeoutMs = options.timeoutMs ?? 6000
  const allowHttp = options.allowHttp ?? false
  const { signal, cleanup } = linkAbortSignal(timeoutMs, options.signal)

  try {
    const initial = assertSafePublicUrl(rawUrl, { allowHttp })
    let current = initial
    let sendSensitive = true
    for (let hop = 0; hop < maxRedirects; hop++) {
      if (options.stopWhen?.(current.href)) return current.href
      if (current.origin !== initial.origin || current.protocol !== initial.protocol) {
        sendSensitive = false
      }
      const headers = buildHopHeaders(options.headers, sendSensitive)
      const res = await fetchFn(current.href, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal,
      })
      await res.body?.cancel().catch(() => {})
      if (!isRedirectStatus(res.status)) return current.href
      const location = res.headers.get('location')
      if (!location) return current.href
      current = assertSafePublicUrl(new URL(location, current.href).href, { allowHttp })
      if (options.stopWhen?.(current.href)) return current.href
    }
    return current.href
  } finally {
    cleanup()
  }
}
