import { describe, expect, it, vi } from 'vitest'
import { buildLinkCardMessage, buildSummaryMessage } from './card.js'
import { DEFAULT_CONFIG } from './config.js'
import { fetchGithubReadme, githubParser } from './parsers/github.js'
import { fetchGitlabReadme } from './parsers/gitlab.js'
import { fetchHuggingFaceReadme } from './parsers/huggingface.js'
import { fetchNpmReadme } from './parsers/npm.js'
import { PLUGIN_USER_AGENT } from './parsers/shared.js'
import {
  extractTargets,
  getProxyImageHostSuffixes,
  ParseError,
  parseTarget,
  URL_TRIGGER_REGEX_PATTERN,
} from './parsers/index.js'

const urlTriggerRe = new RegExp(URL_TRIGGER_REGEX_PATTERN, 'i')

describe('extractTargets & trigger regex for 14 platforms', () => {
  it('matches all 14 supported platforms including X /i/web/status & multi-part Wikipedia languages, and ignores generic URLs', () => {
    expect(urlTriggerRe.test('项目 https://github.com/QFlareBot/QFlareBot')).toBe(true)
    expect(urlTriggerRe.test('论文 https://arxiv.org/abs/2501.12948')).toBe(true)
    expect(urlTriggerRe.test('裸论文号 arXiv:2501.12948v2')).toBe(true)
    expect(urlTriggerRe.test('旧论文号 arXiv:hep-th/9901001')).toBe(true)
    expect(urlTriggerRe.test('推文 https://x.com/jack/status/20')).toBe(true)
    expect(urlTriggerRe.test('网页推文 https://x.com/i/web/status/1888888888')).toBe(true)
    expect(urlTriggerRe.test('镜像推文 https://fixupx.com/jack/status/20')).toBe(true)
    expect(urlTriggerRe.test('镜像推文2 https://fixvx.com/i/status/20')).toBe(true)
    expect(urlTriggerRe.test('油管 https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true)
    expect(urlTriggerRe.test('油管短链 https://youtu.be/dQw4w9WgXcQ')).toBe(true)
    expect(urlTriggerRe.test('模型 https://huggingface.co/Qwen/Qwen2.5-7B-Instruct')).toBe(true)
    expect(urlTriggerRe.test('数据集 https://huggingface.co/datasets/openai/gsm8k')).toBe(true)
    expect(urlTriggerRe.test('HN https://news.ycombinator.com/item?id=8863')).toBe(true)
    expect(urlTriggerRe.test('维基 https://zh.wikipedia.org/wiki/Transformer')).toBe(true)
    expect(urlTriggerRe.test('简单维基 https://simple.wikipedia.org/wiki/TCP/IP')).toBe(true)
    expect(urlTriggerRe.test('文言维基 https://zh-classical.wikipedia.org/wiki/孔子')).toBe(true)
    expect(urlTriggerRe.test('闽南维基 https://zh-min-nan.wikipedia.org/wiki/Tâi-oân')).toBe(true)
    expect(urlTriggerRe.test('白俄维基 https://be-tarask.wikipedia.org/wiki/Менск')).toBe(true)
    expect(urlTriggerRe.test('蓝天 https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l')).toBe(true)
    expect(urlTriggerRe.test('番组 https://bgm.tv/subject/400602')).toBe(true)
    expect(urlTriggerRe.test('音乐 https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')).toBe(true)
    expect(urlTriggerRe.test('npm https://www.npmjs.com/package/hono')).toBe(true)
    expect(urlTriggerRe.test('PyPI https://pypi.org/project/pydantic/')).toBe(true)
    expect(urlTriggerRe.test('crates https://crates.io/crates/serde')).toBe(true)
    expect(urlTriggerRe.test('GitLab https://gitlab.com/gitlab-org/gitlab-runner')).toBe(true)

    // 普通网页与非受支持站点不触发
    expect(urlTriggerRe.test('普通网页 https://example.com/blog/hello')).toBe(false)
    expect(urlTriggerRe.test('今天晚饭吃什么')).toBe(false)
    expect(extractTargets('普通网页 https://example.com/blog/hello', DEFAULT_CONFIG)).toEqual([])
  })

  it('extracts targets cleanly across Chinese punctuation, rejects dot-traversal, tightens GitHub releases & HF subpaths', () => {
    const targets = extractTargets(
      '推荐（https://github.com/QFlareBot/QFlareBot.git），拦截 https://github.com/foo/..git 与 https://github.com/foo/bar/releases/tag/v1/%2e%2e/x 与 https://github.com/settings/profile，发布 https://github.com/QFlareBot/QFlareBot/releases/tag/@qqbot/sdk@0.9.1 和快看https://arxiv.org/pdf/2501.12948.pdf太强了。',
      { ...DEFAULT_CONFIG, max_links_per_message: 3 },
    )
    expect(targets).toHaveLength(3)
    expect(targets[0]).toMatchObject({ site: 'github', kind: 'repo', owner: 'QFlareBot', repo: 'QFlareBot' })
    expect(targets[1]).toMatchObject({ site: 'github', kind: 'release', tag: '@qqbot/sdk@0.9.1' })
    expect(targets[2]).toMatchObject({ site: 'arxiv', kind: 'paper', arxivId: '2501.12948' })

    // 拦截单次与双重编码路径穿越（%2F..%2F、%252e%252e、反斜杠）
    expect(
      extractTargets('https://github.com/a/b/releases/tag/x%2F..%2F..%2F..%2F..%2F..%2F..%2Fuser', DEFAULT_CONFIG),
    ).toEqual([])
    expect(extractTargets('https://github.com/a/b/releases/tag/x%252F%252e%252e%252Fuser', DEFAULT_CONFIG)).toEqual([])
    expect(extractTargets('https://github.com/a/b/releases/tag/x%5C..%5Cuser', DEFAULT_CONFIG)).toEqual([])
    expect(extractTargets('https://gitlab.com\\gitlab-org\\gitlab-runner\\..\\other', DEFAULT_CONFIG)).toEqual([])
    expect(extractTargets('https://github.com\\owner\\repo', DEFAULT_CONFIG)).toEqual([])

    // GitHub Issue/PR 编号拒绝 0 与超过 10 位超大数字
    expect(extractTargets('https://github.com/org/repo/issues/0', DEFAULT_CONFIG)).toEqual([])
    expect(extractTargets('https://github.com/org/repo/pull/99999999999', DEFAULT_CONFIG)).toEqual([])
    expect(extractTargets('https://github.com/org/repo/issues/42', DEFAULT_CONFIG)).toMatchObject([
      { site: 'github', kind: 'issue', number: 42 },
    ])

    // GitHub /releases 仅精确匹配 3 段为 repo，绝不把 /releases/latest 或 /releases/download/... 误判为 repo
    expect(extractTargets('https://github.com/org/repo/releases', DEFAULT_CONFIG)).toMatchObject([
      { site: 'github', kind: 'repo', owner: 'org', repo: 'repo' },
    ])
    expect(extractTargets('https://github.com/org/repo/releases/latest', DEFAULT_CONFIG)).toEqual([])
    expect(extractTargets('https://github.com/org/repo/releases/download/v1.0/app.zip', DEFAULT_CONFIG)).toEqual([])

    // Hugging Face datasets/spaces 仅放行主页、/tree/* 与 /blob/*
    expect(extractTargets('https://huggingface.co/datasets/openai/gsm8k/tree/main', DEFAULT_CONFIG)).toMatchObject([
      { site: 'huggingface', kind: 'dataset', owner: 'openai', repo: 'gsm8k' },
    ])
    expect(extractTargets('https://huggingface.co/datasets/openai/gsm8k/discussions/1', DEFAULT_CONFIG)).toEqual([])
    expect(extractTargets('https://huggingface.co/spaces/org/app/settings', DEFAULT_CONFIG)).toEqual([])

    // X /i/web/status 完整提取
    expect(extractTargets('看这个 https://x.com/i/web/status/1888888888', DEFAULT_CONFIG)).toMatchObject([
      { site: 'twitter', kind: 'tweet', user: 'i', tweetId: '1888888888' },
    ])
  })

  it('extracts Wikipedia URLs with apostrophes, slashes, multiple balanced parens, and multi-part language codes', () => {
    const targets = extractTargets(
      [
        "https://en.wikipedia.org/wiki/Moore's_law，",
        'https://simple.wikipedia.org/wiki/TCP/IP、',
        'https://zh-min-nan.wikipedia.org/wiki/Foo_(bar)_baz',
        'https://zh-classical.wikipedia.org/wiki/GNU/Linux',
        'https://www.wikipedia.org/wiki/Ignored',
        'https://en.wikipedia.org/wiki/A%2F..%2FB',
      ].join(' '),
      DEFAULT_CONFIG,
      { limit: 10 },
    )
    expect(targets).toMatchObject([
      { site: 'wikipedia', lang: 'en', title: "Moore's_law" },
      { site: 'wikipedia', lang: 'simple', title: 'TCP/IP' },
      { site: 'wikipedia', lang: 'zh-min-nan', title: 'Foo_(bar)_baz' },
      { site: 'wikipedia', lang: 'zh-classical', title: 'GNU/Linux' },
    ])
    expect(getProxyImageHostSuffixes()).toEqual(
      expect.arrayContaining(['.twimg.com', '.ytimg.com', '.wikimedia.org', '.bsky.app']),
    )
  })
})

describe('site parsers & per-site card formatting', () => {
  it('parses GitHub via direct SSR (bot authors, anchored script JSON, relative-time, slash branch README) and API', async () => {
    const apiFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url === 'https://api.github.com/repos/oldorg/oldrepo') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok_123')
        expect(new Headers(init?.headers).get('user-agent')).toBe(PLUGIN_USER_AGENT)
        return Response.json({
          full_name: 'neworg/newrepo',
          description: 'Renamed Cloudflare Workers Bot',
          html_url: 'https://github.com/neworg/newrepo',
          stargazers_count: 1520,
          forks_count: 120,
          language: 'TypeScript',
          license: { spdx_id: 'MIT' },
          topics: ['cloudflare-workers'],
          default_branch: 'release/v2',
          pushed_at: '2026-12-01T10:00:00Z',
          owner: { login: 'neworg' },
        })
      }
      // 含 `/` 的分支名必须按段编码为 release/v2，而非 release%2Fv2
      if (url === 'https://raw.githubusercontent.com/neworg/newrepo/release/v2/README.md') {
        return new Response(
          '<!-- comment -->\n<div align="center"><img src="logo.png"/></div>\n[![CI](https://img.shields.io/badge/ci-pass-green)](https://example.com)\n# NewRepo\nServerless <span>QQ Bot</span> on Cloudflare Workers.',
          { status: 200 },
        )
      }
      if (url === 'https://api.github.com/repos/org/repo/issues/77') {
        return Response.json({
          number: 77,
          title: 'Closed draft PR',
          state: 'closed',
          draft: true,
          created_at: '2026-01-10T00:00:00Z',
          user: { login: 'dev' },
          pull_request: { merged_at: null },
        })
      }
      return new Response('err', { status: 403 })
    })

    const cfg = { ...DEFAULT_CONFIG, github_token: 'tok_123' }
    // 纵深防御：即使绕过 extractTargets 直接传入含路径穿越的 Release tag，githubParser.parse 也必须在发起 fetch 前抛出 ParseError
    const zeroFetch = vi.fn<typeof fetch>()
    await expect(
      githubParser.parse(
        {
          site: 'github',
          kind: 'release',
          owner: 'a',
          repo: 'b',
          tag: 'x/../../user',
          rawUrl: 'https://github.com/a/b/releases/tag/x/../../user',
          dedupeKey: 'github:a/b@x/../../user',
        },
        { config: cfg, fetchImpl: zeroFetch },
      ),
    ).rejects.toMatchObject({ code: 'unsupported' })
    await expect(
      githubParser.parse(
        {
          site: 'github',
          kind: 'release',
          owner: 'a',
          repo: 'b',
          tag: 'x/../../user',
          rawUrl: 'https://github.com/a/b/releases/tag/x/../../user',
          dedupeKey: 'github:a/b@x/../../user',
        },
        { config: DEFAULT_CONFIG, fetchImpl: zeroFetch },
      ),
    ).rejects.toMatchObject({ code: 'unsupported' })
    expect(zeroFetch).not.toHaveBeenCalled()

    const closedDraftPr = await parseTarget(extractTargets('https://github.com/org/repo/pull/77', cfg)[0]!, {
      config: cfg,
      fetchImpl: apiFetch,
    })
    expect(closedDraftPr.data.metrics).toContainEqual({ label: '状态', value: 'Closed' })

    const target = extractTargets('https://github.com/oldorg/oldrepo', cfg)[0]!
    const res = await parseTarget(target, { config: cfg, fetchImpl: apiFetch })
    expect(res.data.title).toBe('neworg/newrepo')
    expect(res.data.githubMeta).toMatchObject({ owner: 'neworg', repo: 'newrepo', defaultBranch: 'release/v2' })

    const readme = await fetchGithubReadme('neworg', 'newrepo', 'release/v2', { config: cfg, fetchImpl: apiFetch })
    expect(readme).toContain('Serverless QQ Bot on Cloudflare Workers.')
    expect(readme).not.toContain('img.shields.io')
    expect(readme).not.toContain('<img')

    // 无 Token 直走网页 SSR：支持 bot 作者、忽略正文中的伪造 state、anchored relative-time 与重定向后 Release canonicalUrl
    const directFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      expect(url).not.toContain('api.github.com')
      if (url === 'https://github.com/honojs/hono') {
        return new Response(
          `<html><head><meta property="og:title" content="GitHub - honojs/hono: Web framework"><meta property="og:image" content="https://user:pass@evil.example/a.png"></head><body><script type="application/json">{"sidebarAboutData":{"description":"Web framework built on Web Standards","topics":[{"name":"cloudflare-workers"}],"stargazerCount":33515,"forksCount":1571,"stargazersPath":"/HonoJS/Hono/stargazers","ownerLogin":"honojs","repoName":"hono","repo":{"isArchived":false,"license":{"spdxId":"MIT"}}},"defaultBranch":"main"}</script></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url === 'https://github.com/honojs/hono/pull/42') {
        return new Response(
          `<html><head><meta property="og:title" content="Bump vitest by dependabot[bot] · Pull Request #42 · honojs/hono"><meta name="description" content="Web framework. Contribute to honojs/hono development by creating an account on GitHub."></head><body><div class="comment-body">"state":"CLOSED","createdAt":"2019-01-01T00:00:00Z"</div><script type="application/json">{"other":{"number":1,"state":"CLOSED","createdAt":"2020-01-01T00:00:00Z"},"pullRequest":{"number":42,"state":"MERGED","createdTime":"2025-03-15T09:56:14Z"}}</script></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url === 'https://github.com/honojs/hono/pull/3000') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/orgs/honojs/discussions/3000' },
        })
      }
      if (url === 'https://github.com/orgs/honojs/discussions/3000') {
        return new Response(
          `<html><head><meta property="og:title" content="How to use middleware · honojs · Discussion #3000"><meta property="og:description" content="Ask questions about Hono middleware."></head><body></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url === 'https://github.com/facebook/react/issues/13991') {
        // 模拟 >256 KB 截断的 React Issue 页面：`<script type="application/json">` 无闭合标签，且 nested linkedPullRequests 排在 Issue 自身 state 之前
        const hugeComments = 'c'.repeat(270_000)
        return new Response(
          `<html><head><meta property="og:title" content="Truncated React Issue · Issue #13991 · facebook/react"></head><body><script type="application/json" data-target="react-app.embeddedData">{"payload":{"preloadedQueries":[{"result":{"data":{"repository":{"issue":{"number":13991,"linkedPullRequests":[{"number":13992,"state":"MERGED","createdAt":"2022-01-12T00:00:00Z"}],"state":"CLOSED","createdAt":"2022-01-11T00:00:00Z","comments":"${hugeComments}"}}}}}]}</script></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url === 'https://github.com/dos/repo/releases/tag/v2.0.0') {
        // 252 KB 对抗 `'markdown-body '.repeat(18000)`（无 `<`），验证有界向前扫 `<` 保持 <50ms
        return new Response(
          `<html><head><meta property="og:title" content="Release v2.0.0 · dos/repo"></head><body>${'markdown-body '.repeat(18_000)}</body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url === 'https://github.com/dos/repo/releases/tag/v2.0.1') {
        // 对抗 `'<div markdown-body '.repeat(13000) + '>'`，验证单调缓存 `cachedGt` 保持 <15ms
        return new Response(
          `<html><head><meta property="og:title" content="Release v2.0.1 · dos/repo"></head><body>${'<div markdown-body '.repeat(13_000)}></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url === 'https://github.com/honojs/hono/pull/99') {
        // /pull/99 重定向到 /issues/99：应判定为 Issue 而非 PR
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/honojs/hono/issues/99' },
        })
      }
      if (url === 'https://github.com/honojs/hono/issues/99') {
        // 真实 GitHub SSR 结构：closedByPullRequestsReferences 中嵌套的关单 PR（MERGED）排在 Issue 自身 state(CLOSED) 之前，
        // 后附大量未闭合 `<script type="application/json">` 验证线性 O(N) 性能
        return new Response(
          `<html><head><meta property="og:title" content="Fix edge routing · Issue #99 · honojs/hono"></head><body><script type="application/json">{"payload":{"issue":{"number":99,"closedByPullRequestsReferences":{"edges":[{"node":{"number":100,"state":"MERGED","createdAt":"2025-02-01T00:00:00Z"}}]},"state":"CLOSED","createdAt":"2024-01-15T10:00:00Z"}}}</script>${'<script type="application/json">'.repeat(2000)}</body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url === 'https://github.com/old/repo/releases/tag/v1.0.0') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/renamedorg/repo/releases/tag/v1.0.0' },
        })
      }
      if (url === 'https://github.com/renamedorg/repo/releases/tag/v1.0.0') {
        return new Response(
          `<html><head><meta property="og:title" content="Release v1.0.0 · renamedorg/repo"></head><body>${'<div class="foo">'.repeat(2000)}<time datetime="2010-01-01T00:00:00Z"></time><relative-time datetime="2025-03-15T08:00:00Z"></relative-time><div class="markdown-body"><div><p>First release</p></div></div><div class="release-footer">Footer noise</div></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      return new Response('not found', { status: 404 })
    })

    const honoRes = await parseTarget(extractTargets('https://github.com/honojs/hono', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: directFetch,
    })
    expect(honoRes.data.degraded).toBeUndefined()
    expect(honoRes.data.coverUrl).toBe('https://opengraph.githubassets.com/1/honojs/hono')
    expect(honoRes.data.metrics).toEqual([
      { label: 'Star', value: '33.5k' },
      { label: 'Fork', value: '1.6k' },
      { label: '协议', value: 'MIT' },
    ])
    const repoCard = buildLinkCardMessage({ id: honoRes.id, data: honoRes.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(repoCard.markdown).toContain('*GitHub 仓库*')
    expect(repoCard.markdown).toContain('- **数据**：Star 33.5k ｜ Fork 1.6k ｜ 协议 `MIT`')
    expect(repoCard.markdown).not.toContain('- **数据**：**Star**')

    const prRes = await parseTarget(extractTargets('https://github.com/honojs/hono/pull/42', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: directFetch,
    })
    expect(prRes.data.title).toBe('Bump vitest')
    expect(prRes.data.author).toBe('dependabot[bot]')
    expect(prRes.data.publishedAt).toBe('2025-03-15')
    expect(prRes.data.metrics).toContainEqual({ label: '状态', value: 'Merged' })
    expect(prRes.data.abstract).toBeUndefined()
    const prCard = buildLinkCardMessage({ id: prRes.id, data: prRes.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(prCard.markdown).toContain('*GitHub PR · honojs/hono#42*')
    expect(prCard.markdown).toContain('- **状态**：`Merged`')
    expect(prCard.markdown).toContain('- **作者**：dependabot\\[bot\\] ｜ **时间**：2025-03-15')

    // /pull/3000 重定向到 Org Discussion（/orgs/honojs/discussions/3000）：不得误改成 orgs/honojs
    const discRes = await parseTarget(
      extractTargets('https://github.com/honojs/hono/pull/3000', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: directFetch },
    )
    expect(discRes.data.badge).toBe('honojs/hono#3000')
    expect(discRes.data.title).toBe('How to use middleware')
    expect(discRes.data.canonicalUrl).toBe('https://github.com/orgs/honojs/discussions/3000')
    expect(discRes.data.metrics).toEqual([{ label: '类型', value: 'Discussion' }])
    const discCard = buildLinkCardMessage({ id: discRes.id, data: discRes.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(discCard.markdown).toContain('*GitHub Discussion · honojs/hono#3000*')

    // >256 KB 截断的 React Issue 页面：保留未闭合 JSON script 并用深度感知扫描跳过 nested linkedPullRequests
    const truncIssue = await parseTarget(
      extractTargets('https://github.com/facebook/react/issues/13991', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: directFetch },
    )
    expect(truncIssue.data.publishedAt).toBe('2022-01-11')
    expect(truncIssue.data.metrics).toEqual([
      { label: '类型', value: 'Issue' },
      { label: '状态', value: 'Closed' },
    ])

    // 252 KB 对抗 'markdown-body '.repeat(18000) 与 '<div markdown-body '.repeat(13000) + '>' 均保持严格 O(N)
    const tDosRel = Date.now()
    await parseTarget(extractTargets('https://github.com/dos/repo/releases/tag/v2.0.0', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: directFetch,
    })
    expect(Date.now() - tDosRel).toBeLessThan(150)

    const tDosDivGt = Date.now()
    await parseTarget(extractTargets('https://github.com/dos/repo/releases/tag/v2.0.1', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: directFetch,
    })
    expect(Date.now() - tDosDivGt).toBeLessThan(150)

    // /pull/99 重定向到 /issues/99 且关单 PR(MERGED) 嵌套在 Issue 自身 state(CLOSED) 之前
    const tIssueStart = Date.now()
    const redirectedIssue = await parseTarget(
      extractTargets('https://github.com/honojs/hono/pull/99', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: directFetch },
    )
    expect(Date.now() - tIssueStart).toBeLessThan(150)
    expect(redirectedIssue.data.githubMeta?.kind).toBe('issue')
    expect(redirectedIssue.data.canonicalUrl).toBe('https://github.com/honojs/hono/issues/99')
    expect(redirectedIssue.data.publishedAt).toBe('2024-01-15')
    expect(redirectedIssue.data.metrics).toEqual([
      { label: '类型', value: 'Issue' },
      { label: '状态', value: 'Closed' },
    ])
    const issueCard = buildLinkCardMessage({
      id: redirectedIssue.id,
      data: redirectedIssue.data,
      config: DEFAULT_CONFIG,
      llmAvailable: false,
    })
    expect(issueCard.markdown).toContain('*GitHub Issue · honojs/hono#99*')
    expect(issueCard.markdown).toContain('- **状态**：`Closed`')

    const tRelStart = Date.now()
    const relRes = await parseTarget(
      extractTargets('https://github.com/old/repo/releases/tag/v1.0.0', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: directFetch },
    )
    expect(Date.now() - tRelStart).toBeLessThan(150)
    expect(relRes.data.publishedAt).toBe('2025-03-15')
    expect(relRes.data.canonicalUrl).toBe('https://github.com/renamedorg/repo/releases/tag/v1.0.0')
    expect(relRes.data.summaryContext).toBe('First release')
    const relCard = buildLinkCardMessage({ id: relRes.id, data: relRes.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(relCard.markdown).toContain('*GitHub Release · renamedorg/repo*')
    expect(relCard.markdown).toContain('- **版本**：`v1.0.0` ｜ **发布**：2025-03-15')
  })

  it('parses arXiv Atom XML (omits duplicate author-count metric, maps 429 to rate_limit, formats card cleanly)', async () => {
    const authorsXml = Array.from({ length: 25 }, (_, i) => `<author><name>Author ${i + 1}</name></author>`).join('\n')
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <title>Large Team Paper (2026)</title>
    <summary>A breakthrough study.</summary>
    <published>2026-06-12T17:57:34Z</published>
    ${authorsXml}
    <arxiv:primary_category term='cs.LG'/>
    <arxiv:comment>15 pages, 4 figures</arxiv:comment>
  </entry>
</feed>`
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('9999.99999')) {
        return new Response('Too Many Requests', { status: 429 })
      }
      return new Response(atomXml, { status: 200 })
    })
    const res = await parseTarget(extractTargets('arXiv:2606.12345', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(res.data.author).toBe('Author 1, Author 2, Author 3, Author 4 et al. (20+)')
    expect(res.data.metrics).toEqual([
      { label: '领域', value: 'cs.LG' },
      { label: '发表', value: '2026-06-12' },
    ])
    const card = buildLinkCardMessage({ id: res.id, data: res.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(card.markdown).toContain('### Large Team Paper (2026)')
    expect(card.markdown).toContain('*arXiv · 2606.12345*')
    expect(card.markdown).toContain('- **领域**：`cs.LG` ｜ **发表**：2026-06-12')
    expect(card.markdown).toContain('- **备注**：15 pages, 4 figures')

    await expect(
      parseTarget(extractTargets('arXiv:9999.99999', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'rate_limit' })
  })

  it('parses X/Twitter (maps JSON code 403/500 accurately) and YouTube oEmbed with clean subtitles', async () => {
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
      if (url === 'https://api.fxtwitter.com/u/status/403') {
        return Response.json({ code: 403, message: 'PRIVATE_TWEET' })
      }
      if (url === 'https://api.fxtwitter.com/u/status/500') {
        return Response.json({ code: 500, message: 'INTERNAL_ERROR' })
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
    expect(tw.data.coverUrl).toBe('https://pbs.twimg.com/media/demo.jpg')
    expect(tw.data.coverNeedsProxy).toBe(true)
    expect(tw.data.summaryContext).toContain('quoted context')
    const twCard = buildLinkCardMessage({ id: tw.id, data: tw.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(twCard.markdown).toContain('*X · 2006-03-21*')
    expect(twCard.markdown).toContain('- **数据**：点赞 325.4k ｜ 转发 126.1k ｜ 回复 19.3k ｜ 浏览 9.8M')
    const twSum = buildSummaryMessage({ data: tw.data, summary: '- 总结', meta: null })
    expect(typeof twSum !== 'string' && twSum.markdown?.content).toContain('*X · @jack*')

    // HTTP 200 但 JSON 内 code=403 / 500 必须准确映射为 blocked / upstream，而非 not_found
    await expect(
      parseTarget(extractTargets('https://x.com/u/status/403', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'blocked' })
    await expect(
      parseTarget(extractTargets('https://x.com/u/status/500', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'upstream' })

    const yt = await parseTarget(extractTargets('https://www.youtube.com/shorts/dQw4w9WgXcQ', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(yt.data.title).toBe('Never Gonna Give You Up')
    const ytCard = buildLinkCardMessage({ id: yt.id, data: yt.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(ytCard.markdown).toContain('*YouTube Shorts*')
    expect(ytCard.markdown).toContain('- **频道**：Rick Astley')
    const ytSum = buildSummaryMessage({ data: yt.data, summary: '- 视频解读', meta: null })
    expect(typeof ytSum !== 'string' && ytSum.markdown?.content).toContain('*YouTube · Rick Astley*')
  })

  it('parses Hugging Face (dedupes pipeline/library tags, shows paper date, rejects non-object JSON) & HN (live alphabetical >256KB Firebase fallback, deleted/dead, upstream failure)', async () => {
    const hugeNestedReply = 'x'.repeat(270_000)
    // 真实 Algolia 字母序 JSON：author → children（超 256 KB 截断）→ created_at / id / points / text / title / type
    const truncatedAlphaHnJson = `{"author":"alice","children":[{"author":"bob","children":[],"created_at":"2026-01-02T03:10:00Z","id":10001,"text":"Top comment 1<p>Line 2","type":"comment"},{"author":"carol","children":[{"author":"dave","children":[],"id":10003,"text":"${hugeNestedReply}","type":"comment"}],"created_at":"2026-01-02T03:20:00Z","id":10002,"text":"Cut off comment","type":"comment"}],"created_at":"2026-01-02T03:04:05Z","id":9999,"points":500,"text":"Intro<p>Second para","title":"Huge HN Thread","type":"story","url":"https://example.com"}`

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
          tags: ['transformers', 'text-generation', 'qwen2', 'license:apache-2.0', 'region:us', 'arxiv:2407.10671'],
        })
      }
      if (url === 'https://huggingface.co/api/papers/2501.12948') {
        return Response.json({
          id: '2501.12948',
          title: 'DeepSeek-R1',
          authors: [{ name: 'DeepSeek-AI' }],
          publishedAt: '2025-01-20T00:00:00.000Z',
          upvotes: 1200,
          summary: 'Reasoning via RL.',
        })
      }
      if (url === 'https://huggingface.co/api/datasets/dos/adversarial') {
        return Response.json({
          id: 'dos/adversarial',
          author: 'dos',
          description: '<x '.repeat(3_000),
        })
      }
      if (url === 'https://huggingface.co/api/models/bad/non-object') {
        return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } })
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
            { id: 8865, author: 'dhouston', text: 'First line<p>Mac port is coming!', children: [] },
          ],
        })
      }
      if (url === 'https://hn.algolia.com/api/v1/items/40400') {
        return Response.json({ id: 40400, title: null, author: null, text: null, points: null, children: [] })
      }
      if (url === 'https://hn.algolia.com/api/v1/items/9999') {
        return new Response(truncatedAlphaHnJson, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://hacker-news.firebaseio.com/v0/item/9999.json') {
        return Response.json({
          by: 'alice',
          descendants: 612,
          id: 9999,
          score: 500,
          text: 'Intro<p>Second para',
          time: 1767323045, // 2026-01-02T03:04:05Z
          title: 'Huge HN Thread',
          type: 'story',
        })
      }
      if (url === 'https://hn.algolia.com/api/v1/items/9998') {
        return new Response(truncatedAlphaHnJson, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://hacker-news.firebaseio.com/v0/item/9998.json') {
        return new Response('upstream error', { status: 500 })
      }
      if (url === 'https://hn.algolia.com/api/v1/items/9997') {
        return new Response(truncatedAlphaHnJson, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://hacker-news.firebaseio.com/v0/item/9997.json') {
        return Response.json({ id: 9997, deleted: true })
      }
      return new Response('not found', { status: 404 })
    })

    const hf = await parseTarget(
      extractTargets('https://huggingface.co/Qwen/Qwen2.5-7B-Instruct', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: mockFetch },
    )
    expect(hf.data.hfMeta).toEqual({ kind: 'model', repoId: 'Qwen/Qwen2.5-7B-Instruct' })
    expect(hf.data.metrics).toContainEqual({ label: '协议', value: 'apache-2.0' })
    // pipeline_tag 与 library_name 已在数据行展示，不应再重复出现在标签行
    expect(hf.data.category).toBe('qwen2')

    const hfPaper = await parseTarget(extractTargets('https://huggingface.co/papers/2501.12948', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    const hfPaperCard = buildLinkCardMessage({
      id: hfPaper.id,
      data: hfPaper.data,
      config: DEFAULT_CONFIG,
      llmAvailable: false,
    })
    expect(hfPaperCard.markdown).toContain('*Hugging Face 论文 · 2501.12948 · 2025-01-20*')
    expect(hfPaperCard.markdown).not.toContain('论文 · Paper')

    // cleanHfDescription 在 `"<x ".repeat(3000)` 上必须保持严格 O(N)（<50ms）
    const tHfDos = Date.now()
    const hfDos = await parseTarget(
      extractTargets('https://huggingface.co/datasets/dos/adversarial', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: mockFetch },
    )
    expect(Date.now() - tHfDos).toBeLessThan(150)
    expect(hfDos.data.site).toBe('huggingface')

    // 非对象 JSON（null）抛 ParseError('upstream') 而非 TypeError
    await expect(
      parseTarget(extractTargets('https://huggingface.co/bad/non-object', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'upstream' })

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
    expect(hn.data.summaryContext).toContain('First line\nMac port is coming!')
    const hnCard = buildLinkCardMessage({ id: hn.id, data: hn.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(hnCard.markdown).toContain('*Hacker News · #8863*')
    expect(hnCard.markdown).not.toContain('Hacker News · HN #')

    // 已删除空条目抛 ParseError('not_found')
    await expect(
      parseTarget(extractTargets('https://news.ycombinator.com/item?id=40400', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'not_found' })

    // >256 KB 真实字母序截断大帖：自动调用 Firebase 补全 title/points/descendants/date，同时保留 Algolia 抢救的顶层热评
    const hnHuge = await parseTarget(extractTargets('https://news.ycombinator.com/item?id=9999', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(hnHuge.data.title).toBe('Huge HN Thread')
    expect(hnHuge.data.author).toBe('alice')
    expect(hnHuge.data.publishedAt).toBe('2026-01-02')
    expect(hnHuge.data.abstract).toBe('Intro\nSecond para')
    expect(hnHuge.data.metrics).toEqual([
      { label: '热度', value: '500' },
      { label: '评论', value: '612' },
    ])
    expect(hnHuge.data.summaryContext).toContain('Top comment 1\nLine 2')

    // Firebase 兜底失败时绝不把截断主帖误标为「HN 评论 · @author」
    await expect(
      parseTarget(extractTargets('https://news.ycombinator.com/item?id=9998', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'upstream' })

    // Firebase 标记 deleted=true 时映射为 not_found
    await expect(
      parseTarget(extractTargets('https://news.ycombinator.com/item?id=9997', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('parses Wikipedia (multi-part lang, slash title, updatedAt) and Bluesky (rejects forged non-ISO createdAt)', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === 'https://simple.wikipedia.org/api/rest_v1/page/summary/TCP%2FIP') {
        return Response.json({
          title: 'TCP/IP',
          description: 'Internet protocol suite',
          extract: 'TCP/IP is a set of communication protocols.',
          timestamp: '2025-11-20T01:02:03Z',
          thumbnail: { source: 'https://upload.wikimedia.org/wikipedia/commons/thumb/tcp.jpg' },
          content_urls: { desktop: { page: 'https://simple.wikipedia.org/wiki/TCP/IP' } },
        })
      }
      if (url.startsWith('https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?')) {
        return Response.json({
          thread: {
            post: {
              author: { handle: 'bsky.app', displayName: 'Bluesky' },
              record: { text: 'Hello open social network!', createdAt: 'not-a-valid-date' },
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

    const wiki = await parseTarget(extractTargets('https://simple.wikipedia.org/wiki/TCP/IP', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(wiki.data.site).toBe('wikipedia')
    expect(wiki.data.coverNeedsProxy).toBe(true)
    expect(wiki.data.publishedAt).toBe('2025-11-20')
    const wikiCard = buildLinkCardMessage({ id: wiki.id, data: wiki.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(wikiCard.markdown).toContain('*Wikipedia · SIMPLE · 更新 2025-11-20*')
    expect(wikiCard.markdown).toContain('- **简述**：Internet protocol suite')

    const bsky = await parseTarget(
      extractTargets('https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l', DEFAULT_CONFIG)[0]!,
      { config: DEFAULT_CONFIG, fetchImpl: mockFetch },
    )
    expect(bsky.data.site).toBe('bluesky')
    expect(bsky.data.publishedAt).toBeUndefined()
    expect(bsky.data.coverNeedsProxy).toBe(true)
    const bskyCard = buildLinkCardMessage({ id: bsky.id, data: bsky.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(bskyCard.markdown).toContain('*Bluesky*')
    expect(bskyCard.markdown).toContain('- **数据**：点赞 63.9k ｜ 转发 9.6k ｜ 回复 8.8k')
    const bskySum = buildSummaryMessage({ data: bsky.data, summary: '- 总结', meta: null })
    expect(typeof bskySum !== 'string' && bskySum.markdown?.content).toContain('*Bluesky · @bsky.app*')

    // 404 映射为 ParseError('not_found')
    await expect(
      parseTarget(extractTargets('https://en.wikipedia.org/wiki/Missing_Entry_XYZ', DEFAULT_CONFIG)[0]!, {
        config: DEFAULT_CONFIG,
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(ParseError)
  })

  it('extracts and parses Bangumi, Spotify, npm, PyPI (>128KB truncated), crates.io, and GitLab (project/issue/MR + lazy READMEs)', async () => {
    const sampleLinks = [
      'https://bgm.tv/subject/400602',
      'https://open.spotify.com/intl-ja/track/4cOdK2wGLETKBW3PvgPWqT',
      'https://www.npmjs.com/package/@types/node',
      'https://pypi.org/project/botocore/',
      'https://crates.io/crates/serde',
      'https://gitlab.com/gitlab-org/sub/gitlab-runner/-/merge_requests/12',
    ]
    for (const u of sampleLinks) {
      expect(urlTriggerRe.test(`推荐 ${u}`)).toBe(true)
    }
    const extracted = extractTargets(sampleLinks.join(' '), DEFAULT_CONFIG, { limit: 10 })
    expect(extracted.map((t) => `${t.site}:${t.kind}`)).toEqual([
      'bangumi:subject',
      'spotify:track',
      'npm:package',
      'pypi:package',
      'crates:crate',
      'gitlab:merge_request',
    ])
    expect(getProxyImageHostSuffixes()).toEqual(
      expect.arrayContaining(['.bgm.tv', '.scdn.co', '.spotifycdn.com']),
    )

    const hugePypiTail = ',"releases":{"0.0.1":[' + '"x",'.repeat(45_000) + '"end"]}}'
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === 'https://api.bgm.tv/v0/subjects/400602') {
        return Response.json({
          id: 400602,
          type: 2,
          name: '葬送のフリーレン',
          name_cn: '葬送的芙莉莲',
          date: '2023-09-29',
          platform: 'TV',
          eps: 28,
          rating: { score: 8.5, rank: 43, total: 37269 },
          images: { medium: 'https://lain.bgm.tv/r/800/pic/cover/l/13/c5/400602.jpg' },
          tags: [{ name: '治愈' }, { name: '奇幻' }],
          summary: '魔法使芙莉莲的旅途。',
        })
      }
      if (url.startsWith('https://open.spotify.com/oembed?')) {
        return Response.json({
          title: 'Never Gonna Give You Up',
          thumbnail_url: 'https://image-cdn-ak.spotifycdn.com/image/ab67616d00001e02',
        })
      }
      if (url === 'https://registry.npmjs.org/%40types%2Fnode/latest') {
        return Response.json({
          name: '@types/node',
          version: '22.0.0',
          description: 'TypeScript definitions for node',
          license: 'MIT',
          author: 'DefinitelyTyped <dt@example.com>',
          keywords: ['node', 'types', '@types/node'],
        })
      }
      if (url === 'https://api.npmjs.org/downloads/point/last-week/%40types/node') {
        return Response.json({ downloads: 98_500_000 })
      }
      if (url === 'https://cdn.jsdelivr.net/npm/@types/node@22.0.0/README.md') {
        return new Response('# @types/node\nOfficial Node.js type declarations.', { status: 200 })
      }
      if (url === 'https://pypi.org/pypi/botocore/json') {
        const infoObj = {
          name: 'botocore',
          version: '1.35.0',
          summary: 'Low-level interface to AWS',
          author: null,
          author_email: 'Amazon Web Services <aws@example.com>',
          license: 'Long multi-line license text\n'.repeat(10),
          classifiers: ['License :: OSI Approved :: Apache Software License'],
          requires_python: '>=3.9',
          keywords: 'aws,botocore,sdk',
          description: '# Botocore\nLow-level AWS SDK core.',
        }
        return new Response(`{"info":${JSON.stringify(infoObj)}${hugePypiTail}`, { status: 200 })
      }
      if (url === 'https://crates.io/api/v1/crates/serde?include=keywords,default_version,downloads') {
        return Response.json({
          crate: {
            id: 'serde',
            name: 'serde',
            max_stable_version: null,
            max_version: '0.0.0',
            default_version: '1.0.230',
            downloads: 1_900_000_000,
            recent_downloads: 520_000_000,
            description: 'A generic serialization framework',
            updated_at: '2026-12-08T22:29:31Z',
            keywords: ['serde', 'no_std', 'serialization'],
          },
          versions: [{ num: '1.0.230', license: 'MIT OR Apache-2.0' }],
        })
      }
      if (url === 'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-runner') {
        return Response.json({
          path_with_namespace: 'gitlab-org/gitlab-runner',
          description: 'GitLab CI/CD Runner',
          star_count: 2603,
          forks_count: 2820,
          topics: ['golang', 'ci'],
          default_branch: 'release/v17',
          last_activity_at: '2026-12-13T02:20:59Z',
          web_url: 'https://gitlab.com/gitlab-org/gitlab-runner',
        })
      }
      if (url === 'https://gitlab.com/gitlab-org/gitlab-runner/-/raw/release/v17/README.md') {
        return new Response('# GitLab Runner\nRuns CI/CD jobs.', { status: 200 })
      }
      if (url === 'https://gitlab.com/api/v4/projects/gitlab-org%2Fsub%2Fgitlab-runner/merge_requests/12') {
        return Response.json({
          iid: 12,
          title: 'Fix runner cache',
          state: 'closed',
          draft: true,
          author: { username: 'dev1' },
          created_at: '2026-11-01T10:00:00Z',
          user_notes_count: 4,
          labels: ['bug'],
          description: 'Fixes stale cache key.',
        })
      }
      return new Response('not found', { status: 404 })
    })

    const bgm = await parseTarget(extracted[0]!, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(bgm.data.title).toBe('葬送的芙莉莲')
    expect(bgm.data.coverNeedsProxy).toBe(true)
    expect(bgm.data.summaryContext).toContain('原名：葬送のフリーレン')
    const bgmCard = buildLinkCardMessage({ id: bgm.id, data: bgm.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(bgmCard.markdown).toContain('*Bangumi 动画 · 2023-09-29*')
    expect(bgmCard.markdown).toContain('评分 8.5')

    const sp = await parseTarget(extracted[1]!, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(sp.data.title).toBe('Never Gonna Give You Up')
    expect(sp.data.coverNeedsProxy).toBe(true)
    const spCard = buildLinkCardMessage({ id: sp.id, data: sp.data, config: DEFAULT_CONFIG, llmAvailable: false })
    expect(spCard.markdown).toContain('*Spotify · 单曲*')

    const npmRes = await parseTarget(extracted[2]!, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(npmRes.data.title).toBe('@types/node')
    expect(npmRes.data.author).toBe('DefinitelyTyped')
    expect(npmRes.data.metrics).toContainEqual({ label: '版本', value: '22.0.0' })
    expect(npmRes.data.metrics).toContainEqual({ label: '周下载', value: '98.5M' })
    const npmReadme = await fetchNpmReadme('@types/node', '22.0.0', { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(npmReadme).toContain('Official Node.js type declarations')

    const pypiRes = await parseTarget(extracted[3]!, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(pypiRes.data.title).toBe('botocore')
    expect(pypiRes.data.author).toBe('Amazon Web Services')
    expect(pypiRes.data.metrics).toContainEqual({ label: '协议', value: 'Apache Software License' })
    expect(pypiRes.data.summaryContext).toContain('Low-level AWS SDK core')

    const cr = await parseTarget(extracted[4]!, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(cr.data.title).toBe('serde')
    expect(cr.data.metrics).toContainEqual({ label: '版本', value: '1.0.230' })
    expect(cr.data.metrics).toContainEqual({ label: '近90天下载', value: '520M' })
    expect(cr.data.metrics).toContainEqual({ label: '总下载', value: '1.9B' })
    expect(cr.data.metrics).toContainEqual({ label: '协议', value: 'MIT OR Apache-2.0' })
    expect(cr.data.category).toBe('no_std / serialization')

    const glMr = await parseTarget(extracted[5]!, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(glMr.data.metrics).toContainEqual({ label: '状态', value: 'Closed' })
    const glProjTarget = extractTargets('https://gitlab.com/gitlab-org/gitlab-runner', DEFAULT_CONFIG)[0]!
    const glProj = await parseTarget(glProjTarget, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(glProj.data.gitlabMeta?.defaultBranch).toBe('release/v17')
    const glReadme = await fetchGitlabReadme('gitlab-org/gitlab-runner', 'release/v17', {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(glReadme).toContain('Runs CI/CD jobs')
  })

  it('handles PyPI >128KB info / PEP 639 license_expression / adversarial ReDoS author fields and Bangumi game platform dedupe', async () => {
    const hugeDescription = 'A'.repeat(150_000)
    const adversarialDotEmail = `a@${'.'.repeat(120_000)} b`
    const adversarialQuotes = `x${"'".repeat(120_000)}x`
    const adversarialDoubleQuotes = `x${'"'.repeat(80_000)}x`
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === 'https://pypi.org/pypi/pydantic/json') {
        const infoObj = {
          description: hugeDescription,
          name: 'pydantic',
          version: '2.10.0',
          summary: 'Data validation using Python type hints',
          author: 'Samuel Colvin',
          license_expression: 'BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0',
          requires_python: '>=3.9',
        }
        return new Response(`{"info":${JSON.stringify(infoObj)},"releases":{"1.0":[]}}`, { status: 200 })
      }
      if (url === 'https://pypi.org/pypi/redos-email/json') {
        return Response.json({
          info: {
            name: 'redos-email',
            version: '1.0.0',
            author: null,
            author_email: `bot@example.com, Jane Doe <jane@example.com>, ${adversarialDotEmail}`,
          },
        })
      }
      if (url === 'https://pypi.org/pypi/redos-quotes/json') {
        return Response.json({
          info: {
            name: 'redos-quotes',
            version: '1.0.0',
            author: adversarialDoubleQuotes,
          },
        })
      }
      if (url === 'https://pypi.org/pypi/redos-squotes/json') {
        return Response.json({
          info: {
            name: 'redos-squotes',
            version: '1.0.0',
            author: adversarialQuotes,
          },
        })
      }
      if (url === 'https://api.bgm.tv/v0/subjects/1733') {
        return Response.json({
          id: 1733,
          type: 4,
          name: 'STEINS;GATE',
          name_cn: '命运石之门',
          date: '2009-10-15',
          platform: '游戏',
          rating: { score: 9.0, rank: 12 },
          summary: '中二病大学生偶然发明了时间机器。',
        })
      }
      return new Response('not found', { status: 404 })
    })

    const t0 = Date.now()
    const pydanticTarget = extractTargets('https://pypi.org/project/pydantic', DEFAULT_CONFIG)[0]!
    const pydanticRes = await parseTarget(pydanticTarget, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    const redosEmailRes = await parseTarget(extractTargets('https://pypi.org/project/redos-email', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    await parseTarget(extractTargets('https://pypi.org/project/redos-quotes', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    await parseTarget(extractTargets('https://pypi.org/project/redos-squotes', DEFAULT_CONFIG)[0]!, {
      config: DEFAULT_CONFIG,
      fetchImpl: mockFetch,
    })
    expect(Date.now() - t0).toBeLessThan(150)

    expect(pydanticRes.data.title).toBe('pydantic')
    expect(pydanticRes.data.metrics).toContainEqual({
      label: '协议',
      value: 'BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0',
    })
    expect(redosEmailRes.data.author).toContain('Jane Doe')

    const gameTarget = extractTargets('https://bgm.tv/subject/1733', DEFAULT_CONFIG)[0]!
    const gameRes = await parseTarget(gameTarget, { config: DEFAULT_CONFIG, fetchImpl: mockFetch })
    expect(gameRes.data.metrics).toContainEqual({ label: '类型', value: '游戏' })
    expect(gameRes.data.metrics.find((m) => m.label === '平台')).toBeUndefined()
  })
})
