import type { Route } from '@qqbot/sdk'
import { resolveConfig, type Config } from './config.js'
import { DEFAULT_USER_AGENT } from './http.js'
import { loadCard } from './store.js'
import { assertSafePublicUrl, isValidCardId } from './url-safety.js'

const MAX_PROXY_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_REDIRECTS = 3

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/**
 * 仅用于代理 D1 中已登记卡片的防盗链封面图（如知乎 zhimg.com）：
 * - 按 :id 查库，不接受任意 URL 参数，绝不构成开放代理；
 * - 逐跳校验重定向目标防 SSRF；
 * - 流式透传给 QQ 富媒体服务器，不经 Worker base64 编码。
 */
export function createRoutes(fetchImpl?: typeof fetch): Route<Config>[] {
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
        if (!card?.data.coverUrl) {
          return new Response('Not Found', { status: 404 })
        }

        const config = resolveConfig(ctx.config)
        const fetchFn = fetchImpl ?? fetch
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), Math.min(config.request_timeout_ms, 8000))

        try {
          let current = assertSafePublicUrl(card.data.coverUrl).href
          let res: Response | null = null

          for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const headers: Record<string, string> = {
              'user-agent': DEFAULT_USER_AGENT,
              accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
            }
            if (card.data.coverReferer) {
              headers.referer = card.data.coverReferer
            }
            const attempt = await fetchFn(current, {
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
              current = assertSafePublicUrl(new URL(loc, current).href).href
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
          if (!contentType.startsWith('image/')) {
            await res.body?.cancel().catch(() => {})
            return new Response('Unsupported Media Type', { status: 415 })
          }

          const lengthHeader = res.headers.get('content-length')
          if (lengthHeader && Number(lengthHeader) > MAX_PROXY_IMAGE_BYTES) {
            await res.body?.cancel().catch(() => {})
            return new Response('Payload Too Large', { status: 413 })
          }

          const outHeaders = new Headers({
            'content-type': contentType,
            'cache-control': 'public, max-age=3600',
            'x-content-type-options': 'nosniff',
          })
          if (lengthHeader) outHeaders.set('content-length', lengthHeader)
          return new Response(res.body, { status: 200, headers: outHeaders })
        } catch {
          return new Response('Bad Gateway', { status: 502 })
        } finally {
          clearTimeout(timer)
        }
      },
    },
  ]
}
