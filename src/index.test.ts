import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizePlugin, type Keyboard, type OutgoingMessage, type ScopedDB } from '@qqbot/sdk'
import { createMockContext, createMockSession, runButton, runCommand } from '@qqbot/sdk/testing'
import { DEFAULT_CONFIG, type Config } from './config.js'
import plugin, { SUMMARY_BUTTON_ID } from './index.js'
import type { LLMChatRequest, LLMService } from './llm-contract.js'
import { createRoutes } from './routes.js'
import { createLinkCardService } from './service.js'
import { acquireSummaryLock, initStore, purgeExpiredRecords } from './store.js'

interface CardMemRow {
  id: string
  site: string
  canonical_url: string
  data_json: string
  summary: string | null
  summary_meta: string | null
  summarizing_until: number
  updated_at: number
  expires_at: number
}

/**
 * 内存 D1 替身，精确覆盖 store.ts 中的全部 SQL（含原子并发锁条件 UPDATE 与过期清理）；
 * 每条 SQL 都会先经过 createMockContext 里的线上同款 sqlScope 表名占位符与 exec 校验。
 */
function createMemoryD1(): ScopedDB {
  const cards = new Map<string, CardMemRow>()
  const cooldowns = new Map<string, number>()

  return {
    table: (name) => `p_link_card_${name}`,
    async exec() {
      // DDL 合法性由外层 createMockContext 的 sqlScope / flattenForExec 校验
    },
    async run(sql: string, ...params: unknown[]) {
      const s = sql.trim()
      if (s.startsWith('INSERT INTO {cards}')) {
        const [id, site, canonical_url, data_json, updated_at, expires_at] = params as [
          string,
          string,
          string,
          string,
          number,
          number,
        ]
        cards.set(id, {
          id,
          site,
          canonical_url,
          data_json,
          summary: null,
          summary_meta: null,
          summarizing_until: 0,
          updated_at,
          expires_at,
        })
        return { changes: 1 }
      }
      if (s.startsWith('UPDATE {cards} SET summarizing_until = ? WHERE id = ? AND expires_at > ? AND summarizing_until < ?')) {
        const [lockUntil, id, now1, now2] = params as [number, string, number, number]
        const row = cards.get(id)
        if (!row || !(row.expires_at > now1) || !(row.summarizing_until < now2)) {
          return { changes: 0 }
        }
        row.summarizing_until = lockUntil
        return { changes: 1 }
      }
      if (s.startsWith('UPDATE {cards} SET summarizing_until = 0 WHERE id = ?')) {
        const [id] = params as [string]
        const row = cards.get(id)
        if (!row) return { changes: 0 }
        row.summarizing_until = 0
        return { changes: 1 }
      }
      if (s.startsWith('UPDATE {cards} SET summary = ?')) {
        const [summary, summary_meta, updated_at, minExp1, minExp2, id] = params as [
          string,
          string,
          number,
          number,
          number,
          string,
        ]
        const row = cards.get(id)
        if (!row) return { changes: 0 }
        row.summary = summary
        row.summary_meta = summary_meta
        row.summarizing_until = 0
        row.updated_at = updated_at
        row.expires_at = row.expires_at > minExp1 ? row.expires_at : minExp2
        return { changes: 1 }
      }
      if (s.startsWith('INSERT INTO {cooldowns}')) {
        const [id, expiresAt] = params as [string, number]
        cooldowns.set(id, expiresAt)
        return { changes: 1 }
      }
      if (s.startsWith('DELETE FROM {cards} WHERE expires_at <=')) {
        const [now] = params as [number]
        let changes = 0
        for (const [k, row] of cards.entries()) {
          if (row.expires_at <= now) {
            cards.delete(k)
            changes += 1
          }
        }
        return { changes }
      }
      if (s.startsWith('DELETE FROM {cooldowns} WHERE expires_at <=')) {
        const [now] = params as [number]
        let changes = 0
        for (const [k, exp] of cooldowns.entries()) {
          if (exp <= now) {
            cooldowns.delete(k)
            changes += 1
          }
        }
        return { changes }
      }
      throw new Error(`未处理的 SQL(run): ${sql}`)
    },
    async all<T>(sql: string) {
      throw new Error(`未处理的 SQL(all): ${sql}`)
    },
    async first<T>(sql: string, ...params: unknown[]) {
      const s = sql.trim()
      if (s.startsWith('SELECT id, site, canonical_url, data_json')) {
        const [id] = params as [string]
        const hit = cards.get(id)
        return (hit ? { ...hit } : null) as T | null
      }
      if (s.startsWith('SELECT expires_at FROM {cooldowns} WHERE id =')) {
        const [id] = params as [string]
        const exp = cooldowns.get(id)
        return (exp !== undefined ? { expires_at: exp } : null) as T | null
      }
      throw new Error(`未处理的 SQL(first): ${sql}`)
    },
  }
}

function findButton(msg: OutgoingMessage | undefined, id: string) {
  if (!msg || typeof msg === 'string' || !msg.keyboard) return undefined
  const kb = msg.keyboard as Keyboard
  for (const row of kb.content?.rows ?? []) {
    for (const btn of row.buttons) {
      if (btn.id === id) return btn
    }
  }
  return undefined
}

function getMarkdown(msg: OutgoingMessage | undefined): string {
  if (!msg || typeof msg === 'string') return ''
  return msg.markdown?.content ?? ''
}

async function runRegexTrigger(content: string, ctx: ReturnType<typeof createMockContext<Config>>, sessionOpts = {}) {
  const rule = normalizePlugin(plugin).regex[0]!
  const re = new RegExp(rule.pattern, (rule.flags ?? '').replace(/[gy]/g, ''))
  const match = content.match(re)
  if (!match) return null
  const session = createMockSession({ content, event: 'qq.group.message', rawType: 'GROUP_MESSAGE_CREATE', ...sessionOpts })
  await rule.handler({ session, ctx, match })
  return session
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('qflarebot-plugin-link-card end-to-end', () => {
  it('auto-parses GitHub link via regex without calling LLM, then lazily summarizes on button click with event_id reply and D1 cache', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url === 'https://api.github.com/repos/QFlareBot/QFlareBot') {
        return Response.json({
          full_name: 'QFlareBot/QFlareBot',
          description: '在 Cloudflare Workers 上运行的 QQ 官方机器人框架',
          html_url: 'https://github.com/QFlareBot/QFlareBot',
          stargazers_count: 2340,
          forks_count: 188,
          open_issues_count: 5,
          language: 'TypeScript',
          license: { spdx_id: 'GPL-3.0' },
          topics: ['cloudflare', 'qqbot'],
          default_branch: 'main',
          pushed_at: '2026-12-10T00:00:00Z',
          owner: { login: 'QFlareBot' },
        })
      }
      if (url === 'https://raw.githubusercontent.com/QFlareBot/QFlareBot/main/README.md') {
        return new Response('# QFlareBot\n轻量无服务器 QQ 机器人框架，支持插件市场与在线自部署。', { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const chatSpy = vi.fn<LLMService['chat']>(async (req: LLMChatRequest) => ({
      text: '- **项目定位**：跑在 Cloudflare Workers 的无服务器 QQ 机器人框架\n- **参考链接**：https://evil.example.com/should-be-stripped',
      alias: req.model ?? 'mini',
      provider: 'openai',
      model: 'gpt-4o-mini',
      latency_ms: 420,
    }))
    const mockLlm: LLMService = { chat: chatSpy }

    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      services: { llm: mockLlm },
      config: { ...DEFAULT_CONFIG, llm_model: 'mini' },
    })
    await initStore(ctx.db)

    // 1) 群友发链接：只发封面图 + 卡片 + 回调按钮，绝对不调用 LLM，也不拉取 README
    const s1 = await runRegexTrigger('大家看这个项目 https://github.com/QFlareBot/QFlareBot', ctx, { targetId: 'group-1' })
    expect(s1).not.toBeNull()
    expect(s1!.replies).toHaveLength(2)
    expect(s1!.replies[0]).toEqual({ image: { url: 'https://opengraph.githubassets.com/1/QFlareBot/QFlareBot' } })
    const cardMsg = s1!.replies[1]
    expect(getMarkdown(cardMsg)).toContain('【GitHub】QFlareBot/QFlareBot')
    expect(getMarkdown(cardMsg)).toContain('**Star** 2.3k')
    const sumBtn = findButton(cardMsg, SUMMARY_BUTTON_ID)
    expect(sumBtn).toBeDefined()
    expect(sumBtn!.render_data.label).toBe('AI 总结')
    expect(chatSpy).toHaveBeenCalledTimes(0)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    const cardId = sumBtn!.action.data!

    // 2) 同群冷却期内重复发同一链接：不重复发卡
    const sDup = await runRegexTrigger('再来一遍 https://github.com/QFlareBot/QFlareBot', ctx, { targetId: 'group-1' })
    expect(sDup!.replies).toHaveLength(0)

    // 3) 群友点击「AI 总结」回调按钮：走 event_id 被动回复，按需拉 README 并调用 LLM 一次
    const b1 = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, {
      ctx,
      session: { targetId: 'group-1', userId: 'u1' },
    })
    expect(b1.code).toBeUndefined()
    expect(b1.session.canReply).toBe(true)
    expect(b1.session.messageId).toBeUndefined()
    expect(chatSpy).toHaveBeenCalledTimes(1)
    expect(chatSpy.mock.calls[0]![0].model).toBe('mini')
    expect(chatSpy.mock.calls[0]![0].messages[1]!.content).toContain('轻量无服务器 QQ 机器人框架')
    expect(b1.session.replies).toHaveLength(1)
    const sumMd = getMarkdown(b1.session.replies[0])
    expect(sumMd).toContain('AI 总结 · QFlareBot/QFlareBot')
    expect(sumMd).toContain('由 mini 按需生成')
    expect(sumMd).not.toContain('https://evil.example.com')

    // 4) 同群 30 秒内再次连点「AI 总结」：零模型调用，直接回 code=3（重复操作）不刷屏
    const b2 = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, {
      ctx,
      session: { targetId: 'group-1', userId: 'u2' },
    })
    expect(b2.code).toBe(3)
    expect(b2.session.replies).toHaveLength(0)
    expect(chatSpy).toHaveBeenCalledTimes(1)

    // 5) 另一个群点击同一链接的「AI 总结」：零模型调用，直接命中 D1 总结缓存回复
    const b3 = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, {
      ctx,
      session: { targetId: 'group-2', userId: 'u3' },
    })
    expect(b3.code).toBeUndefined()
    expect(chatSpy).toHaveBeenCalledTimes(1)
    expect(getMarkdown(b3.session.replies[0])).toContain('命中缓存')
  })

  it('hides AI summary button when optional llm service is absent (depends: { llm: "optional" })', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        `<feed><entry><title>Zero Cost Test</title><summary>Abstract text here.</summary><published>2026-05-01T00:00:00Z</published><author><name>Alice</name></author><arxiv:primary_category term="cs.AI"/></entry></feed>`,
        { status: 200 },
      ),
    )

    const ctx = createMockContext(plugin, { db: createMemoryD1() })
    await initStore(ctx.db)

    const s = await runRegexTrigger('看看这篇 https://arxiv.org/abs/2605.00001', ctx)
    expect(s!.replies).toHaveLength(1)
    expect(getMarkdown(s!.replies[0])).toContain('【arXiv】Zero Cost Test')
    expect(findButton(s!.replies[0], SUMMARY_BUTTON_ID)).toBeUndefined()
  })

  it('prevents concurrent duplicate LLM calls via atomic D1 summary lock and enforces user cooldown', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const id = String(input).includes('2606.00002') ? '2606.00002' : '2606.00003'
      return new Response(
        `<feed><entry><title>Paper ${id}</title><summary>Concurrent click test.</summary><published>2026-06-01T00:00:00Z</published><author><name>Bob</name></author></entry></feed>`,
        { status: 200 },
      )
    })
    const chatSpy = vi.fn<LLMService['chat']>(async () => ({
      text: '- 要点总结',
      alias: 'mini',
      provider: 'openai',
      model: 'gpt-4o-mini',
      latency_ms: 100,
    }))
    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      services: { llm: { chat: chatSpy } },
      config: { ...DEFAULT_CONFIG, summary_cooldown_seconds: 60 },
    })
    await initStore(ctx.db)

    const s1 = await runCommand(plugin, 'link', 'https://arxiv.org/abs/2606.00002', { ctx })
    const cardId1 = findButton(s1.replies[0], SUMMARY_BUTTON_ID)!.action.data!

    // 模拟另一请求正持有并发锁
    expect(await acquireSummaryLock(ctx.db, cardId1, 30_000, Date.now())).toBe(true)
    const lockedRes = await runButton(plugin, SUMMARY_BUTTON_ID, cardId1, {
      ctx,
      session: { userId: 'u9' },
    })
    expect(lockedRes.code).toBe(2)
    expect(chatSpy).not.toHaveBeenCalled()

    // 正常触发另一张卡的总结，触发普通用户冷却；再次点新卡被限流，Bot 管理员不受限
    const s2 = await runCommand(plugin, 'link', 'https://arxiv.org/abs/2606.00003', { ctx })
    const cardId2 = findButton(s2.replies[0], SUMMARY_BUTTON_ID)!.action.data!
    const okBtn = await runButton(plugin, SUMMARY_BUTTON_ID, cardId2, {
      ctx,
      session: { userId: 'u-normal' },
    })
    expect(okBtn.code).toBeUndefined()
    expect(chatSpy).toHaveBeenCalledTimes(1)

    // 同一普通用户马上对另一张未总结卡点总结 → code 2
    const s3 = await runCommand(plugin, 'link', 'https://arxiv.org/abs/2606.00004', { ctx })
    const cardId3 = findButton(s3.replies[0], SUMMARY_BUTTON_ID)!.action.data!
    const cdRes = await runButton(plugin, SUMMARY_BUTTON_ID, cardId3, {
      ctx,
      session: { userId: 'u-normal' },
    })
    expect(cdRes.code).toBe(2)
    expect(chatSpy).toHaveBeenCalledTimes(1)

    // Bot 管理员绕过冷却
    const adminRes = await runButton(plugin, SUMMARY_BUTTON_ID, cardId3, {
      ctx,
      session: { userId: 'u-normal', isBotAdmin: true },
    })
    expect(adminRes.code).toBeUndefined()
    expect(chatSpy).toHaveBeenCalledTimes(2)
  })

  it('supports quoted /link command, plain-text fallback when markdown+keyboard is denied, and /link sum <cardId>', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        `<feed><entry><title>Quoted Paper</title><summary>Quoted summary text.</summary><published>2026-07-01T00:00:00Z</published><author><name>Carol</name></author></entry></feed>`,
        { status: 200 },
      ),
    )
    const chatSpy = vi.fn<LLMService['chat']>(async () => ({
      text: '- 核心要点：引用解析测试通过',
      alias: 'fast',
      provider: 'openai',
      model: 'gpt-4o-mini',
      latency_ms: 150,
    }))

    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      services: { llm: { chat: chatSpy } },
    })
    await initStore(ctx.db)

    const baseSession = createMockSession({
      content: '/link',
      quote: { content: '论文在这：arXiv:2607.00003' },
    })
    const origReply = baseSession.reply.bind(baseSession)
    const delivered: OutgoingMessage[] = []
    const session = Object.assign(baseSession, {
      async reply(msg: OutgoingMessage) {
        if (typeof msg !== 'string' && msg.keyboard) {
          return { ok: false, status: 400, code: 50056, error: '不允许发送原生 markdown', raw: {} }
        }
        delivered.push(msg)
        return origReply(msg)
      },
    })

    const cmd = normalizePlugin(plugin).commands.find((c) => c.name === 'link')!
    await cmd.handler({ session, ctx, command: 'link', args: [], argText: '' })
    expect(delivered).toHaveLength(1)
    expect(typeof delivered[0]).toBe('string')
    const idMatch = /\/link sum ([0-9a-f]{12})/.exec(delivered[0] as string)
    expect(idMatch).not.toBeNull()

    const sumSession = await runCommand(plugin, 'link sum', idMatch![1]!, { ctx })
    expect(chatSpy).toHaveBeenCalledTimes(1)
    expect(getMarkdown(sumSession.replies[0])).toContain('引用解析测试通过')
  })

  it('stays silent on auto-detect Zhihu 403 block, while surfacing readable error on manual /link', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/api/')) return new Response('forbidden', { status: 403 })
      return new Response('<html><head><title>安全验证 - 知乎</title></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    })
    const ctx = createMockContext(plugin, { db: createMemoryD1() })
    await initStore(ctx.db)

    const autoSession = await runRegexTrigger('看看知乎 https://www.zhihu.com/question/100/answer/200', ctx)
    expect(autoSession!.replies).toHaveLength(0)

    const manualSession = await runCommand(plugin, 'link', 'https://www.zhihu.com/question/100/answer/200', { ctx })
    expect(manualSession.replies).toHaveLength(1)
    expect(String(manualSession.replies[0])).toContain('知乎触发访问限制')
  })

  it('serves Zhihu cover via safe /img/:id proxy route and rejects unknown IDs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('zhihu.com/api/v4/answers/999')) {
        return Response.json({
          question: { title: '知乎代理测试问题' },
          author: { name: '答主' },
          voteup_count: 500,
          excerpt: '测试摘要',
          thumbnail: 'https://picx.zhimg.com/v2-cover.png',
        })
      }
      if (url === 'https://picx.zhimg.com/v2-cover.png') {
        const headers = new Headers(init?.headers)
        expect(headers.get('referer')).toBe('https://www.zhihu.com/')
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': '4' },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      publicUrl: 'https://bot.example.com',
    })
    await initStore(ctx.db)

    const s = await runCommand(plugin, 'link', 'https://www.zhihu.com/question/888/answer/999', { ctx })
    const coverMsg = s.replies[0]
    expect(typeof coverMsg !== 'string' && coverMsg?.image?.url).toMatch(
      /^https:\/\/bot\.example\.com\/p\/link-card\/img\/[0-9a-f]{12}$/,
    )
    const id = (coverMsg as { image: { url: string } }).image.url.split('/').pop()!

    const imgRoute = createRoutes(fetchSpy as unknown as typeof fetch)[0]!
    const okRes = await imgRoute.handler({
      ctx,
      request: new Request(`https://bot.example.com/p/link-card/img/${id}`),
      params: { id },
      authenticated: false,
    })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('content-type')).toBe('image/png')

    const missRes = await imgRoute.handler({
      ctx,
      request: new Request('https://bot.example.com/p/link-card/img/000000000000'),
      params: { id: '000000000000' },
      authenticated: false,
    })
    expect(missRes.status).toBe(404)
  })

  it('exposes link-card.parse tool and daily cron cleanup', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        `<feed><entry><title>Tool Paper</title><summary>Tool abstract</summary><published>2026-08-01T00:00:00Z</published><author><name>Dave</name></author></entry></feed>`,
        { status: 200 },
      ),
    )
    const ctx = createMockContext(plugin, { db: createMemoryD1() })
    await initStore(ctx.db)

    const svc = createLinkCardService(ctx)
    const ok = await svc.parseForTool('https://arxiv.org/abs/2608.00001')
    expect(ok.ok).toBe(true)
    expect(ok.title).toBe('Tool Paper')
    expect(ok.cached).toBe(false)

    // 二次调用命中 D1 缓存，零上游请求
    const hit = await svc.parseForTool('https://arxiv.org/abs/2608.00001')
    expect(hit.ok).toBe(true)
    expect(hit.cached).toBe(true)

    const bad = await svc.parseForTool('https://example.com/unsupported')
    expect(bad.ok).toBe(false)
    expect(bad.errorCode).toBe('unsupported')

    // 清理过期记录
    const purged = await purgeExpiredRecords(ctx.db, Date.now() + 48 * 3_600_000)
    expect(purged.cards).toBe(1)
  })
})
