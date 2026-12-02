/**
 * 组 5 API 链路测试的隔离 HTTP harness（api-test skill 的「隔离基础设施」）。
 *
 * 全部挂 dist/ 真实编译产物，通过通用 MarketCatalogAdapter 注入 registerWebUi，
 * 出网被钉死为抛错实现；仅额外暴露 /__test/complete-auth 与 /__test/store-file 两个测试夹具端点。
 */
import { promises as fs, rmSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describeAuth } from '../dist/core/auth.js'
import { BundleStore } from '../dist/core/bundle.js'
import { WorkBuddyConnector } from '../dist/core/connector.js'
import { createAccountService } from '../dist/core/wb-accounts.js'
import { type MarketCatalogAdapter, registerWebUi } from '../dist/core/webui.js'
import { createActiveProviderSet } from '../dist/provider/active-set.js'
import { createDomainDispatcher } from '../dist/provider/dispatch.js'
import { createDomainViews } from '../dist/provider/domains.js'
import { createProviderRegistry } from '../dist/provider/registry.js'
import { registerProviderRoutes } from '../dist/provider/routes.js'
import { createProviderStatus, providerLayoutOf } from '../dist/provider/status.js'
import { createConnectorStore } from '../dist/providers/workbuddy/connector-store.js'
import { createWorkbuddyProvider } from '../dist/providers/workbuddy/index.js'
import { MarketClient } from '../dist/providers/workbuddy/market.js'
import { PortalMarket } from '../dist/providers/workbuddy/portal.js'
import type { PlainObject } from '../dist/types/common.js'
import type { HostContext, WebServerRoute } from '../dist/types/dsh-host.js'
import { tempDirSync } from './temp.ts'

/** 编排会话建议端口，避免与宿主/并发 change 的默认端口冲突。 */
export const API_PORT = 39320

const BUILTIN_PROVIDER_ID = 'workbuddy'
const ISOLATION_TAG = 'bce4b8'
const LOGIN_HOSTS = ['www.codebuddy.cn', 'www.codebuddy.ai']

const CATALOG = [
  {
    id: 'github',
    name: 'GitHub',
    displayName: 'GitHub 连接器',
    vendor: 'GitHub',
    summary: '代码托管',
    category: 'dev',
    tags: ['git', 'code'],
    auth: { mode: 'oauth2-pkce' },
  },
  {
    id: 'slack',
    name: 'Slack',
    displayName: 'Slack 连接器',
    vendor: 'Slack',
    summary: '团队消息',
    category: 'comm',
    tags: ['chat'],
    auth: { mode: 'token' },
  },
  {
    id: 'notion',
    name: 'Notion',
    displayName: 'Notion 连接器',
    vendor: 'Notion',
    summary: '知识库',
    category: 'docs',
    tags: ['wiki'],
    auth: { mode: 'token' },
  },
]

const noop = async function (): Promise<{ ok: true }> {
  return { ok: true }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function offlineFetch(): never {
  throw new Error('api harness forbids egress: no fetch is expected on the assertion paths')
}

function untouchable<T extends object>(name: string): T {
  return new Proxy(
    {},
    {
      get(_target, key) {
        throw new Error('api harness does not provide deps.' + name + '.' + String(key))
      },
    },
  ) as T
}

function readJson(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      } catch {
        resolve(undefined)
      }
    })
    request.on('error', () => resolve(undefined))
  })
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

function createRouteTable(port = API_PORT) {
  const specs = new Map<string, WebServerRoute>()
  const origin = 'http://127.0.0.1:' + String(port)
  return {
    origin,
    webServer: {
      register(spec: WebServerRoute) {
        const key = String(spec.kind ?? 'exact') + ' ' + spec.path
        specs.set(key, spec)
        return () => {
          specs.delete(key)
        }
      },
      getOrigin() {
        return origin
      },
    },
    resolve(pathname: string): WebServerRoute | undefined {
      const exact = specs.get('exact ' + pathname)
      if (exact !== undefined) return exact
      let best: WebServerRoute | undefined
      for (const spec of specs.values()) {
        if (spec.kind !== 'prefix') continue
        if (pathname !== spec.path && pathname.startsWith(spec.path + '/') === false) continue
        if (best === undefined || spec.path.length > best.path.length) best = spec
      }
      return best
    },
  }
}

export interface ApiServerOptions {
  dataDir?: string
  port?: number
}

/** 组装真实 provider 栈并返回一个可 listen/close 的 http.Server。 */
export async function createApiServer(options: ApiServerOptions = {}) {
  const ownsDataDir = options.dataDir === undefined
  const dataDir = options.dataDir ?? tempDirSync('bz-api-' + ISOLATION_TAG + '-')
  const cacheDir = path.join(dataDir, 'cache')
  const accountsDir = path.join(dataDir, 'accounts')
  const urlConfig = Object.freeze({
    allowHosts: Object.freeze(LOGIN_HOSTS.slice()),
    allowInsecureLoopback: false,
  })

  const store = createConnectorStore({
    dataDir,
    connectorViews: async () => ({ items: CATALOG, total: CATALOG.length }),
    readCatalog: async () => ({ categories: ['dev', 'comm', 'docs'] }),
  })
  const registry = createProviderRegistry({
    session: {
      async clearProvider(id) {
        return { ok: true, providerId: id }
      },
    },
  })

  const connector = new WorkBuddyConnector({
    dshHome: dataDir,
    accountsDir,
    urlConfig,
    fetchImpl: offlineFetch as unknown as typeof fetch,
  })
  await connector.saveAccount({
    uid: 'fixture-' + ISOLATION_TAG,
    region: 'cn',
    nickname: '夹具账号',
    accessToken: 'fixture-access-token-' + ISOLATION_TAG,
    refreshToken: 'fixture-refresh-token-' + ISOLATION_TAG,
    expiresAtMs: Date.now() + 3600 * 1000,
  })
  const accounts = createAccountService({
    connector,
    fetchImpl: offlineFetch as unknown as typeof fetch,
    urlConfig,
  })
  const portal = new PortalMarket({
    allowHosts: LOGIN_HOSTS.slice(),
    allowInsecureLoopback: false,
    fetchImpl: offlineFetch as unknown as typeof fetch,
  })
  const market = new MarketClient({
    baseUrl: 'https://www.codebuddy.cn',
    cacheDir,
    portal,
    allowHosts: LOGIN_HOSTS.slice(),
    allowInsecureLoopback: false,
    fetchImpl: offlineFetch as unknown as typeof fetch,
  })
  const bundles = new BundleStore({ cacheDir, market, localRoots: [] })

  await registry.register(
    createWorkbuddyProvider({
      config: { dataDir },
      connectorStore: store,
      accounts,
      market,
      portal,
    }),
  )
  await registry.register({
    apiVersion: 1,
    id: 'demo',
    displayName: '示例库',
    capabilities: { expertMarket: true },
    impl: { expertMarket: { listExperts: noop, getExpert: noop } },
  })

  const active = createActiveProviderSet(registry, {})
  const dispatcher = createDomainDispatcher(registry, { resolveActive: () => [] })
  const views = createDomainViews({ registry, active, dispatcher })

  const providerStatus = createProviderStatus({
    registry,
    layoutOf: providerLayoutOf(dataDir),
    activeOf: (sessionId) => active.activeFor(sessionId),
    describeCredential: (providerId, record) =>
      describeAuth(
        { mode: 'auto', providerId, credentialRef: record?.credentialRef },
        { connector },
      ),
  })

  const table = createRouteTable(options.port ?? API_PORT)
  const disposers: Array<() => void> = []
  const rememberEffect = (factory: () => (() => void) | void) => {
    const dispose = factory()
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  const ctx: HostContext = {
    inject(_deps, fn) {
      fn({
        webServer: table.webServer,
        effect: rememberEffect,
      })
    },
    effect: rememberEffect,
    logger: { info() {}, warn() {} },
  }

  const releaseProviderRoutes = registerProviderRoutes(ctx, {
    active,
    getViews: () => views,
    status: providerStatus,
  })

  const marketCatalog: MarketCatalogAdapter = {
    categories: () => market.categories(),
    marketSize: () => market.marketSize(),
    liveAvailable: () => portal.available(),
    listConnectors: async (params) => {
      const result = await portal.listBuddyConnectors(params)
      return {
        items: result.items as unknown as PlainObject[],
        total: result.total,
        hasMore: result.hasMore,
        source: BUILTIN_PROVIDER_ID,
      }
    },
    listLocalExperts: async () =>
      (await bundles.listLocal()).map((item) => ({
        ...item,
        id: item.id,
        plugin: item.plugin ?? undefined,
        agentName: item.agentName ?? undefined,
        displayName: item.displayName ?? undefined,
        profession: item.profession ?? undefined,
        description: item.description ?? undefined,
        categoryId: item.categoryId ?? undefined,
      })),
  }

  registerWebUi(ctx, {
    sessions: untouchable('sessions'),
    marketCatalog,
    connector,
    connectors: untouchable('connectors'),
    mnemon: async () => ({ available: false, version: null, path: null, source: null }),
    getViews: () => views,
    getActive: () => active,
    builtinProviderId: BUILTIN_PROVIDER_ID,
    allowHosts: LOGIN_HOSTS.slice(),
    allowInsecureLoopback: false,
  })

  const server = http.createServer(async (request, response) => {
    try {
      const reqUrl = new URL(request.url ?? '/', 'http://localhost')

      if (reqUrl.pathname === '/__test/complete-auth' && request.method === 'POST') {
        const body = await readJson(request)
        const outcome = body?.outcome === 'cancelled' ? 'cancelled' : 'granted'
        const result = await store.completeAuthorizationFor(
          'workbuddy',
          text(body?.sessionId),
          outcome,
        )
        sendJson(response, result.ok === false ? 400 : 200, result)
        return
      }

      if (reqUrl.pathname === '/__test/store-file' && request.method === 'GET') {
        const providerId = text(reqUrl.searchParams.get('providerId'))
        const file = store.storePathFor(providerId)
        let snapshot: Record<string, unknown> = { version: 1, configs: {}, sessions: {} }
        try {
          snapshot = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
        } catch {
          // 文件尚未生成时按空快照返回，仍可断言「没有被污染」。
        }
        sendJson(response, 200, { providerId, file, snapshot })
        return
      }

      const spec = table.resolve(reqUrl.pathname)
      if (spec === undefined) {
        sendJson(response, 404, { ok: false, error: 'not found' })
        return
      }
      await spec.handler(request, response)
    } catch (error) {
      if (response.headersSent === false) {
        const detail = error instanceof Error ? error.message : String(error)
        sendJson(response, 500, { ok: false, error: detail })
      }
    }
  })

  return {
    dataDir,
    store,
    registry,
    active,
    server,
    listen(port = options.port ?? API_PORT): Promise<void> {
      return new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
    },
    async close(): Promise<void> {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        try {
          dispose?.()
        } catch {
          // 已释放的路由不必再抛一次。
        }
      }
      if (typeof releaseProviderRoutes === 'function') releaseProviderRoutes()
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      await closed
      if (ownsDataDir === true) {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      }
    },
  }
}

/** 判断「本文件就是这个进程的入口」，必须走 `fileURLToPath` 避免中文/空格百分号编码失配。 */
export function resolvesToEntry(moduleUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined) return false
  return path.resolve(argv1) === path.resolve(fileURLToPath(moduleUrl))
}

const isMain = typeof process !== 'undefined' && resolvesToEntry(import.meta.url, process.argv[1])
if (isMain) {
  void createApiServer().then((api) => {
    let stopping = false
    const stop = () => {
      if (stopping === true) return
      stopping = true
      api.close().then(
        () => process.exit(0),
        () => process.exit(1),
      )
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    process.on('SIGHUP', stop)
    void api.listen().then(() => {
      console.log('API_HARNESS_READY port=' + String(API_PORT) + ' dataDir=' + api.dataDir)
    })
  })
}
