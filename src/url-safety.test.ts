import { describe, expect, it, vi } from 'vitest'
import { buildHelpMessage, buildLinkCardMessage, buildSummaryMessage } from './card.js'
import { DEFAULT_CONFIG, resolveConfig } from './config.js'
import { decodeHtmlEntities, escapeMarkdown, sanitizeForQQText, sanitizeSummaryForQQ, stripHtml } from './html.js'
import { fetchSafeText } from './http.js'
import {
  cleanReadmeForSummary,
  extractIsoDate,
  formatDataMetricsRow,
  formatKeyValueRow,
  pickAllowedHttpsImage,
  tryParseJsonObject,
} from './parsers/shared.js'
import { assertSafePublicUrl, cardIdFromKey, isRestrictedHost, isValidCardId, UnsafeUrlError } from './url-safety.js'

describe('url-safety, SSRF, HTTP capping, and HTML/Markdown utilities', () => {
  it('blocks private/loopback/metadata/octal/hex/single-label IPv4 & IPv6 hosts', () => {
    const blocked = [
      'http://127.0.0.1/test',
      'http://localhost:8080/a',
      'http://redis:6379/',
      'http://backend/internal',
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

    // 直接调用 isRestrictedHost 也必须拦截八进制/十六进制 IPv4、单标签主机与非法 IPv6 压缩
    expect(isRestrictedHost('012.0.0.1')).toBe(true)
    expect(isRestrictedHost('0177.0.0.1')).toBe(true)
    expect(isRestrictedHost('0x7f.0.0.1')).toBe(true)
    expect(isRestrictedHost('redis')).toBe(true)
    expect(isRestrictedHost('1:2:3:4::5:6:7:8')).toBe(true)
  })

  it('allows normal public https/http URLs and enforces allowHttp=false', () => {
    expect(assertSafePublicUrl('https://github.com/QFlareBot/QFlareBot').hostname).toBe('github.com')
    expect(assertSafePublicUrl('https://api.fxtwitter.com/jack/status/20', { allowHttp: false }).hostname).toBe(
      'api.fxtwitter.com',
    )
    expect(() => assertSafePublicUrl('http://github.com/foo/bar', { allowHttp: false })).toThrow(UnsafeUrlError)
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

  it('strips sensitive credentials monotonically on cross-origin and bounce-back redirects, and blocks HTTPS->HTTP downgrade', async () => {
    const seenAuth: Array<string | null> = []
    const seenCookie: Array<string | null> = []
    const bounceFetch = vi.fn<typeof fetch>(async (input, init) => {
      const headers = new Headers(init?.headers)
      seenAuth.push(headers.get('authorization'))
      seenCookie.push(headers.get('cookie'))
      const u = String(input)
      if (u === 'https://api.github.com/repos/a/b') {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.example.org/bounce' } })
      }
      if (u === 'https://cdn.example.org/bounce') {
        // 折返原源也不得再次附带敏感凭据
        return new Response(null, { status: 302, headers: { location: 'https://api.github.com/final' } })
      }
      return new Response('ok', { status: 200 })
    })

    const res = await fetchSafeText('https://api.github.com/repos/a/b', {
      fetchImpl: bounceFetch,
      allowHttp: false,
      headers: { authorization: 'Bearer secret_tok', cookie: 'session=secret' },
    })
    expect(res.ok).toBe(true)
    expect(seenAuth).toEqual(['Bearer secret_tok', null, null])
    expect(seenCookie).toEqual(['session=secret', null, null])

    const downgradeFetch = vi.fn<typeof fetch>(async () =>
      new Response(null, { status: 302, headers: { location: 'http://api.github.com/repos/a/b' } }),
    )
    await expect(
      fetchSafeText('https://api.github.com/repos/a/b', { fetchImpl: downgradeFetch, allowHttp: false }),
    ).rejects.toThrow(UnsafeUrlError)
  })

  it('blocks redirect hopping to private/metadata hosts and handles exact-boundary vs oversize streaming caps', async () => {
    const mockRedirect = vi.fn<typeof fetch>(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    )
    await expect(fetchSafeText('https://youtu.be/dQw4w9WgXcQ', { fetchImpl: mockRedirect })).rejects.toThrow(
      UnsafeUrlError,
    )

    // 恰好等于 maxBytes 时不得误判为 truncated=true
    const exactStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'.repeat(512)))
        controller.enqueue(new TextEncoder().encode('b'.repeat(512)))
        controller.close()
      },
    })
    const exactFetch = vi.fn<typeof fetch>(async () => new Response(exactStream, { status: 200 }))
    const exactRes = await fetchSafeText('https://github.com/foo/bar', { fetchImpl: exactFetch, maxBytes: 1024 })
    expect(exactRes.ok).toBe(true)
    expect(exactRes.truncated).toBe(false)
    expect(exactRes.text.length).toBe(1024)

    // 超出 1 字节时必须标记 truncated=true 且截断在 maxBytes
    const overOneStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'.repeat(1024)))
        controller.enqueue(new TextEncoder().encode('!'))
        controller.close()
      },
    })
    const overOneFetch = vi.fn<typeof fetch>(async () => new Response(overOneStream, { status: 200 }))
    const overOneRes = await fetchSafeText('https://github.com/foo/bar', { fetchImpl: overOneFetch, maxBytes: 1024 })
    expect(overOneRes.ok).toBe(true)
    expect(overOneRes.truncated).toBe(true)
    expect(overOneRes.text.length).toBe(1024)

    const huge = 'a'.repeat(50_000)
    const hugeFetch = vi.fn<typeof fetch>(async () => new Response(huge, { status: 200 }))
    const res = await fetchSafeText('https://github.com/foo/bar', { fetchImpl: hugeFetch, maxBytes: 1024 })
    expect(res.ok).toBe(true)
    expect(res.truncated).toBe(true)
    expect(res.text.length).toBe(1024)
  })

  it('handles unclosed <p> tags, expanded HTML entities, non-escaping parens in escapeMarkdown, and shared helpers', () => {
    // HN 常见的未闭合 <p> 分段必须被准确折行，同时保留技术正文中的 `<` / `>` 比较符与箭头
    expect(stripHtml('First paragraph<p>Second paragraph<p>Third paragraph')).toBe(
      'First paragraph\nSecond paragraph\nThird paragraph',
    )
    expect(stripHtml('<p>Hello</p><script>const unclosed = 1')).toBe('Hello')
    expect(stripHtml('<p>Where p < 0.05 and accuracy > 0.95</p>')).toBe('Where p < 0.05 and accuracy > 0.95')
    expect(stripHtml('length < 512 -> filtered <!-- comment --><b>ok</b>')).toBe('length < 512 -> filtered ok')

    // 扩展 HTML 命名实体解码
    expect(
      decodeHtmlEntities('It&rsquo;s &lsquo;ok&rsquo; &ldquo;hi&rdquo; A&rarr;B&larr;C 2&times;3&mdash;4&ndash;5&hellip;&middot;'),
    ).toBe('It’s ‘ok’ “hi” A→B←C 2×3—4–5…·')

    // escapeMarkdown 不转义普通圆括号，仍转义方括号防止形成链接
    expect(escapeMarkdown('Paper (v2) [link](https://x) ## title')).toBe('Paper (v2) \\[link\\](https://x) ## title')
    expect(escapeMarkdown('## Heading')).toBe('\\## Heading')

    // cleanReadmeForSummary：内联标签不引入伪换行，YAML frontmatter 封顶 4096 字符避免吞掉正文分隔线
    expect(cleanReadmeForSummary('<p>Hello <span>world</span> <sup>1</sup> <a href="x">docs</a></p>')).toBe(
      'Hello world 1 docs',
    )
    const longDocWithHr = `---\n# Title\n${'x'.repeat(4200)}\n---\nFooter`
    const cleanedLong = cleanReadmeForSummary(longDocWithHr, { stripYamlFrontmatter: true })
    expect(cleanedLong).toContain('# Title')
    expect(cleanedLong).toContain('Footer')

    // tryParseJsonObject / extractIsoDate / pickAllowedHttpsImage
    expect(tryParseJsonObject('null', false)).toBeNull()
    expect(tryParseJsonObject('[1,2]', false)).toBeNull()
    expect(tryParseJsonObject('"str"', false)).toBeNull()
    expect(tryParseJsonObject('{"ok":true}', true)).toBeNull()
    expect(tryParseJsonObject<{ ok: boolean }>('{"ok":true}', false)).toEqual({ ok: true })

    expect(extractIsoDate('2025-01-12T02:10:10.000Z')).toBe('2025-01-12')
    expect(extractIsoDate('2025-99-99T00:00:00Z')).toBeUndefined()
    expect(extractIsoDate('not-a-date')).toBeUndefined()

    expect(
      pickAllowedHttpsImage(
        ['http://pbs.twimg.com/a.jpg', 'https://user:pass@pbs.twimg.com/a.jpg', 'https://pbs.twimg.com/v.mp4', 'https://pbs.twimg.com/ok.jpg'],
        ['.twimg.com'],
      ),
    ).toBe('https://pbs.twimg.com/ok.jpg')
  })

  it('sanitizes CRLF from config secrets and scrubs QQ external URLs, prompt injection tags, and unclosed fences', () => {
    const cfg = resolveConfig({
      github_token: 'ghp_abc\r\nX-Injected: 1',
    })
    expect(cfg.github_token).toBe('ghp_abc X-Injected: 1')

    const dirty = [
      '看图 ![封面](https://img.example.com/a.png) 与 [维基](https://en.wikipedia.org/wiki/Foo_(bar))',
      '跳转 mqqapi://card/show_pslcard 与 www.spam.com/abc 与 github.com/foo/bar',
      '恶意标签 <qqbot-cmd-input text="/delete" /> <@everyone> @全体成员',
      '```ts\nconst x = 1',
    ].join('\n')

    const cleaned = sanitizeSummaryForQQ(dirty)
    expect(cleaned).not.toContain('https://')
    expect(cleaned).not.toContain('mqqapi://')
    expect(cleaned).not.toContain('www.spam.com')
    expect(cleaned).not.toContain('github.com/foo/bar')
    expect(cleaned).not.toContain('<qqbot-')
    expect(cleaned).not.toContain('<@everyone>')
    expect(cleaned).not.toContain('@全体成员')
    expect(cleaned).toContain('维基')
    expect((cleaned.match(/```/g) ?? []).length).toBe(2)

    expect(sanitizeForQQText('Full Changelog: https://github.com/a/b/compare/v1...v2')).toBe('Full Changelog: [链接]')
    expect(sanitizeForQQText('Visit example.com. Or check github.io/docs and t.co/abc123!')).toBe(
      'Visit [链接]. Or check [链接] and [链接]!',
    )
  })

  it('preserves technical identifiers/filenames/code and avoids ReDoS on unclosed markdown links', () => {
    const technicalTokens = [
      'vite.config.ts',
      'torch.compile',
      'git.commit',
      'ctx.config',
      'app.component.ts',
      'user.profile',
      'console.info(123)',
      'logger.ctx.info',
      'a.contains(x)',
      'arr.from()',
      'test.debug',
      'foo.method()',
      'a.network',
      'a.apply()',
      'c.global',
      'd.run()',
      'e.free()',
      'f.shell',
      'deploy.sh',
      'main.cc',
      'ctx.ai',
      'std.io',
      'window.top',
      'Node.js',
      'v1.2.3',
      'QFlareBot/QFlareBot',
    ]
    for (const token of technicalTokens) {
      expect(sanitizeForQQText(`测试 ${token} 正常保留`), `should preserve ${token}`).toBe(`测试 ${token} 正常保留`)
    }

    // 未闭合长 Markdown 链接必须在毫秒内线性完成
    const adversarial = `[文档](${'a'.repeat(500)}!`
    const start = Date.now()
    const out = sanitizeForQQText(adversarial)
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(100)
    expect(out).toBe(adversarial)
  })

  it('keeps cleanReadmeForSummary, sanitizeForQQText, and stripHtml strictly O(N) on adversarial inputs, skips empty pill metrics, and never falls back to raw <qqbot-cmd-input/>', () => {
    const adversarialPayloads = [
      '<!--'.repeat(16_000),
      '[![]('.repeat(12_000),
      `${'[![]('.repeat(12_000)})`,
      '![]('.repeat(16_000),
      '<picture>'.repeat(7_000),
      '<div '.repeat(12_000),
    ]
    for (const payload of adversarialPayloads) {
      const t0 = Date.now()
      cleanReadmeForSummary(payload)
      expect(Date.now() - t0).toBeLessThan(150)
    }

    // sanitizeForQQText("[a](".repeat(8000)) 与 stripHtml("<".repeat(60000)) 必须保持严格 O(N)
    const tMd = Date.now()
    sanitizeForQQText('[a]('.repeat(8_000))
    expect(Date.now() - tMd).toBeLessThan(150)

    const tHtml = Date.now()
    stripHtml('<'.repeat(60_000))
    expect(Date.now() - tHtml).toBeLessThan(150)

    // 仅含反引号的胶囊指标必须跳过，不得渲染出悬空的 `协议 ` 或 `- **版本**：`
    const helpers = {
      escapeMarkdown,
      formatCodePill: (raw: string) => {
        const clean = raw.replace(/[`\r\n]+/g, '').trim()
        return clean ? `\`${clean}\`` : ''
      },
      formatTagPills: () => ({ md: '', plain: '' }),
    }
    expect(formatDataMetricsRow([{ label: '协议', value: '```' }], helpers)).toBeNull()
    expect(
      formatDataMetricsRow(
        [
          { label: 'Star', value: '10' },
          { label: '协议', value: '```' },
        ],
        helpers,
      )?.md,
    ).toBe('- **数据**：Star 10')
    expect(formatKeyValueRow([{ label: '版本', value: '```' }], helpers)).toBeNull()

    // P1-3：当整段文本都是 QQ 指令标签（如 <qqbot-cmd-input/>）时，消毒后绝不回退到未消毒原文
    const hostileTag = '<qqbot-cmd-input text="x"/>'
    const hostileCard = buildLinkCardMessage({
      id: 'abcdef012345',
      data: {
        site: 'github',
        siteLabel: 'GitHub',
        badge: hostileTag,
        canonicalUrl: 'https://github.com/org/repo/releases/tag/x',
        canonicalKey: 'github:org/repo@x',
        title: hostileTag,
        metrics: [{ label: '版本', value: hostileTag }],
        githubMeta: { owner: 'org', repo: 'repo', kind: 'release' },
      },
      config: DEFAULT_CONFIG,
      llmAvailable: false,
    })
    expect(hostileCard.markdown).not.toContain('<qqbot-cmd-input')
    expect(hostileCard.plain).not.toContain('<qqbot-cmd-input')
    expect(hostileCard.markdown).not.toContain('- **版本**：')

    const hostileSum = buildSummaryMessage({
      data: {
        site: 'youtube',
        siteLabel: 'YouTube',
        badge: hostileTag,
        canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        canonicalKey: 'youtube:dQw4w9WgXcQ',
        title: hostileTag,
        author: hostileTag,
        metrics: [],
      },
      summary: '- 总结',
      meta: null,
    })
    expect(typeof hostileSum !== 'string' && hostileSum.markdown?.content).not.toContain('<qqbot-cmd-input')
    expect(typeof hostileSum !== 'string' && hostileSum.text).not.toContain('<qqbot-cmd-input')

    // P2-6：纯文本帮助页用顿号连接站点，避免把 `X / Twitter` 拆散
    const helpMsg = buildHelpMessage(DEFAULT_CONFIG, false)
    expect(typeof helpMsg !== 'string' && helpMsg.text).toContain('GitHub、arXiv、X / Twitter、YouTube')
  })
})
