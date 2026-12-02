/**
 * WorkBuddy 连接器目录（`src/providers/workbuddy/connector-catalog.ts`）。
 *
 * 上游事实（`docs/connector-market.md` §5.1 实测）：
 *   - 目录端点只认 `start` 游标，`page_size` 硬上限 20，全量 1200 条 = 60 页；
 *   - 单页一次 POST，带 Bearer；
 *   - 条目本身**不含**真实 serverName / url——那两样在官方插件包内（`connector-plugins.ts`）。
 *
 * 因此本模块只做三件事，一件都不多：
 *   1. 把目录页拉下来、去重、缓存（内存 + 落盘，带 TTL）；
 *   2. 单次刷新有**双重上限**（页数 + 墙钟），到点就停并如实标 `partial`；
 *   3. 列表阶段**绝不**解插件包——解包是连接时才需要的一次操作，放进列表会让
 *      1200 条目录变成 2400 次 Range 请求。
 *
 * 「部分目录」必须显式：`partial: true` + `total`（上游报的总数）与 `loaded`（本地已有）。
 * 把 partial 藏起来、让 UI 以为 20 条就是全部，是比报错更坏的失败形态。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { messageOf, renameWithRetry } from '../../core/util.js'
import type { LoggerLike, PlainObject } from '../../types/common.js'
import type { PortalBuddyConnector, PortalListConnectorsOptions } from './portal.js'

/** 目录缓存文件名（落在 provider 的 cache 目录）。 */
export const CATALOG_FILENAME = 'connector-catalog.json'

/** 一次刷新的默认上限：页数 60 覆盖 1200 条，墙钟 8s 覆盖慢网。 */
const DEFAULT_MAX_PAGES = 60
const DEFAULT_BUDGET_MS = 8000
const DEFAULT_TTL_MS = 10 * 60 * 1000
const MAX_ITEMS = 4000

export interface CatalogEntry {
  id: string
  name?: string
  vendor?: string | null
  category?: string | null
  tags?: string[]
  summary?: string
  icon?: string | null
  authType?: string | null
  authMode?: string | null
  version?: string | null
  homepage?: string | null
  tools?: number
  connected?: boolean
  pluginDir?: string | null
  pluginSha256?: string | null
  pluginSize?: number
  serverConnectorName?: string | null
  platform?: string | null
  lifecycleStatus?: string | null
  minWorkbuddyVersion?: string | null
  examplesZh?: string[]
  examplesEn?: string[]
  source?: string
}

export interface CatalogPageResponse {
  total?: number
  items?: Array<PortalBuddyConnector | CatalogEntry>
  nextCursor?: number | null
}

export interface ConnectorCatalogPortalLike {
  listBuddyConnectors?: (options?: PortalListConnectorsOptions) => Promise<CatalogPageResponse>
}

export interface ConnectorCatalogOptions {
  portal?: ConnectorCatalogPortalLike
  cacheDir?: string
  ttlMs?: number
  maxPages?: number
  budgetMs?: number
  logger?: LoggerLike
  nowMs?: () => number
}

export interface CatalogSnapshot {
  at: number
  items: CatalogEntry[]
  total: number
  cursor: number
  partial: boolean
  etag: string | null
}

export interface CatalogRefreshFailure {
  ok: false
  code: string
  message: string
}

export type CatalogStopReason = 'exhausted' | 'max-pages' | 'deadline' | 'page-failed' | 'max-items'

export interface CatalogRefreshSuccess {
  ok: true
  snapshot: CatalogSnapshot
  pages: number
  reason: CatalogStopReason
  elapsedMs: number
}

export type CatalogRefreshResult = CatalogRefreshSuccess | CatalogRefreshFailure

export interface CatalogEnsureSuccess {
  ok: true
  snapshot: CatalogSnapshot
  cached: boolean
  pages?: number
  reason?: CatalogStopReason
}

export type CatalogEnsureResult = CatalogEnsureSuccess | CatalogRefreshFailure

export interface CatalogListParams {
  refresh?: boolean
  query?: unknown
  page?: unknown
  pageSize?: unknown
}

export interface CatalogListSuccess {
  ok: true
  items: CatalogEntry[]
  total: number
  loaded: number
  partial: boolean
  page: number
  pageSize: number
  cached: boolean
  at: number
}

export type CatalogListResult = CatalogListSuccess | CatalogRefreshFailure

export type CatalogDescribeResult =
  | {
      available: true
      total: number
      loaded: number
      partial: boolean
      at: number
      stale: boolean
    }
  | {
      available: false
      code: string
      reason: string
    }

export interface ConnectorCatalog {
  ensure: (params?: { refresh?: boolean; query?: unknown }) => Promise<CatalogEnsureResult>
  refresh: (params?: { query?: unknown }) => Promise<CatalogRefreshResult>
  list: (params?: CatalogListParams) => Promise<CatalogListResult>
  get: (id: unknown) => Promise<CatalogEntry | undefined>
  describe: () => Promise<CatalogDescribeResult>
  reset: () => void
  readonly cacheFile: string | undefined
  readonly ttlMs: number
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

/**
 * 建目录读取器。
 */
export function createConnectorCatalog(options: ConnectorCatalogOptions = {}): ConnectorCatalog {
  const portal = options.portal
  const cacheDir = options.cacheDir
  const ttlMs = Number(options.ttlMs ?? DEFAULT_TTL_MS) || DEFAULT_TTL_MS
  const maxPages = Math.max(1, Number(options.maxPages ?? DEFAULT_MAX_PAGES) || DEFAULT_MAX_PAGES)
  const budgetMs = Math.max(1, Number(options.budgetMs ?? DEFAULT_BUDGET_MS) || DEFAULT_BUDGET_MS)
  const logger = options.logger
  const nowMs = options.nowMs ?? (() => Date.now())
  const cacheFile = cacheDir === undefined ? undefined : path.join(cacheDir, CATALOG_FILENAME)

  /** `{at, items[], total, cursor, partial, etag}`；items 是归一后的目录条目。 */
  let state: CatalogSnapshot | undefined
  let inflight: Promise<CatalogEnsureResult> | undefined

  function isFresh(snapshot: CatalogSnapshot | undefined): snapshot is CatalogSnapshot {
    return snapshot !== undefined && nowMs() - snapshot.at < ttlMs
  }

  async function readCacheFile(): Promise<CatalogSnapshot | undefined> {
    if (cacheFile === undefined) return undefined
    try {
      const raw: unknown = JSON.parse(await fs.readFile(cacheFile, 'utf8'))
      if (raw === null || typeof raw !== 'object') return undefined
      const parsed = raw as PlainObject
      if (Number(parsed.version) !== 1) return undefined
      if (Array.isArray(parsed.items) !== true) return undefined
      return {
        at: Number(parsed.at ?? 0) || 0,
        items: parsed.items as CatalogEntry[],
        total: Number(parsed.total ?? 0) || 0,
        cursor: Number(parsed.cursor ?? 0) || 0,
        partial: parsed.partial === true,
        etag: typeof parsed.etag === 'string' ? parsed.etag : null,
      }
    } catch {
      return undefined
    }
  }

  async function writeCacheFile(snapshot: CatalogSnapshot): Promise<void> {
    if (cacheFile === undefined || cacheDir === undefined) return
    try {
      await fs.mkdir(cacheDir, { recursive: true })
      const body = JSON.stringify({
        version: 1,
        at: snapshot.at,
        total: snapshot.total,
        cursor: snapshot.cursor,
        partial: snapshot.partial,
        etag: snapshot.etag,
        items: snapshot.items,
      })
      const tmp = `${cacheFile}.${process.pid}.tmp`
      await fs.writeFile(tmp, body, 'utf8')
      await renameWithRetry(tmp, cacheFile)
    } catch (error) {
      // 目录可重建；写不进去只影响下次启动多一次网络请求。
      logger?.warn?.('bazaar: could not persist connector catalog: %s', String(error))
    }
  }

  /**
   * 刷新目录。
   *
   * 从 `start` 续拉，直到上游没有下一页、页数到顶、或墙钟超时；三种停止原因都能
   * 从返回的 `partial` / `pages` / `reason` 里读出来，不打哑谜。
   */
  async function refresh(params: { query?: unknown } = {}): Promise<CatalogRefreshResult> {
    if (portal === undefined || typeof portal.listBuddyConnectors !== 'function') {
      return {
        ok: false,
        code: 'BAZAAR_CONNECTOR_CATALOG_UNAVAILABLE',
        message: '连接器目录需要在线门户',
      }
    }
    const query = typeof params.query === 'string' ? params.query.trim() : ''
    const seen = new Set<string>()
    const items: CatalogEntry[] = []
    const startedAt = nowMs()
    let cursor = 0
    let pages = 0
    let total = 0
    let partial = false
    let reason: CatalogStopReason = 'exhausted'
    for (;;) {
      if (pages >= maxPages) {
        partial = true
        reason = 'max-pages'
        break
      }
      if (nowMs() - startedAt >= budgetMs) {
        partial = true
        reason = 'deadline'
        break
      }
      pages += 1
      let page: CatalogPageResponse
      try {
        page = await portal.listBuddyConnectors({ cursor, query, pageSize: 20 })
      } catch (error) {
        // 第一页就失败：如实报错（未登录 / 网络）。已经拉到东西的话保留部分结果，
        // 但把原因写进 reason——静默截断会让「20 条」被当成「只有 20 条」。
        if (items.length === 0) {
          return {
            ok: false,
            code: errorCodeOf(error) ?? 'BAZAAR_MARKET_UNAVAILABLE',
            message: messageOf(error),
          }
        }
        partial = true
        reason = 'page-failed'
        break
      }
      total = Math.max(total, Number(page?.total ?? 0) || 0)
      const pageItems = Array.isArray(page?.items) ? page.items : []
      for (const item of pageItems) {
        const key = String(item?.id ?? '')
        if (key === '' || seen.has(key)) continue
        seen.add(key)
        items.push(item)
        if (items.length >= MAX_ITEMS) break
      }
      if (items.length >= MAX_ITEMS) {
        partial = true
        reason = 'max-items'
        break
      }
      const next = page?.nextCursor
      if (next === null || next === undefined || Number(next) <= cursor) break
      cursor = Number(next)
    }
    // 目录搜索是「按关键词取一页」，天然不全，但它不是分页截断，不标 partial。
    const snapshot: CatalogSnapshot = {
      at: nowMs(),
      items,
      total: Math.max(total, items.length),
      cursor,
      partial: query === '' ? partial : false,
      etag: null,
    }
    return { ok: true, snapshot, pages, reason, elapsedMs: nowMs() - startedAt }
  }

  /** 取目录：内存 → 落盘（未过期）→ 刷新。并发调用合并成一次刷新。 */
  async function ensure(
    params: { refresh?: boolean; query?: unknown } = {},
  ): Promise<CatalogEnsureResult> {
    const force = params.refresh === true
    if (force !== true && isFresh(state)) return { ok: true, snapshot: state, cached: true }
    if (force !== true && state === undefined) {
      const cached = await readCacheFile()
      if (isFresh(cached)) {
        state = cached
        return { ok: true, snapshot: state, cached: true }
      }
    }
    if (inflight !== undefined) return inflight
    const task: Promise<CatalogEnsureResult> = (async (): Promise<CatalogEnsureResult> => {
      const result = await refresh(params)
      if (result.ok === false) return result
      state = result.snapshot
      await writeCacheFile(state)
      return {
        ok: true,
        snapshot: state,
        cached: false,
        pages: result.pages,
        reason: result.reason,
      }
    })().finally(() => {
      inflight = undefined
    })
    inflight = task
    return task
  }

  /**
   * 列表投影：只做本地筛选与分页，不发请求、不解插件包。
   *
   * `total`/`loaded`/`partial` 三个字段必须一起给：只给 items 的调用方无法区分
   * 「目录就 20 条」与「只拉到 20 条」。
   */
  async function list(params: CatalogListParams = {}): Promise<CatalogListResult> {
    const result = await ensure(params)
    if (result.ok === false) return result
    const snapshot = result.snapshot
    const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : ''
    const filtered =
      query === ''
        ? snapshot.items
        : snapshot.items.filter((item) => {
            const text = [item.id, item.name, item.vendor, item.summary, item.category]
              .concat(Array.isArray(item.tags) ? item.tags : [])
              .filter((value): value is string => typeof value === 'string')
              .join(' ')
              .toLowerCase()
            return text.includes(query)
          })
    const page = Math.max(1, Number(params.page ?? 1) || 1)
    const pageSize = Math.max(1, Math.min(Number(params.pageSize ?? 24) || 24, 200))
    const start = (page - 1) * pageSize
    return {
      ok: true,
      items: filtered.slice(start, start + pageSize),
      total: query === '' ? snapshot.total : filtered.length,
      loaded: snapshot.items.length,
      partial: snapshot.partial === true,
      page,
      pageSize,
      cached: result.cached === true,
      at: snapshot.at,
    }
  }

  /** 按 id 取一条目录条目（不看缓存新鲜度：条目本身变化极慢）。 */
  async function get(id: unknown): Promise<CatalogEntry | undefined> {
    const key = String(id ?? '').trim()
    if (key === '') return undefined
    const result = await ensure()
    if (result.ok === false) return undefined
    return result.snapshot.items.find((item) => item.id === key || item.name === key)
  }

  /** 状态展示与测试：目录够不够新、覆盖多少条。 */
  async function describe(): Promise<CatalogDescribeResult> {
    const result = await ensure()
    if (result.ok === false) {
      return { available: false, code: result.code, reason: result.message }
    }
    const snapshot = result.snapshot
    return {
      available: true,
      total: snapshot.total,
      loaded: snapshot.items.length,
      partial: snapshot.partial === true,
      at: snapshot.at,
      stale: nowMs() - snapshot.at >= ttlMs,
    }
  }

  function reset(): void {
    state = undefined
    inflight = undefined
  }

  return { ensure, refresh, list, get, describe, reset, cacheFile, ttlMs }
}
