import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from './config.js'
import { extractTargets, fetchGithubReadme, ParseError, parseTarget, TRIGGER_REGEX_PATTERN } from './parsers/index.js'

const triggerRe = new RegExp(TRIGGER_REGEX_PATTERN, 'i')

describe('extractTargets & trigger regex', () => {
  it('matches the 4 supported platforms and ignores generic web URLs', () => {
    expect(triggerRe.test('看看这个 https://www.bilibili.com/video/BV1GJ411x7h7/')).toBe(true)
    expect(triggerRe.test('短链 https://b23.tv/AbCdEf1')).toBe(true)
    expect(triggerRe.test('直接发裸号 BV1GJ411x7h7 试试')).toBe(true)
    expect(triggerRe.test('项目 https://github.com/QFlareBot/QFlareBot')).toBe(true)
    expect(triggerRe.test('论文 https://arxiv.org/abs/2401.12345')).toBe(true)
    expect(triggerRe.test('裸论文号 arXiv:2401.12345v2')).toBe(true)
    expect(triggerRe.test('知乎 https://zhuanlan.zhihu.com/p/123456789')).toBe(true)

    // 普通网页与日常消息绝不触发预筛正则，避免无效冷启动
    expect(triggerRe.test('普通网页 https://example.com/blog/hello')).toBe(false)
    expect(triggerRe.test('今天晚饭吃什么')).toBe(false)
    expect(extractTargets('普通网页 https://example.com/blog/hello', DEFAULT_CONFIG)).toEqual([])
  })

  it('extracts and normalizes targets while stripping trailing punctuation and reserved GitHub paths', () => {
    const targets = extractTargets(
      '推荐（https://github.com/QFlareBot/QFlareBot.git），还有 https://github.com/settings/profile 和快看https://arxiv.org/pdf/2401.12345.pdf太强了。',
      { ...DEFAULT_CONFIG, max_links_per_message: 3 },
    )
    expect(targets).toHaveLength(2)
    expect(targets[0]).toMatchObject({ site: 'github', kind: 'repo', owner: 'QFlareBot', repo: 'QFlareBot' })
    expect(targets[1]).toMatchObject({ site: 'arxiv', kind: 'paper', arxivId: '2401.12345' })
  })

  it('supports GitHub issues, PRs, releases, Zhihu answers/questions/articles, and bare BV/arXiv toggles', () => {
    const text =
      'https://github.com/a/b/pull/42 https://github.com/a/b/releases/tag/v1.2.3 https://www.zhihu.com/question/111/answer/222'
    const targets = extractTargets(text, { ...DEFAULT_CONFIG, max_links_per_message: 3 })
    expect(targets.map((t) => `${t.site}:${t.kind}`)).toEqual(['github:pull', 'github:release', 'zhihu:answer'])

    expect(extractTargets('看看 BV1GJ411x7h7', { ...DEFAULT_CONFIG, parse_bare_bv: false })).toEqual([])
    expect(extractTargets('论文 arXiv:2401.12345', { ...DEFAULT_CONFIG, parse_bare_arxiv: false })).toEqual([])
    expect(
      extractTargets('https://github.com/a/b', { ...DEFAULT_CONFIG, enabled_sites: ['bilibili'] }),
    ).toEqual([])
  })
})

describe('site parsers', () => {
  it('parses Bilibili video API and resolves b23.tv redirects', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === 'https://b23.tv/short1') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://www.bilibili.com/video/BV1GJ411x7h7?p=1' },
        })
      }
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?bvid=BV1GJ411x7h7')) {
        return Response.json({
          code: 0,
          data: {
            bvid: 'BV1GJ411x7h7',
            title: '测试视频标题',
            pic: 'http://i0.hdslb.com/bfs/archive/demo.jpg',
            desc: '这是视频简介内容',
            tname: '科技',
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

    const target = extractTargets('https://b23.tv/short1', DEFAULT_CONFIG)[0]!
    const res = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(res.data.site).toBe('bilibili')
    expect(res.data.badge).toBe('BV1GJ411x7h7')
    expect(res.data.title).toBe('测试视频标题')
    expect(res.data.author).toBe('测试UP主')
    expect(res.data.coverUrl).toBe('https://i0.hdslb.com/bfs/archive/demo.jpg')
    expect(res.data.metrics).toEqual([
      { label: '播放', value: '12.5万' },
      { label: '点赞', value: '8400' },
      { label: '投币', value: '2100' },
      { label: '收藏', value: '3600' },
      { label: '时长', value: '03:05' },
    ])
    expect(res.data.summaryContext).toContain('P2: 实战演示')
  })

  it('falls back to Bilibili HTML OG when API returns -352 risk control', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('api.bilibili.com')) {
        return Response.json({ code: -352, message: '风控校验失败' })
      }
      return new Response(
        '<html><head><meta property="og:title" content="降级视频_哔哩哔哩_bilibili"><meta property="og:description" content="页面简介"><meta property="og:image" content="//i1.hdslb.com/bfs/pic.jpg"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      )
    })

    const target = extractTargets('BV1GJ411x7h7', DEFAULT_CONFIG)[0]!
    const res = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(res.data.title).toBe('降级视频')
    expect(res.data.degraded).toBe(true)
    expect(res.data.coverUrl).toBe('https://i1.hdslb.com/bfs/pic.jpg')
  })

  it('parses GitHub repo API, falls back on 403 rate limit, and lazily fetches README', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url === 'https://api.github.com/repos/QFlareBot/QFlareBot') {
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('Bearer tok_123')
        return Response.json({
          full_name: 'QFlareBot/QFlareBot',
          description: 'Cloudflare Workers QQ Bot Framework',
          html_url: 'https://github.com/QFlareBot/QFlareBot',
          stargazers_count: 1520,
          forks_count: 120,
          open_issues_count: 8,
          language: 'TypeScript',
          license: { spdx_id: 'MIT' },
          topics: ['cloudflare-workers', 'qqbot'],
          default_branch: 'main',
          pushed_at: '2026-12-01T10:00:00Z',
          owner: { login: 'QFlareBot' },
        })
      }
      if (url === 'https://raw.githubusercontent.com/QFlareBot/QFlareBot/main/README.md') {
        return new Response('# QFlareBot\nServerless QQ Bot on Cloudflare Workers.', { status: 200 })
      }
      return new Response('err', { status: 403 })
    })

    const cfg = { ...DEFAULT_CONFIG, github_token: 'tok_123' }
    const target = extractTargets('https://github.com/QFlareBot/QFlareBot', cfg)[0]!
    const res = await parseTarget(target, { config: cfg, fetchImpl: mockFetch })
    expect(res.data.title).toBe('QFlareBot/QFlareBot')
    expect(res.data.metrics).toContainEqual({ label: 'Star', value: '1.5k' })
    expect(res.data.coverUrl).toBe('https://opengraph.githubassets.com/1/QFlareBot/QFlareBot')
    // 卡片阶段不主动拉 README
    expect(mockFetch).toHaveBeenCalledTimes(1)

    const readme = await fetchGithubReadme('QFlareBot', 'QFlareBot', 'main', { config: cfg, fetchImpl: mockFetch })
    expect(readme).toContain('Serverless QQ Bot')

    // 403 限流降级 HTML OG
    const rateLimitedFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('api.github.com')) return new Response('rate limit', { status: 403 })
      return new Response(
        '<html><head><meta property="og:title" content="GitHub - foo/bar: Cool lib"><meta property="og:description" content="Fallback desc"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      )
    })
    const fbTarget = extractTargets('https://github.com/foo/bar', DEFAULT_CONFIG)[0]!
    const fb = await parseTarget(fbTarget, { config: DEFAULT_CONFIG, fetchImpl: rateLimitedFetch })
    expect(fb.data.degraded).toBe(true)
    expect(fb.data.title).toBe('foo/bar: Cool lib')
  })

  it('parses arXiv Atom XML feed', async () => {
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <title>Attention Is All
      You Need</title>
    <summary>The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.</summary>
    <published>2017-06-12T17:57:34Z</published>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <author><name>Niki Parmar</name></author>
    <author><name>Jakob Uszkoreit</name></author>
    <author><name>Llion Jones</name></author>
    <arxiv:comment>15 pages, 5 figures, NeurIPS 2017</arxiv:comment>
    <arxiv:primary_category term="cs.CL"/>
  </entry>
</feed>`
    const mockFetch = vi.fn<typeof fetch>(async () => new Response(atomXml, { status: 200 }))
    const target = extractTargets('arXiv:1706.03762', DEFAULT_CONFIG)[0]!
    const res = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(res.data.title).toBe('Attention Is All You Need')
    expect(res.data.author).toBe('Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit et al. (5)')
    expect(res.data.category).toBe('15 pages, 5 figures, NeurIPS 2017')
    expect(res.data.metrics).toContainEqual({ label: '领域', value: 'cs.CL' })
    expect(res.data.abstract).toContain('dominant sequence transduction models')
  })

  it('parses Zhihu answer API and rejects login-wall fallback pages cleanly', async () => {
    const okFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        question: { title: '如何评价 Cloudflare Workers？' },
        author: { name: '边缘计算爱好者' },
        voteup_count: 15200,
        comment_count: 320,
        content: '<p>冷启动极快，<strong>全球边缘节点</strong>部署非常方便。</p>',
        thumbnail: 'https://picx.zhimg.com/v2-demo.jpg',
        created_time: 1700000000,
      }),
    )
    const target = extractTargets('https://www.zhihu.com/question/100/answer/200', DEFAULT_CONFIG)[0]!
    const res = await parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: okFetch })
    expect(res.data.title).toBe('如何评价 Cloudflare Workers？')
    expect(res.data.metrics).toContainEqual({ label: '赞同', value: '1.5万' })
    expect(res.data.abstract).toContain('全球边缘节点')
    expect(res.data.coverNeedsProxy).toBe(true)

    const blockedFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('/api/')) return new Response('forbidden', { status: 403 })
      return new Response('<html><head><title>安全验证 - 知乎</title></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    })
    await expect(parseTarget(target, { config: DEFAULT_CONFIG, fetchImpl: blockedFetch })).rejects.toThrow(ParseError)
  })
})
