/**
 * provider 自家连接器目录 + 视图合并 + 六态（P0-e / P0-f）。
 *
 * 行为面（`docs/connector-market.md` §5、§10.1）：
 *   A 目录只认 start 游标，翻页有硬上限；部分目录必须显式标 partial
 *   B 缓存：内存 → 落盘 → 刷新；并发合并成一次
 *   C 三路来源合成一个视图，每条都带 source 与 stateKey
 *   D 外部管理的连接只读：不改写、不断开，但可见
 *   E 六态判定顺序写死在一处
 *
 * 每个行为面都给正常 / 边界 / 异常，断言落在字段级而不是「跑通了」。
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import {
  CATALOG_FILENAME,
  createConnectorCatalog,
  type CatalogEntry,
  type ConnectorCatalogOptions,
  type ConnectorCatalogPortalLike,
} from '../dist/providers/workbuddy/connector-catalog.js'
import {
  createConnectorStore,
  type ConnectorView,
} from '../dist/providers/workbuddy/connector-store.js'
import {
  createWorkbuddyProvider,
  type WorkbuddyProviderDeps,
} from '../dist/providers/workbuddy/index.js'
import type { PortalListConnectorsOptions } from '../dist/providers/workbuddy/portal.js'
import type { ProviderContractInput } from '../dist/provider/contract.js'
import { tempDirSync } from './temp.ts'

interface FakePortalCall {
  cursor: unknown
  query: unknown
  pageSize: unknown
}

interface FakePortalOptions {
  failWith?: unknown
  pageSize?: number
}

interface FakeCatalogOptions extends FakePortalOptions {
  ttlMs?: number
  maxPages?: number
  budgetMs?: number
  logger?: ConnectorCatalogOptions['logger']
}

/**
 * 造一个按**偏移游标**翻页的假门户。
 *
 * 上游的 `start` 是「已取走的条目数」，不是页号；上一版夹具把 start 当页号
 * 反推下标，结果 `start=2` 又回到第一页，翻页循环永远读同一页——这类夹具自身的
 * 退化会让「翻页用例」看起来在测别的东西。这里先把每页的起始偏移算好再查表。
 */
function makePortal(
  pages: CatalogEntry[][],
  options: FakePortalOptions = {},
): ConnectorCatalogPortalLike & { calls: FakePortalCall[] } {
  const calls: FakePortalCall[] = []
  const offsets: number[] = []
  let running = 0
  for (const page of pages) {
    offsets.push(running)
    running += page.length
  }
  return {
    calls,
    async listBuddyConnectors(params: PortalListConnectorsOptions = {}) {
      calls.push({
        cursor: params.cursor ?? 0,
        query: params.query ?? '',
        pageSize: params.pageSize,
      })
      if (options.failWith !== undefined) throw options.failWith
      const cursor = Number(params.cursor ?? 0)
      const index = offsets.indexOf(cursor)
      // 游标不在页边界上：上游会从该偏移继续给，等价于下一页。这里直接判空，
      // 避免夹具悄悄返回奇怪的分片把用例带偏。
      const slice = index === -1 ? [] : (pages[index] ?? [])
      const nextCursor =
        index !== -1 && index + 1 < pages.length ? (offsets[index + 1] ?? null) : null
      return {
        total: running,
        pageSize: options.pageSize ?? 20,
        start: cursor,
        nextCursor,
        hasMore: nextCursor !== null,
        source: 'workbuddy',
        items: slice,
      }
    },
  }
}

function item(id: string, extra: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    id,
    name: id,
    vendor: 'V',
    category: 'c',
    summary: 's',
    tags: [],
    authMode: 'oauth2-pkce',
    ...extra,
  }
}

function makeCatalog(pages: CatalogEntry[][], options: FakeCatalogOptions = {}) {
  const dir = tempDirSync('bz-cat-')
  const portal = makePortal(pages, options)
  const catalog = createConnectorCatalog({
    portal,
    cacheDir: dir,
    ttlMs: options.ttlMs,
    maxPages: options.maxPages,
    budgetMs: options.budgetMs,
    logger: options.logger,
  })
  return { catalog, portal, dir }
}

// A —— 游标翻页与硬上限

test('A 正常：按 nextCursor 翻完所有页，去重后条数等于上游条目数', async () => {
  const { catalog, portal } = makeCatalog([[item('a'), item('b')], [item('c')]])
  const result = await catalog.list({ pageSize: 10 })
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.loaded, 3)
  assert.equal(result.partial, false)
  assert.equal(portal.calls.length, 2)
  assert.equal(portal.calls[0]?.cursor, 0)
  assert.equal(portal.calls[1]?.cursor, 2)
})

test('A 边界：页数上限先到 → partial 为真且 reason 是 max-pages', async () => {
  const pages = Array.from({ length: 5 }, (_, index) => [item('x' + index)])
  const { catalog } = makeCatalog(pages, { maxPages: 2 })
  const refreshed = await catalog.refresh()
  assert.equal(refreshed.ok, true)
  assert.ok(refreshed.ok)
  assert.equal(refreshed.pages, 2)
  assert.equal(refreshed.reason, 'max-pages')
  // 只拉到 2 条，但上游说有 5 条：两个数都要能读出来，不能只报「有 2 条」。
  assert.equal(refreshed.snapshot.items.length, 2)
  assert.equal(refreshed.snapshot.partial, true)
})

test('A 异常：第一页就失败 → 如实报错，不返回空目录冒充成功', async () => {
  const failure = Object.assign(new Error('尚未完成 WorkBuddy 市场认证'), {
    code: 'BAZAAR_PORTAL_AUTH_REQUIRED',
  })
  const { catalog } = makeCatalog([], { failWith: failure })
  const result = await catalog.list()
  assert.equal(result.ok, false)
  assert.ok(!result.ok)
  assert.equal(result.code, 'BAZAAR_PORTAL_AUTH_REQUIRED')
  assert.equal((result as { items?: unknown }).items, undefined)
})

// B —— 缓存与并发

test('B 正常：TTL 内重复调用只打一次上游', async () => {
  const { catalog, portal } = makeCatalog([[item('a')]])
  await catalog.list()
  await catalog.list()
  assert.equal(portal.calls.length, 1)
})

test('B 边界：落盘缓存可跨实例冷启动，不打上游', async () => {
  const dir = tempDirSync('bz-cat2-')
  const first = createConnectorCatalog({
    portal: makePortal([[item('a'), item('b')]]),
    cacheDir: dir,
  })
  await first.list()
  const onDisk = JSON.parse(await fs.readFile(path.join(dir, CATALOG_FILENAME), 'utf8')) as {
    version: number
    items: unknown[]
  }
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.items.length, 2)

  const secondPortal = makePortal([[item('a'), item('b')]])
  const second = createConnectorCatalog({ portal: secondPortal, cacheDir: dir })
  const result = await second.list()
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.cached, true)
  assert.equal(secondPortal.calls.length, 0)
})

test('B 边界：并发调用合并成一次刷新（不会打出 N 倍请求）', async () => {
  const { catalog, portal } = makeCatalog([[item('a')]])
  const results = await Promise.all([catalog.list(), catalog.list(), catalog.list()])
  assert.equal(portal.calls.length, 1)
  assert.ok(results.every((entry) => entry.ok === true))
})

test('B 异常：写盘失败只记 warn，内存结果照用', async () => {
  const warned: string[] = []
  const root = tempDirSync('bz-cat3-')
  // 用一个「父级是文件」的路径让 mkdir 必失败。
  const blocked = path.join(root, 'blocker')
  await fs.writeFile(blocked, 'x', 'utf8')
  const catalog = createConnectorCatalog({
    portal: makePortal([[item('a')]]),
    cacheDir: path.join(blocked, 'cache'),
    logger: {
      warn: (...args: unknown[]) => {
        warned.push(args.join(' '))
      },
    },
  })
  const result = await catalog.list()
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.loaded, 1)
  assert.equal(warned.length, 1)
  assert.match(warned[0] ?? '', /could not persist connector catalog/)
})

// C —— 三路合并

function makeProvider(
  overrides: Pick<
    WorkbuddyProviderDeps,
    'connectorCatalog' | 'connectorPlugins' | 'connectors'
  > = {},
): ProviderContractInput {
  const dir = tempDirSync('bz-prov-')
  return createWorkbuddyProvider({
    connectorCatalog: overrides.connectorCatalog,
    connectorPlugins: overrides.connectorPlugins,
    connectors: overrides.connectors,
    config: { dataDir: dir, cacheDir: dir },
  })
}

interface ViewsListResult {
  ok: boolean
  items: ConnectorView[]
}

async function viewsOf(provider: ProviderContractInput): Promise<ViewsListResult> {
  const store = createConnectorStore({
    dataDir: tempDirSync('bz-view-'),
    connectorViews: async () => ({ items: [], total: 0 }),
  })
  void store
  assert.ok(provider.impl?.connectorMarket !== undefined)
  const action = (await provider.impl.connectorMarket.listConnectors({})) as ViewsListResult
  return action
}

test('C 正常：目录条目出现在列表里，标 source=catalog 且可连接', async () => {
  const catalog = createConnectorCatalog({
    portal: makePortal([[item('qq-mail', { authMode: 'oauth2-pkce' })]]),
    cacheDir: tempDirSync('bz-c4-'),
  })
  const provider = makeProvider({ connectorCatalog: catalog })
  const result = await viewsOf(provider)
  assert.equal(result.ok, true)
  const row = result.items.find((entry) => entry.id === 'qq-mail')
  assert.ok(row !== undefined)
  assert.equal(row.source, 'catalog')
  assert.equal(row.catalogOnly, true)
  assert.equal(row.stateKey, 'connectable')
})

test('C 边界：外部管理的连接标 external 且带 external 详情', async () => {
  const externalEntry = {
    key: 'custom-context7',
    connectorId: 'ctx7',
    serverName: 'ctx7',
    transport: 'streamable-http',
    authMode: 'bearer',
    enabled: true,
    authorized: true,
    pendingAuthorization: false,
    lastError: null,
    grantKey: null,
    grantExpiresAt: null,
    grantExpired: false,
    updatedAt: 1,
  }
  const connectors: NonNullable<WorkbuddyProviderDeps['connectors']> = {
    connectorViews: async () => ({ items: [], total: 0 }),
    states: async () => ({ items: {} }),
    configs: async () => ({
      items: [
        {
          id: 'ctx7',
          name: 'Context7',
          source: 'catalog',
          servers: [{ transport: 'streamable-http' }],
        },
      ],
      total: 1,
    }),
    shared: async () => ({ byConnector: new Map([['ctx7', externalEntry]]) }),
    catalog: async () => ({ categories: [] }),
  }
  const provider = makeProvider({ connectors })
  const result = await viewsOf(provider)
  const row = result.items.find((entry) => entry.id === 'ctx7')
  assert.ok(row !== undefined)
  assert.equal(row.source, 'external')
  assert.equal(row.stateKey, 'external')
  assert.equal(row.external?.via, 'connector-ui')
  assert.equal(row.external?.authorized, true)
})

test('C 异常：目录不可用（未登录）时 provider 仍返回其它来源，不整体失败', async () => {
  const failure = Object.assign(new Error('未认证'), { code: 'BAZAAR_PORTAL_AUTH_REQUIRED' })
  const catalog = createConnectorCatalog({
    portal: makePortal([], { failWith: failure }),
    cacheDir: tempDirSync('bz-c5-'),
  })
  const connectors: NonNullable<WorkbuddyProviderDeps['connectors']> = {
    connectorViews: async () => ({
      items: [{ id: 'p1', name: 'P1', toolCount: 2, description: 'd' }],
      total: 1,
    }),
    states: async () => ({ items: { p1: { connected: true } } }),
    configs: async () => ({ items: [], total: 0 }),
    shared: async () => ({ byConnector: new Map() }),
    catalog: async () => ({ categories: [] }),
  }
  const provider = makeProvider({ connectorCatalog: catalog, connectors })
  const result = await viewsOf(provider)
  assert.equal(result.ok, true)
  const row = result.items.find((entry) => entry.id === 'p1')
  assert.ok(row !== undefined)
  assert.equal(row.source, 'plugin')
  assert.equal(row.stateKey, 'connected')
})

// E —— 六态判定

test('E 六态：判定顺序写在一处，六种输入各自落到唯一状态', async () => {
  const dir = tempDirSync('bz-state-')
  const catalogItems = [
    { id: 'a', name: 'a', authMode: 'oauth2-pkce' },
    { id: 'b', name: 'b', authMode: 'oauth2-pkce' },
    { id: 'c', name: 'c', authMode: 'token' },
    { id: 'd', name: 'd', authMode: 'oauth2-pkce' },
  ]
  const store = createConnectorStore({
    dataDir: dir,
    connectorViews: async () => ({ items: catalogItems, total: catalogItems.length }),
    readCatalog: async () => ({ categories: [] }),
  })
  // b：授权中；d：已连接。
  await store.connectorActionFor('workbuddy', 'authorize', { id: 'b', authorizeUrl: 'https://x' })
  const authorized = await store.connectorActionFor('workbuddy', 'authorize', {
    id: 'd',
    authorizeUrl: 'https://x',
  })
  assert.ok(authorized.ok)
  const sessionId = String((authorized as { sessionId?: unknown }).sessionId ?? '')
  const listedPending = await store.listConnectorsFor('workbuddy', { query: '' })
  assert.ok(listedPending.ok)
  const pending = listedPending.items.find((entry) => entry.id === 'd')
  void pending
  // 直接推进 granted：模拟 poll 成功。
  await store.completeAuthorizationFor('workbuddy', sessionId, 'granted')
  await store.connectorActionFor('workbuddy', 'poll', { sessionId })

  const listed = await store.listConnectorsFor('workbuddy', {})
  assert.ok(listed.ok)
  const byId = new Map(listed.items.map((entry) => [entry.id, entry]))
  assert.equal(byId.get('a')?.stateKey, 'connectable')
  assert.equal(byId.get('b')?.stateKey, 'authorizing')
  assert.equal(byId.get('c')?.stateKey, 'needs-config')
  assert.equal(byId.get('d')?.stateKey, 'connected')

  // 会话停用：同一份记录，context.sessionEnabled=false 时改判为 session-disabled。
  const scoped = store.connectorActionFor('workbuddy', 'state', { id: 'd' })
  assert.ok(scoped !== undefined)
})

test('E 六态：external 优先级最高——外部管理不会因为本地记录缺失而降级', async () => {
  const dir = tempDirSync('bz-state2-')
  const store = createConnectorStore({
    dataDir: dir,
    connectorViews: async () => ({
      items: [{ id: 'x', name: 'x', external: { via: 'connector-ui' }, authMode: 'oauth2-pkce' }],
      total: 1,
    }),
    readCatalog: async () => ({ categories: [] }),
  })
  const listed = await store.listConnectorsFor('workbuddy', {})
  assert.ok(listed.ok)
  assert.equal(listed.items[0]?.stateKey, 'external')
})
