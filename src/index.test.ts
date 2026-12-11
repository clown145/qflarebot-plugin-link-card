import { afterEach, describe, expect, it, vi } from 'vitest'
import { extractManifest, normalizePlugin, validateManifest, type Keyboard, type OutgoingMessage, type ScopedDB } from '@qqbot/sdk'
import { createMockContext, createMockSession, runButton, runCommand } from '@qqbot/sdk/testing'
import { createReplyBudget, isMarkdownOrKeyboardRejected, replySmart } from './card.js'
import { DEFAULT_CONFIG, type Config } from './config.js'
import plugin, { SUMMARY_BUTTON_ID } from './index.js'
import type { LLMChatRequest, LLMService } from './llm-contract.js'
import { createRoutes } from './routes.js'
import { createLinkCardService } from './service.js'
import { acquireSummaryLock, initStore, loadCard, purgeExpiredRecords, releaseSummaryLock, saveCardData } from './store.js'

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
 * 内存 D1 替身，精确覆盖 store.ts 全部 SQL 语义（含未过期摘要/锁保留、summary IS NULL 原子锁、令牌解锁与过期清理）；
 * 每条 SQL 都会先经过 createMockContext 内置的线上同款 sqlScope 表名占位符与 exec 校验。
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
        const prev = cards.get(id)
        if (prev && prev.expires_at > updated_at) {
          cards.set(id, {
            id,
            site,
            canonical_url,
            data_json,
            summary: prev.summary,
            summary_meta: prev.summary_meta,
            summarizing_until: prev.summarizing_until,
            updated_at,
            expires_at: Math.max(prev.expires_at, expires_at),
          })
        } else {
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
        }
        return { changes: 1 }
      }
      if (s.startsWith('UPDATE {cards} SET summarizing_until = ? WHERE id = ? AND expires_at > ? AND summary IS NULL AND summarizing_until <= ?')) {
        const [lockUntil, id, now1, now2] = params as [number, string, number, number]
        const row = cards.get(id)
        if (!row || !(row.expires_at > now1) || row.summary !== null || !(row.summarizing_until <= now2)) {
          return { changes: 0 }
        }
        row.summarizing_until = lockUntil
        return { changes: 1 }
      }
      if (s.startsWith('UPDATE {cards} SET summarizing_until = 0 WHERE id = ? AND summarizing_until = ?')) {
        const [id, token] = params as [string, number]
        const row = cards.get(id)
        if (!row || row.summarizing_until !== token) return { changes: 0 }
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

/** 模拟运行时把消息投递给全部命中的正则规则 */
async function runAllMatchingRegex(
  content: string,
  ctx: ReturnType<typeof createMockContext<Config>>,
  sessionOpts = {},
) {
  const session = createMockSession({ content, event: 'qq.group.message', rawType: 'GROUP_MESSAGE_CREATE', ...sessionOpts })
  let matched = 0
  for (const rule of normalizePlugin(plugin).regex) {
    const re = new RegExp(rule.pattern, (rule.flags ?? '').replace(/[gy]/g, ''))
    const match = content.match(re)
    if (!match) continue
    matched += 1
    await rule.handler({ session, ctx, match })
  }
  return matched > 0 ? session : null
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('qflarebot-plugin-link-card end-to-end', () => {
  it('passes SDK manifest validation cleanly', () => {
    const manifest = extractManifest({ ...plugin, version: '0.2.1' })
    expect(validateManifest(manifest)).toEqual([])
  })

  it('auto-parses GitHub link, short-circuits pre-fetch cooldown on repeat, sanitizes URLs, and lazily summarizes with accurate conflict preservation', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url === 'https://api.github.com/repos/QFlareBot/QFlareBot') {
        return Response.json({
          full_name: 'QFlareBot/QFlareBot',
          description: '在 Cloudflare Workers 上运行的 QQ 官方机器人框架，详见 https://docs.example.com/guide',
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
      if (url === 'https://api.github.com/repos/old/renamed') {
        return Response.json({
          full_name: 'new/renamed',
          description: 'Renamed repo',
          html_url: 'https://github.com/new/renamed',
          stargazers_count: 10,
          owner: { login: 'new' },
        })
      }
      if (url === 'https://raw.githubusercontent.com/QFlareBot/QFlareBot/main/README.md') {
        return new Response('# QFlareBot\n轻量无服务器 QQ 机器人框架，支持插件市场与在线自部署。', { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const chatSpy = vi.fn<LLMService['chat']>(async (req: LLMChatRequest) => {
      // GitHub 仓库拉取 README 后同时包含摘要/简介与补充正文，且标签前缀规范统一
      const userMsg = req.messages[1]?.content ?? ''
      expect(userMsg).toContain('\n作者：QFlareBot\n')
      expect(userMsg).toContain('\n标签/分类：cloudflare / qqbot\n')
      expect(userMsg).toContain('摘要/简介：')
      expect(userMsg).toContain('补充正文：')
      return {
        text: '- **项目定位**：跑在 Cloudflare Workers 的无服务器 QQ 机器人框架\n- **参考**：https://evil.example.com/x 与 www.bad.org/y',
        alias: req.model ?? 'mini',
        provider: 'openai',
        model: 'gpt-4o-mini',
        latency_ms: 420,
      }
    })
    const mockLlm: LLMService = { chat: chatSpy }

    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      services: { llm: mockLlm },
      config: { ...DEFAULT_CONFIG, llm_model: 'mini', github_token: 'ghp_test' },
    })
    await initStore(ctx.db)

    // 1) 群友发链接：不调 LLM、不拉 README，且卡片摘要中的外链 URL 已被清洗、无嵌套加粗
    const s1 = await runAllMatchingRegex('大家看这个项目 https://github.com/QFlareBot/QFlareBot', ctx, { targetId: 'group-1' })
    expect(s1).not.toBeNull()
    expect(s1!.replies).toHaveLength(2)
    expect(s1!.replies[0]).toEqual({ image: { url: 'https://opengraph.githubassets.com/1/QFlareBot/QFlareBot' } })
    const cardMsg = s1!.replies[1]
    const cardMd = getMarkdown(cardMsg)
    expect(cardMd).toContain('### QFlareBot/QFlareBot')
    expect(cardMd).toContain('- **数据**：Star 2.3k ｜ Fork 188 ｜ 语言 `TypeScript` ｜ Issues 5 ｜ 协议 `GPL-3.0`')
    expect(cardMd).toContain('- **标签**：`cloudflare` `qqbot`')
    expect(cardMd).not.toContain('- **数据**：**Star**')
    expect(cardMd).not.toContain('https://docs.example.com')
    const sumBtn = findButton(cardMsg, SUMMARY_BUTTON_ID)
    expect(sumBtn).toBeDefined()
    expect(chatSpy).toHaveBeenCalledTimes(0)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    const cardId = sumBtn!.action.data!

    // 2) 斜杠命令消息（含斜杠后带空格）不触发自动解析
    const sCmd = await runAllMatchingRegex('/agent 看看 https://github.com/QFlareBot/QFlareBot', ctx, { targetId: 'group-9' })
    expect(sCmd!.replies).toHaveLength(0)
    const sCmdSpace = await runAllMatchingRegex('/ agent 看看 https://github.com/QFlareBot/QFlareBot', ctx, {
      targetId: 'group-10',
    })
    expect(sCmdSpace!.replies).toHaveLength(0)

    // 3) 同群冷却期内重复发同一链接：发卡前短路，既不发卡也不触发任何 resolveTarget / D1 卡片读取
    const firstSpy = vi.spyOn(ctx.db, 'first')
    const sDup = await runAllMatchingRegex('再来一遍 https://github.com/QFlareBot/QFlareBot', ctx, { targetId: 'group-1' })
    expect(sDup!.replies).toHaveLength(0)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    // 仅查了 1 次 {cooldowns}，完全未查 {cards}
    expect(firstSpy.mock.calls.every(([sql]) => String(sql).includes('{cooldowns}'))).toBe(true)
    firstSpy.mockRestore()

    // 3b) 改名仓库（prelimId !== card.id）同时写入双冷却键，重复粘贴旧名同样在 fetch 前短路
    const sRenamed1 = await runAllMatchingRegex('看改名仓库 https://github.com/old/renamed', ctx, { targetId: 'group-1' })
    expect(sRenamed1!.replies).toHaveLength(2)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    const sRenamed2 = await runAllMatchingRegex('再次粘贴 https://github.com/old/renamed', ctx, { targetId: 'group-1' })
    expect(sRenamed2!.replies).toHaveLength(0)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    // 4) 点击「AI 总结」回调按钮：event_id 被动回复 + 按需拉 README + 外链清洗
    const b1 = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, {
      ctx,
      session: { targetId: 'group-1', userId: 'u1' },
    })
    expect(b1.code).toBeUndefined()
    expect(b1.session.canReply).toBe(true)
    expect(b1.session.messageId).toBeUndefined()
    expect(chatSpy).toHaveBeenCalledTimes(1)
    const sumMd = getMarkdown(b1.session.replies[0])
    expect(sumMd).toContain('AI 总结 · QFlareBot/QFlareBot')
    expect(sumMd).toContain('*GitHub · QFlareBot/QFlareBot*')
    expect(sumMd).not.toContain('https://evil.example.com')
    expect(sumMd).not.toContain('www.bad.org')

    // 5) 并发覆盖 saveCardData 不仅保留 D1 中的 summary，且返回值自身即包含保留后的 summary / summaryMeta / expiresAt
    const loadedBefore = await loadCard(ctx.db, cardId)
    const returnedAfterSave = await saveCardData(ctx.db, cardId, loadedBefore!.data, 600_000)
    expect(returnedAfterSave.summary).toBe(loadedBefore!.summary)
    expect(returnedAfterSave.summaryMeta).toEqual(loadedBefore!.summaryMeta)
    expect(returnedAfterSave.expiresAt).toBe(loadedBefore!.expiresAt)

    // 6) 同群 30 秒内再次连点返回 code=3；跨群点击零费用直出缓存
    const b2 = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, {
      ctx,
      session: { targetId: 'group-1', userId: 'u2' },
    })
    expect(b2.code).toBe(3)
    expect(chatSpy).toHaveBeenCalledTimes(1)

    const b3 = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, {
      ctx,
      session: { targetId: 'group-2', userId: 'u3' },
    })
    expect(b3.code).toBeUndefined()
    expect(chatSpy).toHaveBeenCalledTimes(1)
    expect(getMarkdown(b3.session.replies[0])).toContain('AI 总结 · QFlareBot/QFlareBot')
    expect(getMarkdown(b3.session.replies[0])).toContain('*模型：mini*')
  })

  it('avoids double-sending abstract + summaryContext to LLM and parseForTool, and short-circuits /link sum without LLM or when disabled', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        `<feed><entry><title>Single Send Paper</title><summary>Unique abstract payload text.</summary><published>2026-06-01T00:00:00Z</published><author><name>Alice</name></author><arxiv:primary_category term="cs.AI"/></entry></feed>`,
        { status: 200 },
      ),
    )

    // 0) 裸 `/link sum` 与过期短 ID 的纯文本提示中不含原始 Markdown 反引号
    const noLlmCtx = createMockContext(plugin, { db: createMemoryD1(), config: DEFAULT_CONFIG })
    await initStore(noLlmCtx.db)
    const sUsage = await runCommand(plugin, 'link sum', '', { ctx: noLlmCtx })
    expect(sUsage.replies[0]).toBe('用法：/link sum <链接或卡片短ID>（也可引用包含链接的消息发送 /link sum）')

    // 1) 无 llm 服务时执行 /link sum <url>：绝不抓取外部链接、绝不写 D1
    const dbRunSpy = vi.spyOn(noLlmCtx.db, 'run')
    const sNoLlm = await runCommand(plugin, 'link sum', 'https://arxiv.org/abs/2606.11111', { ctx: noLlmCtx })
    expect(sNoLlm.replies[0]).toContain('未检测到可用的 llm 插件')
    expect(fetchSpy).toHaveBeenCalledTimes(0)
    expect(dbRunSpy).toHaveBeenCalledTimes(0)

    // 2) ai_summary_enabled=false 时执行 /link sum <url>：同样零外网请求、零 D1 写入
    const disabledCtx = createMockContext(plugin, {
      db: createMemoryD1(),
      services: { llm: { chat: vi.fn() } },
      config: { ...DEFAULT_CONFIG, ai_summary_enabled: false },
    })
    await initStore(disabledCtx.db)
    const sDisabled = await runCommand(plugin, 'link sum', 'https://arxiv.org/abs/2606.11111', { ctx: disabledCtx })
    expect(sDisabled.replies[0]).toContain('未开启 AI 总结')
    expect(fetchSpy).toHaveBeenCalledTimes(0)

    // 3) 正常总结 arXiv：LLM 用户消息中仅出现 1 次摘要，无重复 abstract + summaryContext；parseForTool 仅返回 excerpt
    const chatSpy = vi.fn<LLMService['chat']>(async (req) => {
      const content = req.messages[1]?.content ?? ''
      const occurrences = content.split('Unique abstract payload text.').length - 1
      expect(occurrences).toBe(1)
      expect(content).toContain('正文/摘要：')
      expect(content).not.toContain('摘要/简介：')
      return { text: '- 论文要点总结', alias: 'fast', provider: 'openai', model: 'gpt-4o-mini', latency_ms: 50 }
    })
    const okCtx = createMockContext(plugin, {
      db: createMemoryD1(),
      services: { llm: { chat: chatSpy } },
      config: { ...DEFAULT_CONFIG, summary_cooldown_seconds: 0 },
    })
    await initStore(okCtx.db)

    const sExpired = await runCommand(plugin, 'link sum', 'deadbeef0000', { ctx: okCtx })
    expect(sExpired.replies[0]).toBe('该链接卡片缓存已过期，请重新发送链接或使用 /link <链接>。')

    const toolRes = await createLinkCardService(okCtx).parseForTool('https://arxiv.org/abs/2606.11111')
    expect(toolRes.ok).toBe(true)
    expect(toolRes.excerpt).toContain('Unique abstract payload text.')
    expect('abstract' in toolRes).toBe(false)

    const sumRes = await runCommand(plugin, 'link sum', toolRes.id!, { ctx: okCtx })
    expect(chatSpy).toHaveBeenCalledTimes(1)
    expect(getMarkdown(sumRes.replies[0])).toContain('*arXiv · 2606.11111*')
  })

  it('respects 5 passive reply limit for 3 links, narrows markdown rejection, and honors budget.markdownButtonsDenied in replySmart', async () => {
    // 403 内容审核不得误判为无 Markdown 权限；50056 与显式 markdown/keyboard 报错才会触发降级
    expect(isMarkdownOrKeyboardRejected({ ok: false, status: 403, error: 'content security blocked', raw: {} })).toBe(false)
    expect(isMarkdownOrKeyboardRejected({ ok: false, status: 400, code: 50056, error: '不允许发送原生 markdown', raw: {} })).toBe(true)
    expect(isMarkdownOrKeyboardRejected({ ok: false, status: 400, error: 'invalid keyboard payload', raw: {} })).toBe(true)

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const m = /repos\/org\/(r\d)/.exec(String(input))
      const repo = m?.[1] ?? 'r1'
      return Response.json({
        full_name: `org/${repo}`,
        description: `Repo ${repo}`,
        stargazers_count: 10,
        owner: { login: 'org' },
      })
    })
    const ctx = createMockContext<Config>(plugin, {
      db: createMemoryD1(),
      config: { ...DEFAULT_CONFIG, max_links_per_message: 3, card_layout: 'image_and_card', github_token: 'ghp_test' },
    })
    await initStore(ctx.db)

    // 3 个带封面链接总回复预算只有 5 条：前 2 条发 封面+卡片（4条），第 3 条自动省略封面直接发卡片（第5条）
    const s = await runCommand(
      plugin,
      'link',
      'https://github.com/org/r1 https://github.com/org/r2 https://github.com/org/r3',
      { ctx },
    )
    expect(s.replies).toHaveLength(5)
    expect(getMarkdown(s.replies[1])).toContain('org/r1')
    expect(getMarkdown(s.replies[3])).toContain('org/r2')
    expect(getMarkdown(s.replies[4])).toContain('org/r3')

    // replySmart 在 budget.markdownButtonsDenied=true 时直接发送纯文本，不再次尝试 Markdown
    const deniedBudget = createReplyBudget(5)
    deniedBudget.markdownButtonsDenied = true
    const smartSession = createMockSession({ content: '/link help' })
    const okSmart = await replySmart(
      smartSession,
      ctx,
      { markdown: { content: '### Hello' }, text: 'Plain Hello' },
      deniedBudget,
    )
    expect(okSmart).toBe(true)
    expect(smartSession.replies).toEqual(['Plain Hello'])

    // 剩 2 条预算且尚未确认权限时，面对 50056 不发孤儿封面，留足 2 条给“尝试 + 降级纯文本”
    const ctxWithLlm = createMockContext<Config>(plugin, {
      db: createMemoryD1(),
      services: { llm: { chat: vi.fn() } },
      config: { ...DEFAULT_CONFIG, max_links_per_message: 3, card_layout: 'image_and_card', github_token: 'ghp_test' },
    })
    await initStore(ctxWithLlm.db)
    const limitedBase = createMockSession({ content: '/link https://github.com/org/r1', maxPassiveReplies: 2 })
    const limitedDelivered: OutgoingMessage[] = []
    const origLimitedReply = limitedBase.reply.bind(limitedBase)
    const limitedSession = Object.assign(limitedBase, {
      async reply(msg: OutgoingMessage) {
        if (typeof msg !== 'string' && msg.keyboard) {
          return { ok: false, status: 400, code: 50056, error: '不允许发送原生 markdown', raw: {} }
        }
        limitedDelivered.push(msg)
        return origLimitedReply(msg)
      },
    })
    const { deliverCard } = await import('./card.js')
    const parsedOne = await createLinkCardService(ctxWithLlm).parseForTool('https://github.com/org/r1')
    const storedOne = await loadCard(ctxWithLlm.db, parsedOne.id!)
    const ok = await deliverCard({
      session: limitedSession,
      ctx: ctxWithLlm,
      id: storedOne!.id,
      data: storedOne!.data,
      config: ctxWithLlm.config,
      llmAvailable: true,
      budget: createReplyBudget(2),
    })
    expect(ok).toBe(true)
    expect(limitedDelivered).toHaveLength(1)
    expect(typeof limitedDelivered[0]).toBe('string')
  })

  it('lazily fetches Hugging Face README only on AI summary button click', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url === 'https://huggingface.co/api/models/Qwen/Qwen2.5-7B-Instruct') {
        return Response.json({
          id: 'Qwen/Qwen2.5-7B-Instruct',
          author: 'Qwen',
          pipeline_tag: 'text-generation',
          downloads: 5000000,
          likes: 1600,
          tags: ['transformers', 'license:apache-2.0'],
        })
      }
      if (url === 'https://huggingface.co/Qwen/Qwen2.5-7B-Instruct/raw/main/README.md') {
        return new Response('---\nlicense: apache-2.0\n---\n# Qwen2.5\nHigh quality open model.', { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })
    const chatSpy = vi.fn<LLMService['chat']>(async (req) => {
      expect(req.messages[1]?.content).toContain('High quality open model')
      return { text: '- Qwen2.5 开源模型总结', alias: 'fast', provider: 'openai', model: 'gpt-4o-mini', latency_ms: 90 }
    })
    const ctx = createMockContext<Config>(plugin, {
      db: createMemoryD1(),
      services: { llm: { chat: chatSpy } },
      config: { ...DEFAULT_CONFIG, card_layout: 'markdown_only', summary_cooldown_seconds: 0 },
    })
    await initStore(ctx.db)

    const s = await runAllMatchingRegex('推荐模型 https://huggingface.co/Qwen/Qwen2.5-7B-Instruct', ctx)
    expect(s!.replies).toHaveLength(1)
    expect(getMarkdown(s!.replies[0])).toContain('### Qwen/Qwen2.5-7B-Instruct')
    expect(getMarkdown(s!.replies[0])).toContain('*Hugging Face 模型*')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(chatSpy).toHaveBeenCalledTimes(0)

    const cardId = findButton(s!.replies[0], SUMMARY_BUTTON_ID)!.action.data!
    const b = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, { ctx })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(chatSpy).toHaveBeenCalledTimes(1)
    expect(getMarkdown(b.session.replies[0])).toContain('Qwen2.5 开源模型总结')
    expect(getMarkdown(b.session.replies[0])).toContain('*Hugging Face · Qwen/Qwen2.5-7B-Instruct*')
  })

  it('hides AI button without llm service, merges guild cover+text, and skips proxied Twitter cover without publicUrl', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('api.fxtwitter.com')) {
        return Response.json({
          code: 200,
          tweet: {
            id: '20',
            text: 'just setting up my twttr',
            author: { name: 'jack', screen_name: 'jack' },
            likes: 100,
            media: { photos: [{ url: 'https://pbs.twimg.com/media/demo.jpg' }] },
          },
        })
      }
      return Response.json({ full_name: 'g/repo', description: 'Guild test', owner: { login: 'g' } })
    })

    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      config: { ...DEFAULT_CONFIG, github_token: 'ghp_test' },
    }) // 无 llm，无 publicUrl
    await initStore(ctx.db)

    // 推文配图需经 Worker 代理但未配置 publicUrl → 跳过封面只发 1 条卡片，且无 AI 按钮
    const sTw = await runCommand(plugin, 'link', 'https://x.com/jack/status/20', { ctx })
    expect(sTw.replies).toHaveLength(1)
    expect(findButton(sTw.replies[0], SUMMARY_BUTTON_ID)).toBeUndefined()

    // 频道场景合并封面与文本为单条消息
    const sGuild = await runCommand(plugin, 'link', 'https://github.com/g/repo', {
      ctx,
      session: { scene: 'guild' },
    })
    expect(sGuild.replies).toHaveLength(1)
    expect(sGuild.replies[0]).toMatchObject({
      image: { url: 'https://opengraph.githubassets.com/1/g/repo' },
    })
  })

  it('enforces atomic summary lock with token release, retries after LLM failure, and returns code=1 when reply fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        `<feed><entry><title>Lock Paper</title><summary>Concurrent click test.</summary><published>2026-06-01T00:00:00Z</published><author><name>Bob</name></author></entry></feed>`,
        { status: 200 },
      ),
    )
    let failOnce = true
    const chatSpy = vi.fn<LLMService['chat']>(async () => {
      if (failOnce) {
        failOnce = false
        throw Object.assign(new Error('timeout'), { code: 'timeout' })
      }
      return { text: '- 第二次重试成功', alias: 'mini', provider: 'openai', model: 'gpt-4o-mini', latency_ms: 80 }
    })
    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      services: { llm: { chat: chatSpy } },
      config: { ...DEFAULT_CONFIG, summary_cooldown_seconds: 0 },
    })
    await initStore(ctx.db)

    const s = await runCommand(plugin, 'link', 'https://arxiv.org/abs/2606.00002', { ctx })
    const cardId = findButton(s.replies[0], SUMMARY_BUTTON_ID)!.action.data!

    // 令牌解锁保护：错误令牌不能释放他人持有的锁
    const token = await acquireSummaryLock(ctx.db, cardId, 30_000, Date.now())
    expect(token).not.toBeNull()
    await releaseSummaryLock(ctx.db, cardId, token! + 999)
    const blockedBtn = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, { ctx, session: { userId: 'u1' } })
    expect(blockedBtn.code).toBe(2)
    await releaseSummaryLock(ctx.db, cardId, token!)

    // 首次 LLM 超时失败：应自动释放锁并提示错误
    const errBtn = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, { ctx, session: { userId: 'u2' } })
    expect(errBtn.session.replies[0]).toContain('超时')

    // 紧接着重试：锁已释放，第二次成功生成总结
    const okBtn = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, { ctx, session: { userId: 'u3', targetId: 'g-ok' } })
    expect(getMarkdown(okBtn.session.replies[0])).toContain('第二次重试成功')

    // 若缓存总结发送失败：按钮应返回 code=1 且不写入 30 秒防连点冷却，下一次点击仍可发出去
    const failSession = createMockSession({
      messageId: null,
      targetId: 'g-retry',
      interaction: { buttonId: SUMMARY_BUTTON_ID, buttonData: cardId },
    })
    const failReplySession = Object.assign(failSession, {
      async reply() {
        return { ok: false, status: 500, error: 'temporary', raw: null }
      },
    })
    const btnRule = normalizePlugin(plugin).buttons.find((b) => b.id === SUMMARY_BUTTON_ID)!
    const failedCode = await btnRule.handler({
      session: failReplySession,
      ctx,
      interaction: failReplySession.interaction!,
      buttonId: SUMMARY_BUTTON_ID,
      buttonData: cardId,
    })
    expect(failedCode).toBe(1)

    // 紧接着正常发送应当成功（没有被误写冷却返回 3，且复用缓存不重复调 LLM）
    const recovered = await runButton(plugin, SUMMARY_BUTTON_ID, cardId, {
      ctx,
      session: { targetId: 'g-retry', userId: 'u4' },
    })
    expect(recovered.code).toBeUndefined()
    expect(chatSpy).toHaveBeenCalledTimes(2)
    expect(getMarkdown(recovered.session.replies[0])).toContain('第二次重试成功')
  })

  it('supports quoted /link, degrades cleanly across multiple links on 50056, and summarizes via /link sum <cardId>', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const id = String(input).includes('00003') ? '00003' : '00004'
      return new Response(
        `<feed><entry><title>Paper ${id}</title><summary>Summary ${id}.</summary><published>2026-07-01T00:00:00Z</published><author><name>Carol</name></author></entry></feed>`,
        { status: 200 },
      )
    })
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
      config: { ...DEFAULT_CONFIG, max_links_per_message: 2 },
    })
    await initStore(ctx.db)

    let keyboardAttempts = 0
    const baseSession = createMockSession({
      content: '/link',
      quote: { content: '两篇论文：arXiv:2607.00003 和 arXiv:2607.00004' },
    })
    const origReply = baseSession.reply.bind(baseSession)
    const delivered: OutgoingMessage[] = []
    const session = Object.assign(baseSession, {
      async reply(msg: OutgoingMessage) {
        if (typeof msg !== 'string' && msg.keyboard) {
          keyboardAttempts += 1
          return { ok: false, status: 400, code: 50056, error: '不允许发送原生 markdown', raw: {} }
        }
        delivered.push(msg)
        return origReply(msg)
      },
    })

    const cmd = normalizePlugin(plugin).commands.find((c) => c.name === 'link')!
    await cmd.handler({ session, ctx, command: 'link', args: [], argText: '' })
    // 第 1 条触发 50056 后记住降级状态，第 2 条直接发纯文本，总计只尝试 1 次带键盘发送
    expect(keyboardAttempts).toBe(1)
    expect(delivered).toHaveLength(2)
    const idMatch = /\/link sum ([0-9a-f]{12})/.exec(delivered[0] as string)
    expect(idMatch).not.toBeNull()

    const sumSession = await runCommand(plugin, 'link sum', idMatch![1]!, { ctx })
    expect(chatSpy).toHaveBeenCalledTimes(1)
    expect(getMarkdown(sumSession.replies[0])).toContain('引用解析测试通过')
  })

  it('hardens /img/:id cover proxy (no avif/apng, drops content-length when content-encoding set, 403 on UnsafeUrlError, rejects SVG & oversize)', async () => {
    const seenProxyAccepts: string[] = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url === 'https://api.fxtwitter.com/u/status/999') {
        return Response.json({
          code: 200,
          tweet: {
            id: '999',
            text: '推文代理正常',
            author: { name: 'u', screen_name: 'u' },
            media: { photos: [{ url: 'https://pbs.twimg.com/media/cover.png' }] },
          },
        })
      }
      if (url === 'https://api.fxtwitter.com/u/status/998') {
        return Response.json({
          code: 200,
          tweet: {
            id: '998',
            text: '推文代理AVIF',
            author: { name: 'u', screen_name: 'u' },
            media: { photos: [{ url: 'https://pbs.twimg.com/media/photo.avif' }] },
          },
        })
      }
      if (url === 'https://api.fxtwitter.com/u/status/997') {
        return Response.json({
          code: 200,
          tweet: {
            id: '997',
            text: '推文代理超大流',
            author: { name: 'u', screen_name: 'u' },
            media: { photos: [{ url: 'https://pbs.twimg.com/media/huge.png' }] },
          },
        })
      }
      if (url === 'https://api.fxtwitter.com/u/status/996') {
        return Response.json({
          code: 200,
          tweet: {
            id: '996',
            text: '推文代理重定向内网',
            author: { name: 'u', screen_name: 'u' },
            media: { photos: [{ url: 'https://pbs.twimg.com/media/redir-ssrf.png' }] },
          },
        })
      }
      if (url === 'https://api.fxtwitter.com/u/status/995') {
        return Response.json({
          code: 200,
          tweet: {
            id: '995',
            text: '推文代理压缩图',
            author: { name: 'u', screen_name: 'u' },
            media: { photos: [{ url: 'https://pbs.twimg.com/media/gzipped.png' }] },
          },
        })
      }
      if (url.includes('api.github.com/repos/a/b')) {
        return Response.json({ full_name: 'a/b', description: 'Non-proxy cover', owner: { login: 'a' } })
      }
      if (url.startsWith('https://pbs.twimg.com/')) {
        const accept = new Headers(init?.headers).get('accept') ?? ''
        seenProxyAccepts.push(accept)
      }
      if (url === 'https://pbs.twimg.com/media/cover.png') {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': '4' },
        })
      }
      if (url === 'https://pbs.twimg.com/media/gzipped.png') {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': '2', 'content-encoding': 'gzip' },
        })
      }
      if (url === 'https://pbs.twimg.com/media/photo.avif') {
        return new Response(new Uint8Array([0, 0, 0, 1]), {
          status: 200,
          headers: { 'content-type': 'image/avif' },
        })
      }
      if (url === 'https://pbs.twimg.com/media/redir-ssrf.png') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        })
      }
      if (url === 'https://pbs.twimg.com/media/huge.png') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(600))
            controller.enqueue(new Uint8Array(600))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response('not found', { status: 404 })
    })

    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      publicUrl: 'https://bot.example.com',
      config: { ...DEFAULT_CONFIG, github_token: 'ghp_test' },
    })
    await initStore(ctx.db)
    const route = createRoutes(fetchSpy as unknown as typeof fetch, 1000)[0]!

    // 1) 正常推文配图走 /img/:id 返回 200，且 Accept 不含 avif / apng
    const sOk = await runCommand(plugin, 'link', 'https://x.com/u/status/999', { ctx })
    const okId = (sOk.replies[0] as { image: { url: string } }).image.url.split('/').pop()!
    const okRes = await route.handler({ ctx, request: new Request('https://bot.example.com'), params: { id: okId }, authenticated: false })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('content-length')).toBe('4')
    expect((await okRes.arrayBuffer()).byteLength).toBe(4)
    expect(seenProxyAccepts[0]).toBe('image/jpeg,image/png,image/gif,image/webp;q=0.8,*/*;q=0.5')

    // 2) 带 content-encoding 时不得透传可能失配的 content-length
    const sGzip = await runCommand(plugin, 'link', 'https://x.com/u/status/995', { ctx })
    const gzipId = (sGzip.replies[0] as { image: { url: string } }).image.url.split('/').pop()!
    const gzipRes = await route.handler({ ctx, request: new Request('https://bot.example.com'), params: { id: gzipId }, authenticated: false })
    expect(gzipRes.status).toBe(200)
    expect(gzipRes.headers.get('content-length')).toBeNull()

    // 3) 非代理卡片（GitHub）禁止通过 /img/:id 代理（404）
    const sGh = await runCommand(plugin, 'link', 'https://github.com/a/b', { ctx })
    expect(sGh.replies).toHaveLength(2)
    const ghId = (await createLinkCardService(ctx).parseForTool('https://github.com/a/b')).id!
    const ghRes = await route.handler({ ctx, request: new Request('https://bot.example.com'), params: { id: ghId }, authenticated: false })
    expect(ghRes.status).toBe(404)

    // 4) 拒绝 image/avif（415）
    const sAvif = await runCommand(plugin, 'link', 'https://x.com/u/status/998', { ctx })
    const avifId = (sAvif.replies[0] as { image: { url: string } }).image.url.split('/').pop()!
    const avifRes = await route.handler({ ctx, request: new Request('https://bot.example.com'), params: { id: avifId }, authenticated: false })
    expect(avifRes.status).toBe(415)

    // 5) 重定向至私网/HTTP 触发 UnsafeUrlError → 返回 403 并记录 warn 日志
    const warnSpy = vi.spyOn(ctx.logger, 'warn')
    const sSsrf = await runCommand(plugin, 'link', 'https://x.com/u/status/996', { ctx })
    const ssrfId = (sSsrf.replies[0] as { image: { url: string } }).image.url.split('/').pop()!
    const ssrfRes = await route.handler({ ctx, request: new Request('https://bot.example.com'), params: { id: ssrfId }, authenticated: false })
    expect(ssrfRes.status).toBe(403)
    expect(warnSpy).toHaveBeenCalledWith('封面代理失败', expect.objectContaining({ id: ssrfId }))

    // 6) chunked 超大流在读取时被截断报错（上限 1000 字节）
    const sHuge = await runCommand(plugin, 'link', 'https://x.com/u/status/997', { ctx })
    const hugeId = (sHuge.replies[0] as { image: { url: string } }).image.url.split('/').pop()!
    const hugeRes = await route.handler({ ctx, request: new Request('https://bot.example.com'), params: { id: hugeId }, authenticated: false })
    expect(hugeRes.status).toBe(200)
    await expect(hugeRes.arrayBuffer()).rejects.toThrow()
  })

  it('uses short TTL for degraded cards, maps UnsafeUrlError non-retryable, and purges expired rows via cron', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('api.fxtwitter.com/ssrf/status/1')) {
        return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
      }
      if (url.includes('api.github.com')) return new Response('rate limit', { status: 403 })
      return new Response('<html><head><meta property="og:title" content="GitHub - d/e"></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    })
    const ctx = createMockContext(plugin, {
      db: createMemoryD1(),
      config: { ...DEFAULT_CONFIG, github_token: 'ghp_test' },
    })
    await initStore(ctx.db)

    const now = Date.now()
    const svc = createLinkCardService(ctx)
    const parsed = await svc.parseForTool('https://github.com/d/e')
    expect(parsed.ok).toBe(true)
    expect(parsed.degraded).toBe(true)

    const stored = await loadCard(ctx.db, parsed.id!, now)
    expect(stored!.expiresAt - stored!.updatedAt).toBeLessThanOrEqual(15 * 60_000 + 5_000)

    // 验证 UnsafeUrlError 在 tools.parse.mapOutput 中被映射为 unsafe_url 且不可重试
    const unsafeOut = await svc.parseForTool('https://x.com/ssrf/status/1')
    expect(unsafeOut.ok).toBe(false)
    expect(unsafeOut.errorCode).toBe('unsafe_url')
    const mapped = plugin.tools!.parse!.mapOutput!(unsafeOut)
    expect(mapped).toMatchObject({
      status: 'failed',
      error: { code: 'unsafe_url', retryable: false },
    })

    const purged = await purgeExpiredRecords(ctx.db, now + 20 * 60_000)
    expect(purged.cards).toBe(1)
  })

  it('tunes thinking models for fast summaries, retries on bad_request, and reports length exhaustion clearly', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          `<feed><entry><title>Thinking Test Paper</title><summary>Abstract for thinking test.</summary><published>2026-08-01T00:00:00Z</published><author><name>Alice</name></author></entry></feed>`,
          { status: 200 },
        ),
    )

    // 1) Workers AI qwen3：自动带 chat_template_kwargs.enable_thinking=false；若上游 400 拒绝则自动回退重试并抬高 max_tokens
    let callCount = 0
    const qwenChat = vi.fn<LLMService['chat']>(async (req) => {
      callCount += 1
      if (callCount === 1) {
        expect(req.extra_body).toEqual({ chat_template_kwargs: { enable_thinking: false } })
        throw Object.assign(new Error('unknown field chat_template_kwargs'), { code: 'bad_request' })
      }
      expect(req.extra_body).toBeUndefined()
      expect(req.max_tokens).toBeGreaterThanOrEqual(1500)
      return {
        text: '- 回退重试总结成功',
        alias: 'qwen3',
        provider: 'workers-ai',
        model: '@cf/qwen/qwen3.8-27b',
        latency_ms: 800,
      }
    })
    const qwenLlm: LLMService = {
      resolve: async () => ({
        alias: 'qwen3',
        provider: 'workers-ai',
        model: '@cf/qwen/qwen3.8-27b',
        source: 'workers-ai',
        capabilities: ['text', 'reasoning'],
      }),
      chat: qwenChat,
    }
    const ctx1 = createMockContext(plugin, {
      db: createMemoryD1(),
      services: { llm: qwenLlm },
      config: { ...DEFAULT_CONFIG, summary_max_tokens: 500, summary_cooldown_seconds: 0 },
    })
    await initStore(ctx1.db)

    const s1 = await runCommand(plugin, 'link', 'https://arxiv.org/abs/2608.00001', { ctx: ctx1 })
    const cardId1 = findButton(s1.replies[0], SUMMARY_BUTTON_ID)!.action.data!
    const b1 = await runButton(plugin, SUMMARY_BUTTON_ID, cardId1, { ctx: ctx1 })
    expect(qwenChat).toHaveBeenCalledTimes(2)
    expect(getMarkdown(b1.session.replies[0])).toContain('回退重试总结成功')

    // 2) Gemini 3.x：自动传 reasoning_effort: 'minimal'；当思考仍耗尽 max_tokens 且返回空文本时给出明确提示
    const geminiChat = vi.fn<LLMService['chat']>(async (req) => {
      expect(req.reasoning_effort).toBe('minimal')
      return {
        text: '',
        reasoning: 'long thinking...',
        finish_reason: 'length',
        alias: 'gem3',
        provider: 'gemini',
        model: 'gemini-3.8-flash-high',
        latency_ms: 900,
      }
    })
    const ctx2 = createMockContext(plugin, {
      db: createMemoryD1(),
      services: {
        llm: {
          resolve: async () => ({
            alias: 'gem3',
            provider: 'gemini',
            model: 'gemini-3.8-flash-high',
            source: 'provider',
            capabilities: ['text', 'reasoning'],
            reasoning_effort: 'high',
          }),
          chat: geminiChat,
        },
      },
      config: { ...DEFAULT_CONFIG, summary_cooldown_seconds: 0 },
    })
    await initStore(ctx2.db)

    const s2 = await runCommand(plugin, 'link', 'https://arxiv.org/abs/2608.00002', { ctx: ctx2 })
    const cardId2 = findButton(s2.replies[0], SUMMARY_BUTTON_ID)!.action.data!
    const b2 = await runButton(plugin, SUMMARY_BUTTON_ID, cardId2, { ctx: ctx2 })
    expect(b2.session.replies[0]).toContain('思考阶段耗尽了输出配额')
  })
})
