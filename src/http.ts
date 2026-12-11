import { assertSafePublicUrl } from './url-safety.js'

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export interface SafeFetchOptions {
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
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

/**
 * 带逐跳 SSRF 校验、超时控制与字节流上限的文本抓取。
 * 防止恶意重定向绕过内网防护，也防止超大响应挤爆 Workers 128 MB 内存 / 10 ms CPU 预算。
 */
export async function fetchSafeText(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeTextResponse> {
  const fetchFn = options.fetchImpl ?? fetch
  const maxRedirects = options.maxRedirects ?? 3
  const maxBytes = options.maxBytes ?? 128 * 1024
  const timeoutMs = options.timeoutMs ?? 8000
  const { signal, cleanup } = linkAbortSignal(timeoutMs, options.signal)

  try {
    let current = assertSafePublicUrl(rawUrl).href
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const headers = new Headers({
        'user-agent': DEFAULT_USER_AGENT,
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...options.headers,
      })
      const res = await fetchFn(current, {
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
            url: current,
            contentType: res.headers.get('content-type') ?? '',
            text: '',
            truncated: false,
          }
        }
        const nextUrl = new URL(location, current).href
        current = assertSafePublicUrl(nextUrl).href
        continue
      }

      const contentType = res.headers.get('content-type') ?? ''
      const { text, truncated } = await readBodyCapped(res, maxBytes)
      return {
        ok: res.ok,
        status: res.status,
        url: current,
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

/** 安全追踪短链跳转（如 b23.tv），只读 Location 头、不下载响应正文，每跳均做 SSRF 校验。 */
export async function resolveSafeRedirect(
  rawUrl: string,
  options: Pick<SafeFetchOptions, 'timeoutMs' | 'maxRedirects' | 'headers' | 'signal' | 'fetchImpl'> = {},
): Promise<string> {
  const fetchFn = options.fetchImpl ?? fetch
  const maxRedirects = options.maxRedirects ?? 3
  const timeoutMs = options.timeoutMs ?? 6000
  const { signal, cleanup } = linkAbortSignal(timeoutMs, options.signal)

  try {
    let current = assertSafePublicUrl(rawUrl).href
    for (let hop = 0; hop < maxRedirects; hop++) {
      const res = await fetchFn(current, {
        method: 'GET',
        headers: {
          'user-agent': DEFAULT_USER_AGENT,
          ...options.headers,
        },
        redirect: 'manual',
        signal,
      })
      await res.body?.cancel().catch(() => {})
      if (!isRedirectStatus(res.status)) return current
      const location = res.headers.get('location')
      if (!location) return current
      current = assertSafePublicUrl(new URL(location, current).href).href
    }
    return current
  } finally {
    cleanup()
  }
}
