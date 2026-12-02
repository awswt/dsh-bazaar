import assert from 'node:assert/strict'
import test from 'node:test'
import { PortalMarket } from '../dist/providers/workbuddy/portal.js'
import type { WebUiDeps } from '../dist/core/webui.js'
import type { HostContext } from '../dist/types/dsh-host.js'
import type { PlainObject } from '../dist/types/common.js'

type PortalHandler = (urlText: string, body: PlainObject) => unknown

interface RecordedPortalCall {
  url: string
  body: PlainObject
}

function fakePortal(handlers: PortalHandler[]) {
  const calls: RecordedPortalCall[] = []
  const portal = new PortalMarket({
    baseUrl: 'https://www.workbuddy.cn',
    timeoutMs: 5000,
    retries: 0,
    allowHosts: ['www.workbuddy.cn'],
    authProvider: async () => ({ header: 'Authorization', value: 'Bearer test-token' }),
    fetchImpl: async (url, options) => {
      const parsed = JSON.parse(
        typeof options?.body === 'string' ? options.body : '{}',
      ) as PlainObject
      const urlText = String(url)
      calls.push({ url: urlText, body: parsed })
      for (const handler of handlers) {
        const result = handler(urlText, parsed)
        if (result !== undefined) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => result,
          }
        }
      }
      throw new Error('no handler for ' + String(url))
    },
  })
  return { portal, calls }
}

test('listSkills searches the WorkBuddy skill market under the portal prefix', async () => {
  const { portal, calls } = fakePortal([
    (urlText) => {
      if (!urlText.endsWith('/portal/operation-platform/market/skill/list')) return undefined
      return {
        code: 0,
        data: {
          total_count: 873,
          skills: [
            {
              skill_id: 'skill_1',
              name: 'browser-skill',
              display_name_zh: 'Web Access（浏览器自动化）',
              description_zh: '浏览器自动化技能',
              icon: 'https://cdn.example.com/icon.png',
              version: '1.2.0',
              lifecycle_status: 'published',
            },
          ],
        },
      }
    },
  ])
  const result = await portal.listSkills({ query: '浏览器', page: 1, pageSize: 12 })
  assert.equal(result.total, 873)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0]?.name, 'Web Access（浏览器自动化）')
  assert.equal(result.items[0]?.id, 'skill_1')
  assert.equal(result.items[0]?.icon, 'https://cdn.example.com/icon.png')
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.url.includes('/portal/operation-platform/market/skill/list'), true)
  assert.equal(call.body.keyword, '浏览器')
  assert.equal(call.body.page_size, 12)
})

test('listBuddyConnectors uses the open-platform buddy API without the portal prefix', async () => {
  const { portal, calls } = fakePortal([
    (urlText) => {
      if (!urlText.endsWith('/api/v2/open-platform/buddy/connector/list')) return undefined
      return {
        code: 0,
        data: {
          list: [
            {
              connector_id: 'github',
              display_name_zh: 'GitHub',
              description_zh: '克隆、推送代码',
              auth_type: 'oauth',
              version: '0.0.0+wb.15f749b7cfc4cc00',
              icon: 'https://cdn.example.com/github.png',
            },
          ],
          has_more: true,
        },
      }
    },
  ])
  const result = await portal.listBuddyConnectors({ page: 1, pageSize: 24 })
  assert.equal(result.total, 1)
  assert.equal(result.hasMore, true)
  assert.equal(result.items[0]?.id, 'github')
  assert.equal(result.items[0]?.name, 'GitHub')
  assert.equal(result.items[0]?.source, 'workbuddy')
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.url.includes('/api/v2/open-platform/buddy/connector/list'), true)
  assert.equal(call.url.includes('/portal'), false)
  assert.equal(call.body.platform, 'desktop')
})

test('listBuddyConnectors switches to the search route when a keyword is given', async () => {
  const { portal, calls } = fakePortal([
    (urlText) => {
      if (!urlText.endsWith('/api/v2/open-platform/buddy/connector/search')) return undefined
      return {
        code: 0,
        data: { list: [{ connector_id: 'amap', display_name_zh: '高德地图' }], has_more: false },
      }
    },
  ])
  const result = await portal.listBuddyConnectors({ query: '地图', page: 1, pageSize: 12 })
  assert.equal(result.items[0]?.name, '高德地图')
  assert.equal(result.hasMore, false)
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.url.endsWith('/api/v2/open-platform/buddy/connector/search'), true)
  assert.equal(call.body.keyword, '地图')
  assert.equal(call.body.platform, 'desktop')
})

test('listBuddyConnectors paginates by the start cursor, not by page', async () => {
  // 实测结论：上游只认 `start`，传 `page` 永远回第一页；`page_size` 硬上限 20。
  const { portal, calls } = fakePortal([
    (urlText) => {
      if (!urlText.endsWith('/api/v2/open-platform/buddy/connector/list')) return undefined
      return {
        code: 0,
        data: {
          list: [{ connector_id: 'qq-mail', name: 'qq-mail', auth_type: 'oauth' }],
          has_more: true,
          next_start: 20,
        },
      }
    },
  ])
  const first = await portal.listBuddyConnectors({ pageSize: 200 })
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.body.page_size, 20, 'page_size 必须被压到上游硬上限 20')
  assert.equal('page' in call.body, false, 'page 不是上游信号，不该发出去')
  assert.equal('start' in call.body, false, '首页不带 start')
  assert.equal(first.start, 0)
  assert.equal(first.nextCursor, 20)
  assert.equal(first.hasMore, true)

  const second = await portal.listBuddyConnectors({ cursor: first.nextCursor })
  assert.equal(second.start, 20, '续页必须从游标处继续，而不是回到第一页')
  assert.equal(calls[1]?.body.start, 20, '续页必须带 start')
})

test('listBuddyConnectors 在 has_more 为真但缺 next_start 时仍给出续页信号', async () => {
  // 反向控制：上游少给一个字段时，不能把「还有下一页」读成「没有了」。
  const { portal } = fakePortal([
    () => ({
      code: 0,
      data: { list: [{ connector_id: 'a' }, { connector_id: 'b' }], has_more: true },
    }),
  ])
  const page = await portal.listBuddyConnectors({ cursor: 5 })
  assert.equal(page.nextCursor, 7, '缺 next_start 时按「起点 + 本页条数」推进')
  assert.equal(page.hasMore, true)
})

test('listBuddyConnectors 归一 auth_type 但绝不把 server-side 当成免鉴权', async () => {
  const { portal } = fakePortal([
    () => ({
      code: 0,
      data: {
        list: [
          { connector_id: 'a', auth_type: 'oauth' },
          { connector_id: 'b', auth_type: 'token' },
          { connector_id: 'c', auth_type: 'server-side' },
          { connector_id: 'd', auth_type: '' },
          { connector_id: 'e', auth_type: 'brand-new-mode' },
        ],
        has_more: false,
      },
    }),
  ])
  const page = await portal.listBuddyConnectors()
  const byId = new Map(page.items.map((item) => [item.id, item]))
  assert.equal(byId.get('a')?.authMode, 'oauth2-pkce')
  assert.equal(byId.get('b')?.authMode, 'token')
  assert.equal(byId.get('c')?.authMode, 'server-side', 'server-side 必须保持独立取值')
  assert.equal(byId.get('d')?.authMode, null)
  assert.equal(byId.get('d')?.authType, null)
  assert.equal(byId.get('e')?.authMode, 'brand-new-mode', '未识别取值原样透传，不猜成 none')
})

test('listBuddyConnectors 保留 pluginDir 与包指纹字段', async () => {
  const { portal } = fakePortal([
    () => ({
      code: 0,
      data: {
        list: [
          {
            connector_id: 'oc_101cc1989565d8ad',
            name: 'westock-connector',
            server_connector_name: 'westock-mcp',
            plugin_sha256: 'abc123',
            plugin_size: 15352,
            examples_zh: ['查行情', '看自选股'],
            platform: 'desktop',
            lifecycle_status: 'published',
          },
        ],
      },
    }),
  ])
  const page = await portal.listBuddyConnectors()
  const item = page.items[0]
  assert.ok(item !== undefined)
  assert.equal(item.pluginDir, 'westock-connector', 'pluginDir 必须指向包内目录名')
  assert.equal(item.serverConnectorName, 'westock-mcp')
  assert.equal(item.pluginSha256, 'abc123')
  assert.equal(item.pluginSize, 15352)
  assert.deepEqual(item.examplesZh, ['查行情', '看自选股'])
})

test('listAllBuddyConnectors 按游标翻完并去重', async () => {
  const { portal, calls } = fakePortal([
    (urlText, body) => {
      if (!urlText.endsWith('/api/v2/open-platform/buddy/connector/list')) return undefined
      const start = Number(body.start ?? 0)
      if (start === 0) {
        return {
          code: 0,
          data: {
            list: [{ connector_id: 'a' }, { connector_id: 'b' }],
            next_start: 2,
            has_more: true,
          },
        }
      }
      return {
        code: 0,
        data: {
          // b 重复出现：真实上游翻页过程中会有重叠，去重是调用方的责任。
          list: [{ connector_id: 'b' }, { connector_id: 'c' }],
          has_more: false,
        },
      }
    },
  ])
  const result = await portal.listAllBuddyConnectors()
  assert.equal(result.items.length, 3, '重复的 b 必须被去掉')
  assert.deepEqual(
    result.items.map((item) => item.id),
    ['a', 'b', 'c'],
  )
  assert.equal(result.pages, 2)
  assert.equal(calls.length, 2)
})

test('listAllBuddyConnectors 有硬页数上限，不会无限翻', async () => {
  // 反向控制：上游永远说「还有下一页」时，循环必须靠 maxPages 停下来。
  const { portal, calls } = fakePortal([
    (_urlText, body) => {
      const start = Number(body.start ?? 0)
      return {
        code: 0,
        data: { list: [{ connector_id: 'x' + start }], next_start: start + 1, has_more: true },
      }
    },
  ])
  const result = await portal.listAllBuddyConnectors({ maxPages: 3 })
  assert.equal(result.pages, 3, '必须停在 maxPages')
  assert.equal(calls.length, 3)
  assert.equal(result.items.length, 3)
})

test('skill market route serves normalized results and auth-required fallback', async () => {
  const sessions = {
    async panelState() {
      return { sessionId: 's1' }
    },
    disabledOf: () => new Set<string>(),
    setSession: () => [],
  }
  const market = {
    async listExperts() {
      return { source: 'portal', total: 0, items: [] }
    },
    async marketSize() {
      return 0
    },
    async categories() {
      return []
    },
  }
  const bundles = {
    async listLocal() {
      return []
    },
  }
  const connector = {
    async status() {
      return { installed: true, accountCount: 1, usableAccountCount: 1 }
    },
  }
  const portal = {
    async listSkills() {
      return {
        total: 2,
        page: 1,
        pageSize: 12,
        items: [
          { id: 'skill_a', name: '技能A', description: '说明', version: '1.0.0', icon: null },
          { id: 'skill_b', name: '技能B', description: '', version: null, icon: null },
        ],
      }
    },
    async listBuddyConnectors() {
      return { total: 0, items: [], hasMore: false }
    },
  }
  const connectors = {
    connectorViews: async () => ({ items: [], total: 0 }),
    catalog: async () => ({ items: [], total: 0, categories: [] }),
    disabledOf: () => new Set<string>(),
  }
  type RouteHandler = (request: unknown, response: unknown) => Promise<void> | void
  const routes = new Map<string, RouteHandler>()
  const ctx = {
    inject(
      _names: string[],
      callback: (services: {
        webServer: { register: (def: { path: string; handler: RouteHandler }) => void }
      }) => void,
    ) {
      callback({
        webServer: {
          register(def) {
            routes.set(def.path, def.handler)
          },
        },
      })
    },
    logger: { warn() {} },
  } as unknown as HostContext
  // 技能市场走分组返回层：这里用桩替掉视图，路由只负责把查询参数递进去、
  // 把分组原样吐出来；分组语义（双来源、记忆市场不可用）由 provider 层测。
  const views = {
    async listSkills(params: PlainObject) {
      const marketResult = await portal.listSkills()
      return {
        ok: true,
        groups: [
          {
            providerId: 'workbuddy',
            displayName: 'WorkBuddy 专家库',
            capabilities: { skillMarket: true, memoryMarket: true },
            status: 'ok',
            sources: { skillMarket: { status: 'ok', total: marketResult.total } },
            items: marketResult.items.map((item) => ({
              ...item,
              providerId: 'workbuddy',
              source: 'skillMarket',
            })),
            total: marketResult.total,
          },
        ],
        items: marketResult.items.map((item) => ({
          ...item,
          providerId: 'workbuddy',
          source: 'skillMarket',
        })),
        activeProviders: ['workbuddy'],
        page: params.page,
        pageSize: params.pageSize,
      }
    },
  }
  const { registerWebUi } = await import('../dist/core/webui.js')
  const deps = {
    sessions,
    market,
    bundles,
    connector,
    portal,
    connectors,
    getViews: () => views,
  } as unknown as WebUiDeps
  registerWebUi(ctx, deps)

  const handler = routes.get('/dsh-bazaar/skill-market')
  assert.ok(handler !== undefined)
  const response = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: '',
    writeHead(status: number, headers: Record<string, string>) {
      this.statusCode = status
      this.headers = headers
    },
    end(payload: string) {
      this.body = payload
    },
  }
  const request = {
    method: 'GET',
    url: '/dsh-bazaar/skill-market?query=浏览器&page=1&pageSize=12',
    headers: { host: '127.0.0.1:3000' },
    async iterator() {},
    [Symbol.asyncIterator]() {
      return (async function* () {})()
    },
    on() {},
  }
  await handler(request, response)
  const body = JSON.parse(response.body) as {
    ok: boolean
    total: number
    items: Array<{ name: string }>
  }
  assert.equal(body.ok, true)
  assert.equal(body.total, 2)
  assert.equal(body.items[0]?.name, '技能A')
})

test('resolveAuth 使用自有单凭证并根据凭证区域自动对齐门户域名，避免跨站点 401', async () => {
  const { resolveAuth } = await import('../dist/core/auth.js')
  const { WorkBuddyConnector } = await import('../dist/core/connector.js')
  const { tempDirSync } = await import('./temp.ts')
  const path = await import('node:path')

  const root = tempDirSync('bz-region-auth-')
  const now = Date.now()
  const connector = new WorkBuddyConnector({
    accountsDir: path.join(root, 'accounts'),
  })

  await connector.saveAccount({
    uid: 'cn-uid',
    nickname: '国内测试',
    region: 'cn',
    accessToken: 'tok-cn',
    expiresAtMs: now + 30 * 86400_000,
    domain: 'www.codebuddy.cn',
  })

  const cnAuth = await resolveAuth(
    { mode: 'auto', portalBaseUrl: 'https://www.workbuddy.cn' },
    { connector },
  )
  assert.ok(cnAuth !== undefined)
  assert.equal(cnAuth.value, 'Bearer tok-cn')
  assert.equal(cnAuth.baseUrl, 'https://www.workbuddy.cn')
  assert.equal(cnAuth.region, 'cn')

  // 覆盖保存为国际凭证后，即使默认 portalBaseUrl 配了 workbuddy.cn，也自动切换到 workbuddy.ai
  await connector.saveAccount({
    uid: 'gl-uid',
    nickname: '国际测试',
    region: 'global',
    accessToken: 'tok-global',
    expiresAtMs: now + 365 * 86400_000,
    domain: 'www.workbuddy.ai',
  })
  const fallbackAuth = await resolveAuth(
    { mode: 'auto', portalBaseUrl: 'https://www.workbuddy.cn' },
    { connector },
  )
  assert.ok(fallbackAuth !== undefined)
  assert.equal(fallbackAuth.value, 'Bearer tok-global')
  assert.equal(fallbackAuth.baseUrl, 'https://www.workbuddy.ai')
  assert.equal(fallbackAuth.region, 'global')
})

test('PortalMarket.listExperts 支持单分类 categoryId 并报告 hasMore，遇到 401 自动换号重试一次', async () => {
  const seen: Array<{ url: string; auth: string | undefined; body: PlainObject }> = []
  let authCalls = 0
  const portal = new PortalMarket({
    baseUrl: 'https://www.workbuddy.cn',
    timeoutMs: 5000,
    retries: 0,
    allowHosts: ['www.workbuddy.cn'],
    authProvider: async (extra = {}) => {
      authCalls += 1
      if (Array.isArray(extra.excludeAccountIds) && extra.excludeAccountIds.includes('acc-1')) {
        return { header: 'Authorization', value: 'Bearer good-token', accountId: 'acc-2' }
      }
      return { header: 'Authorization', value: 'Bearer bad-token', accountId: 'acc-1' }
    },
    fetchImpl: async (url, options) => {
      const headers = (options?.headers ?? {}) as Record<string, string>
      const body = JSON.parse(
        typeof options?.body === 'string' ? options.body : '{}',
      ) as PlainObject
      seen.push({ url: String(url), auth: headers.Authorization, body })
      if (headers.Authorization === 'Bearer bad-token') {
        return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          code: 0,
          data: {
            total_count: 100,
            experts: [{ expert_id: 'ex_1', display_name_zh: 'Python 专家', categories: [12] }],
          },
        }),
      }
    },
  })

  const result = await portal.listExperts({ categoryId: '12', page: 1, pageSize: 24 })
  assert.equal(authCalls, 3, '首次取号 + 401 探测备选号 + 换号重发')
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[1]?.body.categories, [12])
  assert.equal(result.hasMore, true)
  assert.equal(result.items[0]?.displayName, 'Python 专家')
})
