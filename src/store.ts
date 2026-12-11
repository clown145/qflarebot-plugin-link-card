import type { PluginDB } from '@qqbot/sdk'
import type { SiteKind } from './config.js'
import type { ParsedLinkData } from './parsers/types.js'
import { isValidCardId } from './url-safety.js'

/**
 * D1 表结构：两张表均采用 WITHOUT ROWID 且不建额外二级索引，
 * 每次插入/更新严格只计 1 行写入，最大程度节省 Cloudflare D1 免费版 10 万行/天预算。
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS {cards} (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  data_json TEXT NOT NULL,
  summary TEXT,
  summary_meta TEXT,
  summarizing_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS {cooldowns} (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
`

export interface SummaryMeta {
  alias: string
  model: string
  generatedAt: number
}

export interface StoredCard {
  id: string
  site: SiteKind
  canonicalUrl: string
  data: ParsedLinkData
  summary: string | null
  summaryMeta: SummaryMeta | null
  summarizingUntil: number
  updatedAt: number
  expiresAt: number
}

interface CardRow {
  id: string
  site: SiteKind
  canonical_url: string
  data_json: string
  summary: string | null
  summary_meta: string | null
  summarizing_until: number
  updated_at: number
  expires_at: number
}

export async function initStore(db: PluginDB): Promise<void> {
  await db.exec(SCHEMA_SQL)
}

export async function loadCard(db: PluginDB, id: string, now = Date.now()): Promise<StoredCard | null> {
  if (!isValidCardId(id)) return null
  const row = await db.first<CardRow>(
    'SELECT id, site, canonical_url, data_json, summary, summary_meta, summarizing_until, updated_at, expires_at FROM {cards} WHERE id = ?',
    id,
  )
  if (!row || row.expires_at <= now) return null
  try {
    const data = JSON.parse(row.data_json) as ParsedLinkData
    const summaryMeta = row.summary_meta ? (JSON.parse(row.summary_meta) as SummaryMeta) : null
    return {
      id: row.id,
      site: row.site,
      canonicalUrl: row.canonical_url,
      data,
      summary: row.summary,
      summaryMeta,
      summarizingUntil: row.summarizing_until,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    }
  } catch {
    return null
  }
}

/**
 * 写入或刷新卡片元信息。
 * 若冲突行尚未过期，保留其已生成的 summary / summary_meta / summarizing_until，
 * 防止并发解析覆盖正在进行中的总结锁或已缓存的 AI 总结。
 */
export async function saveCardData(
  db: PluginDB,
  id: string,
  data: ParsedLinkData,
  ttlMs: number,
  now = Date.now(),
): Promise<StoredCard> {
  const safeTtl = Math.max(60_000, ttlMs)
  const expiresAt = now + safeTtl
  await db.run(
    'INSERT INTO {cards} (id, site, canonical_url, data_json, summary, summary_meta, summarizing_until, updated_at, expires_at) VALUES (?, ?, ?, ?, NULL, NULL, 0, ?, ?) ON CONFLICT(id) DO UPDATE SET site = excluded.site, canonical_url = excluded.canonical_url, data_json = excluded.data_json, summary = CASE WHEN expires_at > excluded.updated_at THEN summary ELSE NULL END, summary_meta = CASE WHEN expires_at > excluded.updated_at THEN summary_meta ELSE NULL END, summarizing_until = CASE WHEN expires_at > excluded.updated_at THEN summarizing_until ELSE 0 END, updated_at = excluded.updated_at, expires_at = CASE WHEN expires_at > excluded.expires_at THEN expires_at ELSE excluded.expires_at END',
    id,
    data.site,
    data.canonicalUrl,
    JSON.stringify(data),
    now,
    expiresAt,
  )
  // 回读合并后的真实行，确保冲突更新保留的 summary / summaryMeta / summarizingUntil / expiresAt 准确返回给调用方
  const saved = await loadCard(db, id, now)
  if (saved) return saved
  return {
    id,
    site: data.site,
    canonicalUrl: data.canonicalUrl,
    data,
    summary: null,
    summaryMeta: null,
    summarizingUntil: 0,
    updatedAt: now,
    expiresAt,
  }
}

/**
 * 原子抢占 AI 总结并发锁（要求卡片未过期、尚未生成总结且当前无有效持锁者）。
 * 成功时返回持锁令牌（lockUntil 时间戳），供 releaseSummaryLock 精确匹配释放；失败返回 null。
 */
export async function acquireSummaryLock(
  db: PluginDB,
  id: string,
  lockDurationMs = 30_000,
  now = Date.now(),
): Promise<number | null> {
  if (!isValidCardId(id)) return null
  const lockToken = now + Math.max(5_000, lockDurationMs)
  const res = await db.run(
    'UPDATE {cards} SET summarizing_until = ? WHERE id = ? AND expires_at > ? AND summary IS NULL AND summarizing_until <= ?',
    lockToken,
    id,
    now,
    now,
  )
  return res.changes > 0 ? lockToken : null
}

/** 仅当锁令牌匹配时释放锁，避免旧请求超时退出误删后续新持锁者的锁。 */
export async function releaseSummaryLock(db: PluginDB, id: string, lockToken: number): Promise<void> {
  if (!isValidCardId(id)) return
  await db.run('UPDATE {cards} SET summarizing_until = 0 WHERE id = ? AND summarizing_until = ?', id, lockToken)
}

export async function saveCardSummary(
  db: PluginDB,
  id: string,
  summary: string,
  meta: SummaryMeta,
  minExpiresAt: number,
  now = Date.now(),
): Promise<void> {
  await db.run(
    'UPDATE {cards} SET summary = ?, summary_meta = ?, summarizing_until = 0, updated_at = ?, expires_at = CASE WHEN expires_at > ? THEN expires_at ELSE ? END WHERE id = ?',
    summary,
    JSON.stringify(meta),
    now,
    minExpiresAt,
    minExpiresAt,
    id,
  )
}

export async function isCooldownActive(db: PluginDB, key: string, now = Date.now()): Promise<boolean> {
  const row = await db.first<{ expires_at: number }>('SELECT expires_at FROM {cooldowns} WHERE id = ?', key)
  return row !== null && row.expires_at > now
}

export async function setCooldown(db: PluginDB, key: string, ttlMs: number, now = Date.now()): Promise<void> {
  if (ttlMs <= 0) return
  const expiresAt = now + ttlMs
  await db.run(
    'INSERT INTO {cooldowns} (id, expires_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET expires_at = excluded.expires_at',
    key,
    expiresAt,
  )
}

/** 由低频定时任务调用，清理已过期卡片缓存与冷却记录。 */
export async function purgeExpiredRecords(db: PluginDB, now = Date.now()): Promise<{ cards: number; cooldowns: number }> {
  const cardsRes = await db.run('DELETE FROM {cards} WHERE expires_at <= ?', now)
  const cdRes = await db.run('DELETE FROM {cooldowns} WHERE expires_at <= ?', now)
  return { cards: cardsRes.changes, cooldowns: cdRes.changes }
}
