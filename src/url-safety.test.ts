import { describe, expect, it, vi } from 'vitest'
import { fetchSafeText, resolveSafeRedirect } from './http.js'
import { assertSafePublicUrl, cardIdFromKey, isRestrictedHost, isValidCardId, UnsafeUrlError } from './url-safety.js'

describe('url-safety & SSRF protection', () => {
  it('blocks private/loopback/metadata IPv4, IPv6, and internal hostnames', () => {
    const blocked = [
      'http://127.0.0.1/test',
      'http://localhost:8080/a',
      'http://10.0.0.1/internal',
      'http://172.16.5.1/admin',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://192.0.0.192/opc/v2/',
      'http://0.0.0.0/',
      'http://2130706433/',
      'http://0x7f000001/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[fd00:ec2::254]/',
      'http://[fe80::1]/',
      'http://[64:ff9b::169.254.169.254]/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://service.local/api',
      'https://db.internal/health',
      'https://user:pass@github.com/owner/repo',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ]
    for (const url of blocked) {
      expect(() => assertSafePublicUrl(url), `should block ${url}`).toThrow(UnsafeUrlError)
    }
  })

  it('allows normal public https/http URLs', () => {
    expect(assertSafePublicUrl('https://github.com/QFlareBot/QFlareBot').hostname).toBe('github.com')
    expect(assertSafePublicUrl('https://api.bilibili.com/x/web-interface/view?bvid=BV1xx411c7mD').hostname).toBe(
      'api.bilibili.com',
    )
    expect(isRestrictedHost('export.arxiv.org')).toBe(false)
  })

  it('generates deterministic 12-char lowercase hex card IDs', async () => {
    const a = await cardIdFromKey('github:qflarebot/qflarebot')
    const b = await cardIdFromKey('github:qflarebot/qflarebot')
    const c = await cardIdFromKey('github:other/repo')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(isValidCardId(a)).toBe(true)
    expect(isValidCardId('not-a-valid-id')).toBe(false)
  })

  it('blocks redirect hopping to private/metadata hosts', async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    )
    await expect(
      fetchSafeText('https://b23.tv/abc123', { fetchImpl: mockFetch }),
    ).rejects.toThrow(UnsafeUrlError)

    await expect(
      resolveSafeRedirect('https://b23.tv/abc123', { fetchImpl: mockFetch }),
    ).rejects.toThrow(UnsafeUrlError)
  })

  it('caps streaming response body bytes without reading unbounded data', async () => {
    const huge = 'a'.repeat(50_000)
    const mockFetch = vi.fn<typeof fetch>(async () =>
      new Response(huge, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    )
    const res = await fetchSafeText('https://github.com/foo/bar', {
      fetchImpl: mockFetch,
      maxBytes: 1024,
    })
    expect(res.ok).toBe(true)
    expect(res.truncated).toBe(true)
    expect(res.text.length).toBe(1024)
  })
})
