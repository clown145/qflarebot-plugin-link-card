import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from './config.js'
import {
  extractTargets,
  fetchGithubReadme,
  fetchHuggingFaceReadme,
  getProxyImageHostSuffixes,
  ParseError,
  parseTarget,
  URL_TRIGGER_REGEX_PATTERN,
} from './parsers/index.js'

const urlTriggerRe = new RegExp(URL_TRIGGER_REGEX_PATTERN, 'i')

describe('extractTargets & trigger regex for 8 platforms', () => {
  it('matches all 8 supported platforms and ignores generic web URLs', () => {
    expect(urlTriggerRe.test('项目 https://github.com/QFlareBot/QFlareBot')).toBe(true)
    expect(urlTriggerRe.test('论文 https://arxiv.org/abs/2501.12948')).toBe(true)
    expect(urlTriggerRe.test('裸论文号 arXiv:2501.12948v2')).toBe(true)
    expect(urlTriggerRe.test('旧论文号 arXiv:hep-th/9901001')).toBe(true)
    expect(urlTriggerRe.test('推文 https://x.com/jack/status/20')).toBe(true)
    expect(urlTriggerRe.test('镜像推文 https://fxtwitter.com/jack/status/20')).toBe(true)
    expect(urlTriggerRe.test('油管 https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true)
    expect(urlTriggerRe.test('油管短链 https://youtu.be/dQw4w9WgXcQ')).toBe(true)
    expect(urlTriggerRe.test('模型 https://huggingface.co/Qwen/Qwen2.5-7B-Instruct')).toBe(true)
    expect(urlTriggerRe.test('数据集 https://huggingface.co/datasets/openai/gsm8k')).toBe(true)
    expect(urlTriggerRe.test('HN https://news.ycombinator.com/item?id=8863')).toBe(true)
    expect(urlTriggerRe.test('维基 https://zh.wikipedia.org/wiki/Transformer')).toBe(true)
    expect(urlTriggerRe.test('蓝天 https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l')).toBe(true)

    // 普通网页与非受支持站点不触发
    expect(urlTriggerRe.test('普通网页 https://example.com/blog/hello')).toBe(false)
    expect(urlTriggerRe.test('今天晚饭吃什么')).toBe(false)
    expect(extractTargets('普通网页 https://example.com/blog/hello', DEFAULT_CONFIG)).toEqual([])
  })

  it('extracts targets cleanly across Chinese punctuation, rejects GitHub dot-traversal, and preserves multi-segment tags', () => {
    const targets = extractTargets(
      '推荐（https://github.com/QFlareBot/QFlareBot.git），拦截 https://github.com/foo/..git 与 https://github.com/foo/bar/releases/tag/v1/%2e%2e/x 与 https://github.com/settings/profile，发布 https://github.com/QFlareBot/QFlareBot/releases/tag/@qqbot/sdk@0.9.1 和快看https://arxiv.org/pdf/2501.12948.pdf太强了。',
      { ...DEFAULT_CONFIG, max_links_per_message: 3 },
    )
    expect(targets).toHaveLength(3)
    expect(targets[0]).toMatchObject({ site: 'github', kind: 'repo', owner: 'QFlareBot', repo: 'QFlareBot' })
    expect(targets[1]).toMatchObject({ site: 'github', kind: 'release', tag: '@qqbot/sdk@0.9.1' })
    expect(targets[2]).toMatchObject({ site: 'arxiv', kind: 'paper', arxivId: '2501.12948' })
  })

  it('extracts all new international platform kinds and respects enabled_sites & parse_bare_arxiv', () => {
    const text = [
      'https://x.com/jack/status/20',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://huggingface.co/spaces/black-forest-labs/FLUX.1-schnell',
      'https://huggingface.co/papers/2501.12948',
      'https://news.ycombinator.com/item?id=8863',
      'https://en.m.wikipedia.org/wiki/Cloudflare',
      'https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l',
    ].join(' ')
    const targets = extractTargets(text, DEFAULT_CONFIG, { limit: 10 })
    expect(targets.map((t) => `${t.site}:${t.kind}`)).toEqual([
      'twitter:tweet',
      'youtube:short',
      'huggingface:space',
      'huggingface:paper',
      'hackernews:item',
      'wikipedia:article',
      'bluesky:post',
    ])

    expect(extractTargets('论文 arXiv:2501.12948', { ...DEFAULT_CONFIG, parse_bare_arxiv: false })).toEqual([])
    expect(extractTargets('https://github.com/a/b', { ...DEFAULT_CONFIG, enabled_sites: ['twitter'] })).toEqual([])
    expect(extractTargets('https://en.wikipedia.org/wiki/Special:Random', DEFAULT_CONFIG)).toEqual([])
    expect(
      extractTargets(
        '词条 https://zh.wikipedia.org/wiki/Transformer架构，以及 https://en.wikipedia.org/wiki/Transformer_(deep_learning_architecture)。',
        DEFAULT_CONFIG,
        { limit: 2 },
      ),
    ).toMatchObject([
      { site: 'wikipedia', lang: 'zh', title: 'Transformer架构' },
      { site: 'wikipedia', lang: 'en', title: 'Transformer_(deep_learning_architecture)' },
    ])
    expect(getProxyImageHostSuffixes()).toEqual(
      expect.arrayContaining(['.twimg.com', '.ytimg.com', '.wikimedia.org', '.bsky.app']),
    )
  })
})

describe('site parsers', () => {
  it('parses GitHub via direct SSR when token is unset, via API when token is set, and cleans README badges', async () => {
    const apiFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url === 'https://api.github.com/repos/oldorg/oldrepo') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok_123')
        return Response.json({
          full_name: 'neworg/newrepo',
          description: 'Renamed Cloudflare Workers Bot',
          html_url: 'https://github.com/neworg/newrepo',
          stargazers_count: 1520,
          forks_count: 120,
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
    const res = await parseTarget(target, { config: cfg, fetchImpl: apiFetch })
    expect(res.data.title).toBe('neworg/newrepo')
    expect(res.data.githubMeta).toMatchObject({ owner: 'neworg', repo: 'newrepo', defaultBranch: 'main' })

    const readme = await fetchGithubReadme('neworg', 'newrepo', 'main', { config: cfg, fetchImpl: apiFetch })
    expect(readme).toContain('Serverless QQ Bot')
    expect(readme).not.toContain('img.shields.io')
    expect(readme).not.toContain('<img')

    // 无 Token 直走网页 SSR，不调用 api.github.com，且空正文 PR 过滤默认仓库描述
    const directFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      expect(url).not.toContain('api.github.com')
      if (url === 'https://github.com/honojs/hono') {
        return new Response(
          `<html><head><meta property="og:title" content="GitHub - honojs/hono: Web framework"></head><body><script type="application/json">{"sidebarAboutData":{"description":"Web framework built on Web Standards","topics":[{"name":"cloudflare-workers"}],"stargazerCount":33515,"forksCount":1571,"stargazersPath":"/honojs/hono/stargazers","ownerLogin":"honojs","repoName":"hono","repo":{"isArchived":false,"license":{"spdxId":"MIT"}}},"defaultBranch":"main"}</script></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      return new Response(
        `<html><head><meta property="og:title" content="Create LICENSE by yusukebe · Pull Request #1 · honojs/hono"><meta name="description" content="Web framework. Contribute to honojs/hono development by creating an account on GitHub."></head><body><script type="application/json">{"state":"MERGED","createdAt":"2021-12-14T20:19:48Z"}</script></body></html>`,
        { status: 200, headers: { 'content-type': 'text/html' } },
      )
    })
    const honoRes = await parseTarget(extractTargets('https://github.com/honojs/hono', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: directFetch,
    })
    expect(honoRes.data.degraded).toBeUndefined()
    expect(honoRes.data.metrics).toEqual([
      { label: 'Star', value: '33.5k' },
      { label: 'Fork', value: '1.6k' },
      { label: '协议', value: 'MIT' },
    ])

    const prRes = await parseTarget(extractTargets('https://github.com/honojs/hono/pull/1', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: directFetch,
    })
    expect(prRes.data.title).toBe('Create LICENSE')
    expect(prRes.data.abstract).toBeUndefined()
  })

  it('parses arXiv Atom XML including >20 authors', async () => {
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
    const res = await parseTarget(extractTargets('arXiv:2606.12345', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(res.data.author).toBe('Author 1, Author 2, Author 3, Author 4 et al. (20+)')
    expect(res.data.metrics).toContainEqual({ label: '领域', value: 'cs.LG' })
  })

  it('parses X/Twitter tweets (with proxied media & quote) and YouTube oEmbed (with proxied cover)', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === 'https://api.fxtwitter.com/jack/status/20') {
        return Response.json({
          code: 200,
          tweet: {
            id: '20',
            text: 'just setting up my twttr',
            author: { name: 'jack', screen_name: 'jack' },
            likes: 325438,
            retweets: 126101,
            replies: 19257,
            views: 9800000,
            created_timestamp: 1142974214,
            media: { photos: [{ url: 'https://pbs.twimg.com/media/demo.jpg' }] },
            quote: { text: 'quoted context', author: { screen_name: 'ev' } },
          },
        })
      }
      if (url.startsWith('https://www.youtube.com/oembed?')) {
        return Response.json({
          title: 'Never Gonna Give You Up',
          author_name: 'Rick Astley',
          thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        })
      }
      return new Response('not found', { status: 404 })
    })

    const tw = await parseTarget(extractTargets('https://x.com/jack/status/20', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(tw.data.site).toBe('twitter')
    expect(tw.data.coverUrl).toBe('https://pbs.twimg.com/media/demo.jpg')
    expect(tw.data.coverNeedsProxy).toBe(true)
    expect(tw.data.summaryContext).toContain('quoted context')
    expect(tw.data.metrics).toContainEqual({ label: '点赞', value: '325.4k' })

    const yt = await parseTarget(extractTargets('https://youtu.be/dQw4w9WgXcQ', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(yt.data.site).toBe('youtube')
    expect(yt.data.title).toBe('Never Gonna Give You Up')
    expect(yt.data.author).toBe('Rick Astley')
    expect(yt.data.coverNeedsProxy).toBe(true)
  })

  it('parses Hugging Face models/papers (with YAML-stripped lazy README) and Hacker News threads', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === 'https://huggingface.co/api/models/Qwen/Qwen2.5-7B-Instruct') {
        return Response.json({
          id: 'Qwen/Qwen2.5-7B-Instruct',
          author: 'Qwen',
          pipeline_tag: 'text-generation',
          library_name: 'transformers',
          downloads: 5146226,
          likes: 1607,
          lastModified: '2025-01-12T02:10:10.000Z',
          tags: ['transformers', 'qwen2', 'license:apache-2.0', 'region:us', 'arxiv:2407.10671'],
        })
      }
      if (url === 'https://huggingface.co/Qwen/Qwen2.5-7B-Instruct/raw/main/README.md') {
        return new Response('---\nlicense: apache-2.0\n---\n# Qwen2.5\nStrong multilingual LLM.', { status: 200 })
      }
      if (url === 'https://hn.algolia.com/api/v1/items/8863') {
        return Response.json({
          id: 8863,
          title: 'My YC app: Dropbox',
          author: 'dhouston',
          points: 145,
          created_at: '2007-04-04T19:16:40.000Z',
          text: null,
          children: [
            { id: 8865, author: 'dhouston', text: '<p>Mac port is coming!</p>', children: [] },
          ],
        })
      }
      return new Response('not found', { status: 404 })
    })

    const hf = await parseTarget(
      extractTargets('https://huggingface.co/Qwen/Qwen2.5-7B-Instruct', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: mockFetch },
    )
    expect(hf.data.site).toBe('huggingface')
    expect(hf.data.hfMeta).toEqual({ kind: 'model', repoId: 'Qwen/Qwen2.5-7B-Instruct' })
    expect(hf.data.metrics).toContainEqual({ label: '协议', value: 'apache-2.0' })
    expect(hf.data.category).not.toContain('region:us')

    const hfReadme = await fetchHuggingFaceReadme('model', 'Qwen/Qwen2.5-7B-Instruct', {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(hfReadme).toContain('Strong multilingual LLM')
    expect(hfReadme).not.toContain('license: apache-2.0')

    const hn = await parseTarget(extractTargets('https://news.ycombinator.com/item?id=8863', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(hn.data.site).toBe('hackernews')
    expect(hn.data.abstract).toBeUndefined()
    expect(hn.data.summaryContext).toContain('Mac port is coming!')
    expect(hn.data.metrics).toEqual([
      { label: '热度', value: '145' },
      { label: '评论', value: '1' },
    ])
  })

  it('parses Wikipedia REST summary and Bluesky public AppView posts with proxied covers', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === 'https://en.wikipedia.org/api/rest_v1/page/summary/Cloudflare') {
        return Response.json({
          title: 'Cloudflare',
          description: 'American technology company',
          extract: 'Cloudflare provides CDN and edge compute services.',
          thumbnail: { source: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/cf.jpg' },
          content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Cloudflare' } },
        })
      }
      if (url.startsWith('https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?')) {
        return Response.json({
          thread: {
            post: {
              author: { handle: 'bsky.app', displayName: 'Bluesky' },
              record: { text: 'Hello open social network!', createdAt: '2024-10-17T07:06:51.491Z' },
              likeCount: 63882,
              repostCount: 9586,
              replyCount: 8793,
              embed: { images: [{ thumb: 'https://cdn.bsky.app/img/feed_thumbnail/plain/did/abc@jpeg' }] },
            },
          },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const wiki = await parseTarget(extractTargets('https://en.wikipedia.org/wiki/Cloudflare', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(wiki.data.site).toBe('wikipedia')
    expect(wiki.data.coverNeedsProxy).toBe(true)
    expect(wiki.data.category).toBe('American technology company')

    const bsky = await parseTarget(
      extractTargets('https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: mockFetch },
    )
    expect(bsky.data.site).toBe('bluesky')
    expect(bsky.data.coverNeedsProxy).toBe(true)
    expect(bsky.data.metrics).toContainEqual({ label: '点赞', value: '63.9k' })

    // 404 映射为 ParseError('not_found')
    await expect(
      parseTarget(extractTargets('https://en.wikipedia.org/wiki/Missing_Entry_XYZ', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(ParseError)
  })
})
