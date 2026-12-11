import type { Route } from '@qqbot/sdk'
import { resolveConfig, type Config } from './config.js'
import { DEFAULT_USER_AGENT } from './http.js'
import { loadCard } from './store.js'
import { assertSafePublicUrl, isValidCardId } from './url-safety.js'

export const MAX_PROXY_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_REDIRECTS = 3

/** 仅放行 QQ 富媒体支持的常见光栅图类型，显式拒绝 image/svg+xml */
const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
])

/** 封面代理主机白名单（纵深防御：即使降级页 OG 标签含异常图片链接，也不代理任意第三方域） */
const ALLOWED_PROXY_HOST_SUFFIXES = ['.zhimg.com', '.hdslb.com']

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function isAllowedProxyHost(hostname: string): boolean {
  const host = hostname.replace(/\.+$/, '').toLowerCase()
  return ALLOWED_PROXY_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function parseStrictNonNegativeInt(raw: string | null): number | undefined {
  if (!raw || !/^\d{1,12}$/.test(raw.trim())) return undefined
  const value = Number(raw.trim())
  return Number.isSafeInteger(value) ? value : undefined
}

/**
 * 带字节上限与生命周期超时释放的透传流：
 * - 防 chunked 响应绕过 Content-Length 检查打满内存/流量；
 * - 直到流结束、出错或被消费端取消时才清理超时定时器。
 */
function createBoundedStream(
  upstream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onDone: () => void,
): ReadableStream<Uint8Array> {
  let received = 0
  let finished = false
  const finish = () => {
    if (!finished) {
      finished = true
      onDone()
    }
  }
  const reader = upstream.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          finish()
          controller.close()
          return
        }
        if (!value || value.byteLength === 0) return
        received += value.byteLength
        if (received > maxBytes) {
          await reader.cancel().catch(() => {})
          finish()
          controller.error(new Error('Image exceeds proxy size limit'))
          return
        }
        controller.enqueue(value)
      } catch (err) {
        finish()
        controller.error(err)
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      finish()
    },
  })
}

/**
 * 仅用于代理 D1 中已登记且标记 coverNeedsProxy 的防盗链封面图（如知乎 zhimg.com）：
 * - 按 :id 查库并校验 coverNeedsProxy 与白名单图片域，绝不构成开放代理；
 * - 强制 HTTPS（禁止协议降级）并逐跳校验重定向目标防 SSRF；
 * - 仅放行光栅图 MIME，流式强制字节上限且在流结束时才释放超时器。
 */
export function createRoutes(fetchImpl?: typeof fetch, maxBytes = MAX_PROXY_IMAGE_BYTES): Route<Config>[] {
  return [
    {
      method: 'GET',
      path: '/img/:id',
      handler: async ({ ctx, params }) => {
        const id = params.id ?? ''
        if (!isValidCardId(id)) {
          return new Response('Not Found', { status: 404 })
        }

        const card = await loadCard(ctx.db, id)
        if (!card?.data.coverUrl || !card.data.coverNeedsProxy) {
          return new Response('Not Found', { status: 404 })
        }

        const config = resolveConfig(ctx.config)
        const fetchFn = fetchImpl ?? fetch
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), Math.min(config.request_timeout_ms, 8000))
        let handedOffToStream = false

        try {
          let current = assertSafePublicUrl(card.data.coverUrl, { allowHttp: false })
          if (!isAllowedProxyHost(current.hostname)) {
            return new Response('Forbidden', { status: 403 })
          }

          let res: Response | null = null
          for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const headers: Record<string, string> = {
              'user-agent': DEFAULT_USER_AGENT,
              accept: 'image/avif,image/webp,image/apng,image/jpeg,image/png,image/gif,*/*;q=0.5',
            }
            if (card.data.coverReferer) {
              headers.referer = card.data.coverReferer
            }
            const attempt = await fetchFn(current.href, {
              method: 'GET',
              headers,
              redirect: 'manual',
              signal: controller.signal,
            })

            if (isRedirect(attempt.status)) {
              const loc = attempt.headers.get('location')
              await attempt.body?.cancel().catch(() => {})
              if (!loc || hop === MAX_REDIRECTS) {
                return new Response('Bad Gateway', { status: 502 })
              }
              current = assertSafePublicUrl(new URL(loc, current.href).href, { allowHttp: false })
              if (!isAllowedProxyHost(current.hostname)) {
                return new Response('Forbidden', { status: 403 })
              }
              continue
            }

            res = attempt
            break
          }

          if (!res || !res.ok) {
            await res?.body?.cancel().catch(() => {})
            return new Response('Bad Gateway', { status: 502 })
          }

          const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
          if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
            await res.body?.cancel().catch(() => {})
            return new Response('Unsupported Media Type', { status: 415 })
          }

          const parsedLength = parseStrictNonNegativeInt(res.headers.get('content-length'))
          if (parsedLength !== undefined && parsedLength > maxBytes) {
            await res.body?.cancel().catch(() => {})
            return new Response('Payload Too Large', { status: 413 })
          }

          const outHeaders = new Headers({
            'content-type': contentType === 'image/jpg' ? 'image/jpeg' : contentType,
            'cache-control': 'public, max-age=3600',
            'x-content-type-options': 'nosniff',
          })
          if (parsedLength !== undefined) {
            outHeaders.set('content-length', String(parsedLength))
          }

          if (!res.body) {
            return new Response(null, { status: 502 })
          }

          handedOffToStream = true
          const bounded = createBoundedStream(res.body, maxBytes, () => clearTimeout(timer))
          return new Response(bounded, { status: 200, headers: outHeaders })
        } catch {
          return new Response('Bad Gateway', { status: 502 })
        } finally {
          if (!handedOffToStream) {
            clearTimeout(timer)
          }
        }
      },
    },
  ]
}
