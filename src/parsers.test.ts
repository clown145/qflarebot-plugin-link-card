import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from './config.js'
import {
  BARE_BV_REGEX_PATTERN,
  extractTargets,
  fetchGithubReadme,
  ParseError,
  parseTarget,
  URL_TRIGGER_REGEX_PATTERN,
} from './parsers/index.js'

const urlTriggerRe = new RegExp(URL_TRIGGER_REGEX_PATTERN, 'i')
const bareBvTriggerRe = new RegExp(BARE_BV_REGEX_PATTERN)

function matchesAnyTrigger(text: string): boolean {
  return urlTriggerRe.test(text) || bareBvTriggerRe.test(text)
}

describe('extractTargets & split trigger regexes', () => {
  it('matches the 4 supported platforms, enforces strict case-sensitive Base58 BV, and ignores generic URLs', () => {
    expect(matchesAnyTrigger('看看这个 https://www.bilibili.com/video/BV1GJ411x7h7/')).toBe(true)
    expect(matchesAnyTrigger('国际路径 https://www.bilibili.com/zh-Hans/video/BV1NQfVBwEdF')).toBe(true)
    expect(matchesAnyTrigger('短链 https://b23.tv/AbCdEf1')).toBe(true)
    expect(matchesAnyTrigger('新版短链 https://bili2233.cn/A2uNFCU')).toBe(true)
    expect(matchesAnyTrigger('快看BV1GJ411x7h7太强了')).toBe(true)
    expect(matchesAnyTrigger('项目 https://github.com/QFlareBot/QFlareBot')).toBe(true)
    expect(matchesAnyTrigger('论文 https://arxiv.org/abs/2401.12345')).toBe(true)
    expect(matchesAnyTrigger('裸论文号 arXiv:2401.12345v2')).toBe(true)
    expect(matchesAnyTrigger('旧论文号 arXiv:hep-th/9901001')).toBe(true)
    expect(matchesAnyTrigger('知乎 https://zhuanlan.zhihu.com/p/123456789')).toBe(true)

    // 普通网页、非 Base58 伪 BV 号、小写 bv 或其他域名路径中的 BV 不触发任何预筛正则
    expect(matchesAnyTrigger('普通网页 https://example.com/blog/hello')).toBe(false)
    expect(matchesAnyTrigger('其他域名 https://example.com/BV1GJ411x7h7')).toBe(false)
    expect(matchesAnyTrigger('非法小写 bv1GJ411x7h7 或含 0OIl BV1O0Il12345')).toBe(false)
    expect(matchesAnyTrigger('今天晚饭吃什么')).toBe(false)
    expect(extractTargets('普通网页 https://example.com/blog/hello', DEFAULT_CONFIG)).toEqual([])
  })

  it('extracts targets cleanly across Chinese punctuation, rejects GitHub dot-traversal, and preserves multi-segment tags', () => {
    const targets = extractTargets(
      '推荐（https://github.com/QFlareBot/QFlareBot.git），拦截 https://github.com/foo/..git 与 https://github.com/foo/...git 与 https://github.com/foo/bar/releases/tag/v1/%2e%2e/x 与 https://github.com/settings/profile，发布 https://github.com/QFlareBot/QFlareBot/releases/tag/@qqbot/sdk@0.9.1 和快看https://arxiv.org/pdf/2401.12345.pdf太强了。',
      { ...DEFAULT_CONFIG, max_links_per_message: 3 },
    )
    expect(targets).toHaveLength(3)
    expect(targets[0]).toMatchObject({ site: 'github', kind: 'repo', owner: 'QFlareBot', repo: 'QFlareBot' })
    expect(targets[1]).toMatchObject({ site: 'github', kind: 'release', tag: '@qqbot/sdk@0.9.1' })
    expect(targets[2]).toMatchObject({ site: 'arxiv', kind: 'paper', arxivId: '2401.12345' })
  })

  it('supports GitHub issues/PRs, legacy bare arXiv, Zhihu targets, and bare BV/arXiv toggles', () => {
    const text =
      'https://github.com/a/b/pull/42 https://github.com/a/b/issues/7 arXiv:hep-th/9901001 https://www.zhihu.com/question/111/answer/222'
    const targets = extractTargets(text, { ...DEFAULT_CONFIG, max_links_per_message: 4 }, { limit: 4 })
    expect(targets.map((t) => `${t.site}:${t.kind}`)).toEqual(['github:pull', 'github:issue', 'arxiv:paper', 'zhihu:answer'])

    expect(extractTargets('看看 BV1GJ411x7h7', { ...DEFAULT_CONFIG, parse_bare_bv: false })).toEqual([])
    expect(extractTargets('论文 arXiv:2401.12345', { ...DEFAULT_CONFIG, parse_bare_arxiv: false })).toEqual([])
    expect(
      extractTargets('https://github.com/a/b', { ...DEFAULT_CONFIG, enabled_sites: ['bilibili'] }),
    ).toEqual([])
  })
})

describe('site parsers', () => {
  it('parses Bilibili video API with clean non-browser UA, resolves bili2233.cn & /zh-Hans/video/ redirects, and rejects evilbilibili.com', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url === 'https://bili2233.cn/A2uNFCU') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://www.bilibili.com/zh-Hans/video/BV1NQfVBwEdF?p=1' },
        })
      }
      if (url === 'https://b23.tv/evil') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evilbilibili.com/video/BV1GJ411x7h7' },
        })
      }
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?bvid=BV1NQfVBwEdF')) {
        const headers = new Headers(init?.headers)
        // 无 Cookie 必须发干净非浏览器 UA 且不带伪造 Referer，避免触发 -412
        expect(headers.get('user-agent')).toBe('qflarebot-plugin-link-card/0.1')
        expect(headers.get('referer')).toBeNull()
        return Response.json({
          code: 0,
          data: {
            bvid: 'BV1NQfVBwEdF',
            title: '测试视频标题',
            pic: 'http://i0.hdslb.com/bfs/archive/demo.jpg',
            desc: '这是视频简介内容',
            tname: '',
            tname_v2: '音乐',
            duration: 185,
            pubdate: 1700000000,
            owner: { name: '测试UP主' },
            stat: { view: 125000, like: 8400, coin: 2100, favorite: 3600 },
            pages: [
              { page: 1, part: '序章' },
              { page: 2, part: '实战演示' },
            ],
          },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const target = extractTargets('https://bili2233.cn/A2uNFCU', DEFAULT_CONFIG)[0]!
    const res = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(res.data.site).toBe('bilibili')
    expect(res.data.badge).toBe('BV1NQfVBwEdF')
    expect(res.data.category).toBe('音乐')
    expect(res.data.coverUrl).toBe('https://i0.hdslb.com/bfs/archive/demo.jpg')
    expect(res.data.summaryContext).toContain('P2: 实战演示')
    // 拿到 BV 号即止跳：仅 1 次短链追踪 + 1 次 API 请求，绝不再多跳去请求 www.bilibili.com
    expect(mockFetch).toHaveBeenCalledTimes(2)

    const evilTarget = extractTargets('https://b23.tv/evil', DEFAULT_CONFIG)[0]!
    await expect(parseTarget(evilTarget, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })).rejects.toThrow(ParseError)
  })

  it('falls back from api.bilibili.com 412 to api.biliapi.net and supports custom bilibili_api_base without leaking cookie', async () => {
    const mirrorFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.startsWith('https://api.bilibili.com/')) {
        return new Response('{"code":-412}', { status: 412 })
      }
      if (url.startsWith('https://api.biliapi.net/x/web-interface/view?bvid=BV1NQfVBwEdF')) {
        return Response.json({
          code: 0,
          data: { bvid: 'BV1NQfVBwEdF', title: '备用域成功', stat: { view: 500 } },
        })
      }
      return new Response('banned', { status: 412 })
    })
    const target = extractTargets('BV1NQfVBwEdF', DEFAULT_CONFIG)[0]!
    const mirrorRes = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: mirrorFetch })
    expect(mirrorRes.data.title).toBe('备用域成功')

    const relayFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      expect(url).toBe('https://bili-relay.example.com/x/web-interface/view?bvid=BV1NQfVBwEdF')
      expect(new Headers(init?.headers).get('cookie')).toBeNull()
      return Response.json({
        code: 0,
        data: { bvid: 'BV1NQfVBwEdF', title: '自建中转成功', stat: { view: 999 } },
      })
    })
    const relayRes = await parseTarget(target, {
      config: { ...DEFAULT_CONFIG, bilibili_cookie: 'SESSDATA=secret', bilibili_api_base: 'https://bili-relay.example.com/' },
      fetchImpl: relayFetch,
    })
    expect(relayRes.data.title).toBe('自建中转成功')
  })

  it('falls back to Bilibili HTML OG on -352, preserves legitimate captcha tech videos, and rejects real captcha pages', async () => {
    const ogFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('/x/web-interface/view')) return Response.json({ code: -352 })
      return new Response(
        '<html><head><meta property="og:title" content="手把手教你实现图形验证码识别_哔哩哔哩_bilibili"><meta property="og:description" content="页面简介"><meta property="og:image" content="//i1.hdslb.com/bfs/pic.jpg"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      )
    })

    const target = extractTargets('BV1GJ411x7h7', DEFAULT_CONFIG)[0]!
    const res = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: ogFetch })
    expect(res.data.title).toBe('手把手教你实现图形验证码识别')
    expect(res.data.degraded).toBe(true)

    const captchaFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('/x/web-interface/view')) return Response.json({ code: -352 })
      return new Response('<html><head><title>验证码_哔哩哔哩</title></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    })
    await expect(parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: captchaFetch })).rejects.toThrow(ParseError)
  })

  it('parses GitHub repo (including renamed repo), handles truncated/malformed JSON fallback, and lazily fetches README', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url === 'https://api.github.com/repos/oldorg/oldrepo') {
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('Bearer tok_123')
        return Response.json({
          full_name: 'neworg/newrepo',
          description: 'Renamed Cloudflare Workers Bot',
          html_url: 'https://github.com/neworg/newrepo',
          stargazers_count: 1520,
          forks_count: 120,
          open_issues_count: 8,
          language: 'TypeScript',
          license: { spdx_id: 'MIT' },
          topics: ['cloudflare-workers'],
          default_branch: 'main',
          pushed_at: '2026-12-01T10:00:00Z',
          owner: { login: 'neworg' },
        })
      }
      if (url === 'https://raw.githubusercontent.com/neworg/newrepo/main/README.md') {
        return new Response(
          '<!-- comment -->\n<div align="center"><img src="logo.png"/></div>\n[![CI](https://img.shields.io/badge/ci-pass-green)](https://example.com)\n# NewRepo\nServerless QQ Bot on Cloudflare Workers.',
          { status: 200 },
        )
      }
      return new Response('err', { status: 403 })
    })

    const cfg = { ...DEFAULT_CONFIG, github_token: 'tok_123' }
    const target = extractTargets('https://github.com/oldorg/oldrepo', cfg)[0]!
    const res = await parseTarget(target, { config: cfg, fetchImpl: mockFetch })
    expect(res.data.title).toBe('neworg/newrepo')
    expect(res.data.githubMeta).toMatchObject({ owner: 'neworg', repo: 'newrepo', defaultBranch: 'main' })
    expect(res.data.coverUrl).toBe('https://opengraph.githubassets.com/1/neworg/newrepo')
    expect(mockFetch).toHaveBeenCalledTimes(1)

    const readme = await fetchGithubReadme('neworg', 'newrepo', 'main', { config: cfg, fetchImpl: mockFetch })
    expect(readme).toContain('Serverless QQ Bot')
    expect(readme).not.toContain('img.shields.io')
    expect(readme).not.toContain('<img')
    expect(readme).not.toContain('<!-- comment -->')

    // 配置 github_token 时，超 256 KB 截断或损坏的 GitHub API JSON 不抛 SyntaxError，平滑降级到 HTML
    const truncatedJsonFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('api.github.com')) {
        return new Response('{"tag_name":"v1.0.0","body":"' + 'x'.repeat(300_000), { status: 200 })
      }
      return new Response(
        '<html><head><meta property="og:title" content="GitHub - foo/bar v1.0.0"><meta property="og:description" content="Fallback release"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      )
    })
    const relTarget = extractTargets('https://github.com/foo/bar/releases/tag/v1.0.0', cfg)[0]!
    const fb = await parseTarget(relTarget, { config: cfg, fetchImpl: truncatedJsonFetch })
    expect(fb.data.degraded).toBe(true)
    expect(fb.data.title).toBe('foo/bar v1.0.0')

    // 未配置 github_token 时直接走 GitHub 网页 SSR，不触碰匿名 api.github.com，不标降级且完整提取 Star/Fork/License/Topics/defaultBranch
    const directHtmlFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      expect(url).not.toContain('api.github.com')
      if (url === 'https://github.com/honojs/hono') {
        return new Response(
          `<html><head>
            <meta property="og:title" content="GitHub - honojs/hono: Web framework built on Web Standards">
            <meta property="og:description" content="Web framework built on Web Standards. Contribute to honojs/hono development by creating an account on GitHub.">
            <meta property="og:image" content="https://opengraph.githubassets.com/abc/honojs/hono">
          </head><body><script type="application/json">{"sidebarAboutData":{"description":"Web framework built on Web Standards","topics":[{"name":"cloudflare-workers"},{"name":"typescript"}],"stargazerCount":33515,"forksCount":1571,"stargazersPath":"/honojs/hono/stargazers","ownerLogin":"honojs","repoName":"hono","repo":{"isArchived":false,"license":{"spdxId":"MIT"}}},"defaultBranch":"main"}</script></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url === 'https://github.com/honojs/hono/pull/1') {
        return new Response(
          `<html><head>
            <meta property="og:title" content="Create LICENSE by yusukebe · Pull Request #1 · honojs/hono">
            <meta name="description" content="Web framework built on Web Standards. Contribute to honojs/hono development by creating an account on GitHub.">
          </head><body><script type="application/json">{"state":"MERGED","createdAt":"2021-12-14T20:19:48Z"}</script></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    const honoTarget = extractTargets('https://github.com/honojs/hono', DEFAULT_CONFIG)[0]!
    const honoRes = await parseTarget(honoTarget, { config: DEFAULT_CONFIG, fetchImpl: directHtmlFetch })
    expect(honoRes.data.degraded).toBeUndefined()
    expect(honoRes.data.title).toBe('honojs/hono')
    expect(honoRes.data.abstract).toBe('Web framework built on Web Standards')
    expect(honoRes.data.author).toBe('honojs')
    expect(honoRes.data.category).toBe('cloudflare-workers / typescript')
    expect(honoRes.data.metrics).toEqual([
      { label: 'Star', value: '33.5k' },
      { label: 'Fork', value: '1.6k' },
      { label: '协议', value: 'MIT' },
    ])
    expect(honoRes.data.githubMeta?.defaultBranch).toBe('main')
    expect(directHtmlFetch).toHaveBeenCalledTimes(1)

    const prTarget = extractTargets('https://github.com/honojs/hono/pull/1', DEFAULT_CONFIG)[0]!
    const prRes = await parseTarget(prTarget, { config: DEFAULT_CONFIG, fetchImpl: directHtmlFetch })
    expect(prRes.data.degraded).toBeUndefined()
    expect(prRes.data.title).toBe('Create LICENSE')
    expect(prRes.data.author).toBe('yusukebe')
    expect(prRes.data.publishedAt).toBe('2021-12-14')
    expect(prRes.data.abstract).toBeUndefined()
    expect(prRes.data.metrics).toEqual([
      { label: '类型', value: 'PR' },
      { label: '状态', value: 'Merged' },
    ])
  })

  it('parses arXiv Atom XML including >20 authors and single-quoted category attribute', async () => {
    const authorsXml = Array.from({ length: 25 }, (_, i) => `<author><name>Author ${i + 1}</name></author>`).join('\n')
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <title>Large Team Paper</title>
    <summary>A breakthrough study.</summary>
    <published>2026-06-12T17:57:34Z</published>
    ${authorsXml}
    <arxiv:primary_category term='cs.LG'/>
  </entry>
</feed>`
    const mockFetch = vi.fn<typeof fetch>(async () => new Response(atomXml, { status: 200 }))
    const target = extractTargets('arXiv:2606.12345', DEFAULT_CONFIG)[0]!
    const res = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(res.data.author).toBe('Author 1, Author 2, Author 3, Author 4 et al. (20+)')
    expect(res.data.metrics).toContainEqual({ label: '领域', value: 'cs.LG' })
    expect(res.data.metrics).toContainEqual({ label: '作者', value: '20+ 位' })
  })

  it('distinguishes legitimate Zhihu titles mentioning 403/404 from real anti-bot/login pages', async () => {
    const legitFallbackFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('/api/')) return new Response('forbidden', { status: 403 })
      return new Response(
        '<html><head><meta property="og:title" content="HTTP 403 Forbidden 与 404 错误如何排查？ - 知乎"><meta property="og:description" content="常见排查步骤"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      )
    })
    const target = extractTargets('https://www.zhihu.com/question/100/answer/200', DEFAULT_CONFIG)[0]!
    const ok = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: legitFallbackFetch })
    expect(ok.data.title).toBe('HTTP 403 Forbidden 与 404 错误如何排查？')

    const unhumanRedirectFetch = vi.fn<typeof fetch>(async (input) => {
      const u = String(input)
      if (u.includes('/api/')) return new Response('forbidden', { status: 403 })
      if (u.includes('/question/100/answer/200')) {
        return new Response(null, { status: 302, headers: { location: 'https://www.zhihu.com/account/unhuman?type=1' } })
      }
      return new Response('<html><head><title>知乎</title></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    })
    await expect(parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: unhumanRedirectFetch })).rejects.toThrow(ParseError)

    // 配置自建 fxzhihu 预览服务时可绕开 40353 且不转发 zhihu_cookie
    const previewFetch = vi.fn<typeof fetch>(async (input, init) => {
      const u = String(input)
      if (u.includes('zhihu.com/api/')) return new Response('{"error":{"code":40353}}', { status: 403 })
      if (u === 'https://fx.example.com/question/100/answer/200?redirect=false') {
        expect(new Headers(init?.headers).get('cookie')).toBeNull()
        return new Response(
          '<html><head><meta property="og:title" content="通过 fxzhihu 解析的知乎回答 - 知乎"><meta property="og:description" content="回答精华摘要"><meta property="og:image" content="https://picx.zhimg.com/v2-fx.jpg"></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    const fxRes = await parseTarget(target, {
      config: { ...DEFAULT_CONFIG, zhihu_cookie: 'z_c0=secret', zhihu_preview_base: 'https://fx.example.com/' },
      fetchImpl: previewFetch,
    })
    expect(fxRes.data.title).toBe('通过 fxzhihu 解析的知乎回答')
    expect(fxRes.data.abstract).toBe('回答精华摘要')
    expect(fxRes.data.coverNeedsProxy).toBe(true)
  })
})
