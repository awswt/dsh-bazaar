import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { type MarketCatalogAdapter, type WebUiDeps, registerWebUi } from '../dist/core/webui.js'
import type { OAuthSessionStore } from '../dist/core/oauth-session.js'
import type { ActiveProviderSet } from '../dist/provider/active-set.js'
import type { DomainViews } from '../dist/provider/domains.js'
import type { PlainObject } from '../dist/types/common.js'
import type {
  HostContext,
  HttpHandler,
  WebServerRoute,
  WebServerService,
} from '../dist/types/dsh-host.js'

interface HarnessOptions {
  origin?: string
  connectors?: WebUiDeps['connectors']
  mnemon?: WebUiDeps['mnemon']
  oauthSessions?: OAuthSessionStore | null
  onWebServer?: (webServer: WebServerService) => void
}

function makeHarness(options: HarnessOptions = {}) {
  const routes = new Map<string, HttpHandler>()
  const calls: Array<[string, ...unknown[]]> = []
  // `getOrigin` 是 OAuth 回调地址的来源（`src/index.ts` 的 `redirectUriFor` 通过
  // `onWebServer` 回填的实例拿）。路由用例不该真去 listen 一个端口，所以这里给一个
  // 固定 origin；不传 `oauthSessions` 的用例不会走到这条路径。
  const origin = options.origin ?? 'http://127.0.0.1:3000'
  const webServerStub = {
    register(definition: WebServerRoute) {
      routes.set(definition.path, definition.handler)
    },
    getOrigin() {
      return origin
    },
  } as WebServerService & { getOrigin: () => string }
  const sessions: WebUiDeps['sessions'] = {
    async panelState(sessionId) {
      return {
        sessionId,
        applied: true,
        expert: {
          id: 'ex_demo',
          displayName: '演示专家',
          profession: '演示工程师',
          plugin: 'demo-plugin',
        },
        skills: { globalMode: 'selected', globalNames: ['xlsx'], expertNames: ['demo-skill'] },
        globalSkills: [
          { name: 'xlsx', description: 'Spreadsheet', enabled: true },
          { name: 'docx', description: 'Document', enabled: false },
        ],
        expertSkills: [{ name: 'demo-skill', description: 'Demo', enabled: true }],
      }
    },
    async selectExpert(sessionId, expertId, selectOptions) {
      calls.push(['select', sessionId, expertId, selectOptions])
    },
    async setSkills(sessionId, patch, skillOptions) {
      calls.push(['skills', sessionId, patch, skillOptions])
    },
    async clear(sessionId) {
      calls.push(['clear', sessionId])
    },
  }
  const marketCatalog: MarketCatalogAdapter = {
    async categories() {
      return [{ id: 'eng', name: '技术工程', count: 0 }]
    },
    async marketSize() {
      return 10000
    },
    async liveAvailable() {
      return true
    },
    async listLocalExperts() {
      return [
        {
          id: 'local-demo',
          plugin: 'local-demo',
          displayName: '本地专家',
          profession: '本地工程师',
          categoryId: 'eng',
        },
      ]
    },
  }
  const connector = {
    async status() {
      return { installed: true, accountCount: 3, usableAccountCount: 3 }
    },
  }
  // 账号服务是注入依赖：这里只记「被以什么 region 调过」，好让登录区域的必选
  // 既能验证「被拒绝」，也能验证「合法值真的落到服务上」。
  const accounts = {
    // region 校验的唯一判定点在服务对象这一层（见 src/core/wb-accounts.ts 的 start）。
    // 夹具照抄这个语义：路由不再自己校验，所以这里不校验就等于用例失去意义。
    async start(region?: unknown): Promise<PlainObject> {
      const normalized =
        region === undefined || region === null || region === '' ? 'cn' : String(region)
      if (normalized !== 'cn' && normalized !== 'global') {
        return {
          code: 'BAZAAR_PARAM_INVALID',
          field: 'region',
          admitted: ['cn', 'global'],
          error: '认证区域参数非法：region 必须是 cn 或 global，收到 ' + JSON.stringify(normalized),
        }
      }
      calls.push(['accounts.start', normalized])
      return {
        loginId: 'login-' + normalized,
        verificationUri: 'https://example.invalid/' + normalized,
        region: normalized,
      }
    },
    async list() {
      return {
        available: true,
        own: [] as unknown[],
        all: [] as unknown[],
        pending: [] as unknown[],
        summary: { count: 0, ownCount: 0, usableCount: 0, dir: '/tmp/bazaar' },
      }
    },
    async action(action: unknown, params: PlainObject = {}): Promise<PlainObject> {
      if (action === 'login') return this.start(params.region)
      if (action === 'poll') return { done: false }
      if (action === 'cancel') return { cancelled: true }
      if (action === 'refresh') return {}
      if (action === 'remove') return { removed: true }
      return {
        code: 'BAZAAR_PARAM_INVALID',
        field: 'action',
        error: 'unsupported account action: ' + String(action),
      }
    },
  }
  const ctx: HostContext = {
    inject(names, callback) {
      assert.deepEqual(names, ['webServer'])
      callback({ webServer: webServerStub })
    },
    logger: { warn() {} },
  }
  // 路由读的是分组返回层：一家库一组，条目带 providerId。这里用桩替掉真实视图，
  // 路由只负责「把查询参数递进去、把分组原样吐出来」，分组语义由 provider 层测。
  const group = {
    providerId: 'workbuddy',
    displayName: 'WorkBuddy 专家库',
    capabilities: { expertMarket: true, skillMarket: true },
    status: 'ok',
    source: 'portal',
    items: [
      {
        id: 'ex_demo',
        plugin: 'demo-plugin',
        displayName: '演示专家',
        profession: '演示工程师',
        providerId: 'workbuddy',
        qualifiedName: '演示专家',
        source: 'portal',
      },
    ],
    total: 10000,
    matchedTotal: 10000,
    hasMore: true,
  }
  const views = {
    async listExperts(params: PlainObject) {
      calls.push(['listExperts', params])
      return {
        ok: true,
        groups: [group],
        items: group.items,
        activeProviders: ['workbuddy'],
        page: 1,
        pageSize: 24,
      }
    },
    async listSkills(params: PlainObject) {
      calls.push(['listSkills', params])
      return {
        ok: true,
        groups: [],
        items: [],
        activeProviders: ['workbuddy'],
        page: 1,
        pageSize: 12,
      }
    },
    async installSkill(params: PlainObject) {
      calls.push(['installSkill', params])
      return {
        ok: true,
        providerId: params.providerId,
        slug: 'demo-skill',
        installedPath: '/tmp/demo-skill',
      }
    },
    // 账号域：扁平路由转发到这里，不再直连内置库的私有服务对象。
    // 夹具把「分组信封」照实造出来——provider 的裸视图投影到 group 上，
    // 与 src/provider/domains.ts 的 listAccounts 同形，路由的取数逻辑才有意义。
    async listAccounts(params: PlainObject) {
      calls.push(['listAccounts', params])
      const view = await accounts.list()
      const acctGroup: PlainObject = {
        providerId: 'workbuddy',
        displayName: 'WorkBuddy',
        capabilities: { account: true },
        status: 'ok',
        own: view.own,
        items: view.all,
        pending: view.pending,
        summary: view.summary,
        total: view.all.length,
        matchedTotal: view.all.length,
      }
      return { ok: true, groups: [acctGroup], items: view.all, activeProviders: ['workbuddy'] }
    },
    async accountAction(params: PlainObject) {
      calls.push(['accountAction', params])
      const outcome = await accounts.action(params.action, params)
      if (outcome !== null && typeof outcome === 'object' && typeof outcome.code === 'string') {
        return {
          ok: false,
          code: outcome.code,
          message: outcome.error,
          field: outcome.field,
          admitted: outcome.admitted,
        }
      }
      return { ok: true, action: params.action, result: outcome }
    },
  } as unknown as DomainViews
  registerWebUi(ctx, {
    sessions,
    marketCatalog,
    connector,
    // 连接器控制器是可选注入（宿主没挂连接器插件时是 undefined）。默认不注入，
    // 需要它的用例（`connectors/session` 的两条闸）自己传一个桩进来。
    connectors: options.connectors,
    mnemon: options.mnemon,
    oauthSessions: options.oauthSessions,
    onWebServer: options.onWebServer,
    getViews: () => views,
    getActive: () =>
      ({
        async describeProviders() {
          return {
            ok: true,
            items: [{ id: 'workbuddy', displayName: 'WorkBuddy 专家库', active: true }],
            activeProviders: ['workbuddy'],
            defaultProvider: '',
          }
        },
        async resolveProvider() {
          return { ok: true, providerId: 'workbuddy', source: 'session' }
        },
      }) as unknown as ActiveProviderSet,
    builtinProviderId: 'workbuddy',
  })
  return { routes, calls }
}

type MockReq = Readable & {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
}

function mockRequest(method: string, url: string, body?: unknown): MockReq {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
  ) as MockReq
  stream.method = method
  stream.url = url
  stream.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }
  return stream
}

interface MockRes {
  statusCode: number
  headers: Record<string, string | number | readonly string[]>
  body: string
  writeHead: (status: number, headers?: Record<string, string | number | readonly string[]>) => void
  end: (payload?: unknown) => void
}

function mockResponse(): MockRes {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers ?? {}
    },
    end(payload) {
      this.body = String(payload ?? '')
    },
  }
}

async function call<T = PlainObject>(
  handler: HttpHandler | undefined,
  method: string,
  url: string,
  body?: unknown,
): Promise<{
  status: number
  body: T
  headers: Record<string, string | number | readonly string[]>
}> {
  assert.equal(typeof handler, 'function')
  const response = mockResponse()
  await handler!(mockRequest(method, url, body), response)
  return {
    status: response.statusCode,
    body: JSON.parse(response.body) as T,
    headers: response.headers,
  }
}

test('web UI state route returns session, skills, categories and market totals', async () => {
  const { routes } = makeHarness()
  const handler = routes.get('/dsh-bazaar/state')
  assert.equal(typeof handler, 'function')
  const result = await call<{
    ok: boolean
    state: {
      expert: { displayName: string }
      globalSkills: unknown[]
      market: { marketTotal: number }
      categories: Array<{ name: string }>
      connector: { usableAccountCount: number }
    }
  }>(handler, 'GET', '/dsh-bazaar/state?sessionId=sess-1')
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.state.expert.displayName, '演示专家')
  assert.equal(result.body.state.globalSkills.length, 2)
  assert.equal(result.body.state.market.marketTotal, 10000)
  assert.equal(result.body.state.categories[0]?.name, '技术工程')
  assert.equal(result.body.state.connector.usableAccountCount, 3)
  assert.equal(result.headers['cache-control'], 'no-store')
})

test('web UI experts route merges local installs without duplicating market rows', async () => {
  const { routes } = makeHarness()
  const handler = routes.get('/dsh-bazaar/experts')
  const result = await call<{
    groups: Array<{ providerId: string; source: string }>
    items: Array<{ id: string; source: string; installed?: boolean }>
  }>(handler, 'GET', '/dsh-bazaar/experts?query=&page=1&pageSize=24')
  assert.equal(result.status, 200)
  // 列表按库分组并列：本地包并进它所属的那一家，不另立一个 providerId。
  assert.equal(result.body.groups.length, 1)
  assert.equal(result.body.groups[0]?.providerId, 'workbuddy')
  assert.equal(result.body.groups[0]?.source, 'portal')
  assert.equal(
    result.body.items.some((item) => item.id === 'local-demo' && item.source === 'local'),
    true,
  )
  assert.equal(
    result.body.items.some((item) => item.id === 'ex_demo' && item.installed === false),
    true,
  )
})

test('web UI select route rejects cross-origin POST and accepts same-origin', async () => {
  const { routes, calls } = makeHarness()
  const handler = routes.get('/dsh-bazaar/select')
  assert.ok(handler !== undefined)

  const bad = mockResponse()
  const badRequest = mockRequest('POST', '/dsh-bazaar/select', {
    sessionId: 's1',
    expertId: 'ex_demo',
  })
  badRequest.headers.origin = 'https://evil.example'
  await handler(badRequest, bad)
  assert.equal(bad.statusCode, 403)

  const good = await call(handler, 'POST', '/dsh-bazaar/select', {
    sessionId: 's1',
    expertId: 'ex_demo',
    providerId: 'workbuddy',
  })
  assert.equal(good.status, 200)
  assert.deepEqual(calls.at(-1), ['select', 's1', 'ex_demo', { providerId: 'workbuddy' }])
})

test('web UI skills and off routes forward the panel patch', async () => {
  const { routes, calls } = makeHarness()
  const skills = await call(routes.get('/dsh-bazaar/skills'), 'POST', '/dsh-bazaar/skills', {
    sessionId: 's1',
    providerId: 'workbuddy',
    globalMode: 'selected',
    globalNames: ['xlsx'],
    expertNames: ['demo-skill'],
  })
  assert.equal(skills.status, 200)
  assert.deepEqual(calls.at(-1), [
    'skills',
    's1',
    { globalMode: 'selected', globalNames: ['xlsx'], expertNames: ['demo-skill'] },
    { providerId: 'workbuddy' },
  ])

  const off = await call(routes.get('/dsh-bazaar/off'), 'POST', '/dsh-bazaar/off', {
    sessionId: 's1',
  })
  assert.equal(off.status, 200)
  assert.deepEqual(calls.at(-1), ['clear', 's1'])
})

test('web UI routes require a session id and reject unknown methods', async () => {
  const { routes } = makeHarness()
  const missing = await call(routes.get('/dsh-bazaar/state'), 'GET', '/dsh-bazaar/state')
  assert.equal(missing.status, 400)
  const method = await call(routes.get('/dsh-bazaar/select'), 'GET', '/dsh-bazaar/select')
  assert.equal(method.status, 405)
})

test('the state route always reports whether dsh-mnemon is installed', async () => {
  // 未注入探测器：客户端必须能靠 available:false 决定不渲染那个页签，
  // 而不是拿到 undefined 后自己去猜。
  const bare = makeHarness()
  const withoutDetector = await call<{ state: { mnemon: unknown } }>(
    bare.routes.get('/dsh-bazaar/state'),
    'GET',
    '/dsh-bazaar/state?sessionId=s1',
  )
  assert.deepEqual(withoutDetector.body.state.mnemon, {
    available: false,
    version: null,
    path: null,
    source: null,
  })

  const installed = makeHarness({
    mnemon: async () => ({
      available: true,
      version: '0.5.52',
      path: 'C:\\x\\dsh-mnemon',
      source: 'profile',
    }),
  })
  const withDetector = await call<{ state: { mnemon: { available: boolean; version: string } } }>(
    installed.routes.get('/dsh-bazaar/state'),
    'GET',
    '/dsh-bazaar/state?sessionId=s1',
  )
  assert.equal(withDetector.body.state.mnemon.available, true)
  assert.equal(withDetector.body.state.mnemon.version, '0.5.52')
})

test('a failing mnemon detector degrades to unavailable instead of failing the route', async () => {
  const { routes } = makeHarness({
    mnemon: async () => {
      throw new Error('EACCES: permission denied')
    },
  })
  const result = await call<{
    state: { mnemon: { available: boolean }; expert: { displayName: string } }
  }>(routes.get('/dsh-bazaar/state'), 'GET', '/dsh-bazaar/state?sessionId=s1')
  assert.equal(result.status, 200)
  assert.equal(result.body.state.mnemon.available, false)
  // 其余字段不能被这次失败带塌。
  assert.equal(result.body.state.expert.displayName, '演示专家')
})

test('账号登录显式传非法 region 时由服务端以 BAZAAR_PARAM_INVALID 拒绝，缺省则走默认官方认证入口', async () => {
  const { routes, calls } = makeHarness()
  const handler = routes.get('/dsh-bazaar/accounts/action')
  assert.equal(typeof handler, 'function')

  const badCase = await call<{
    code: string
    field: string
    admitted: string[]
  }>(handler, 'POST', '/dsh-bazaar/accounts/action', {
    action: 'start',
    region: 'CN',
  })
  assert.equal(badCase.status, 400)
  assert.equal(badCase.body.code, 'BAZAAR_PARAM_INVALID')
  assert.equal(badCase.body.field, 'region')
  assert.deepEqual(badCase.body.admitted, ['cn', 'global'])

  const bogus = await call<{ field: string; message: string }>(
    handler,
    'POST',
    '/dsh-bazaar/accounts/action',
    {
      action: 'start',
      region: 'mars',
    },
  )
  assert.equal(bogus.status, 400)
  assert.equal(bogus.body.field, 'region')
  assert.match(bogus.body.message, /"mars"/)

  // 反向控制：两次被拒期间账号服务一次都没被调用。
  assert.deepEqual(
    calls.filter((entry) => entry[0] === 'accounts.start'),
    [],
  )

  // 零表单一键认证：缺省 region 自动走 cn 官方认证入口
  const defaultStart = await call<{ ok: boolean; region: string }>(
    handler,
    'POST',
    '/dsh-bazaar/accounts/action',
    {
      action: 'start',
    },
  )
  assert.equal(defaultStart.status, 200)
  assert.equal(defaultStart.body.ok, true)
  assert.equal(defaultStart.body.region, 'cn')
  assert.deepEqual(
    calls.filter((entry) => entry[0] === 'accounts.start'),
    [['accounts.start', 'cn']],
  )
})

test('SessionManager.clear({ keepActive: true }) 退出专家但保留会话活跃来源（含默认清空反向控制）', async () => {
  const { SessionManager } = await import('../dist/core/session.js')
  const { tempDirSync } = await import('./temp.ts')
  const dir = tempDirSync('bz-clear-keep-')
  const manager = new SessionManager({
    ctx: {
      agents: { get: () => undefined, list: () => [] },
      skills: {
        list: async () => [],
        snapshot: async () => ({ skills: [], complete: true }),
        get: async () => undefined,
        registerProvider: () => () => {},
      },
      logger: { info() {}, warn() {} },
    } as unknown as HostContext,
    config: { dataDir: dir, providerId: 'workbuddy' },
  })
  await manager.writeActive('s-keep', ['workbuddy'])
  const keepView = await manager.clear('s-keep', { keepActive: true })
  assert.deepEqual(keepView.activeProviders, ['workbuddy'], 'keepActive=true 必须保留活跃来源')
  assert.equal(keepView.expert, null)

  // 反向控制：默认 clear 仍清空 activeProviders。
  const dropView = await manager.clear('s-keep')
  assert.deepEqual(dropView.activeProviders, [])
})

test('OAuth 回调路由：真实会话表走完 pending→code-received，且回 HTML 不是 JSON', async () => {
  const { createOAuthSessions, newState } = await import('../dist/core/oauth-session.js')
  const oauthSessions = createOAuthSessions()
  const state = newState()
  oauthSessions.create({
    state,
    providerId: 'workbuddy',
    connectorId: 'qq-mail',
    verifier: 'v'.repeat(43),
    clientId: 'client-1',
    redirectUri: 'http://127.0.0.1:3000/dsh-bazaar/oauth/callback',
    authorizeUrl: 'https://example.test/authorize?state=' + state,
  })
  const { routes } = makeHarness({ oauthSessions })
  const handler = routes.get('/dsh-bazaar/oauth/callback')
  assert.equal(typeof handler, 'function', 'oauthSessions 给定时必须注册回调路由')

  const response = mockResponse()
  await handler!(mockRequest('GET', `/dsh-bazaar/oauth/callback?state=${state}&code=abc`), response)
  assert.equal(response.statusCode, 200)
  assert.match(String(response.headers['content-type'] ?? ''), /text\/html/)
  assert.match(response.body, /授权成功/)
  // 反向控制：回调页绝不能把 code 回显出来（授权码是一次性的，出现在页面/历史里就等于泄露）。
  assert.equal(response.body.includes('abc'), false, '回调页不得回显授权码')
  assert.equal(oauthSessions.status(state)?.status, 'code-received')
})

test('OAuth 回调路由：state 不匹配回 400，且不泄露是哪一步失败', async () => {
  const { createOAuthSessions } = await import('../dist/core/oauth-session.js')
  const oauthSessions = createOAuthSessions()
  const { routes } = makeHarness({ oauthSessions })
  const handler = routes.get('/dsh-bazaar/oauth/callback')
  assert.ok(handler !== undefined)

  const response = mockResponse()
  await handler(mockRequest('GET', '/dsh-bazaar/oauth/callback?state=bogus&code=abc'), response)
  assert.equal(response.statusCode, 400)
  assert.match(response.body, /无法识别/)
  // 反向控制：文案里不该出现「state 池里没有」这类能帮攻击者定位的消息。
  assert.equal(/bogus/.test(response.body), false)
})

test('OAuth 回调路由：只接受 GET；POST 回 405 HTML', async () => {
  const { createOAuthSessions } = await import('../dist/core/oauth-session.js')
  const { routes } = makeHarness({ oauthSessions: createOAuthSessions() })
  const handler = routes.get('/dsh-bazaar/oauth/callback')
  assert.ok(handler !== undefined)

  const response = mockResponse()
  await handler(mockRequest('POST', '/dsh-bazaar/oauth/callback?state=x', {}), response)
  assert.equal(response.statusCode, 405)
  assert.match(String(response.headers['content-type'] ?? ''), /text\/html/)
})

test('OAuth 回调路由：未注入 oauthSessions 时不注册（不留下一条答 500 的空路由）', () => {
  const { routes } = makeHarness()
  assert.equal(routes.has('/dsh-bazaar/oauth/callback'), false)
})

test('onWebServer 回填宿主实例：redirectUriFor 才拿得到 origin', async () => {
  let captured: (WebServerService & { getOrigin?: () => string }) | undefined
  makeHarness({
    onWebServer: (server) => {
      captured = server as WebServerService & { getOrigin?: () => string }
    },
  })
  assert.equal(typeof captured?.getOrigin, 'function')
  assert.equal(captured?.getOrigin?.(), 'http://127.0.0.1:3000')
})

test('SessionManager.readActive 在只读 loadState 后仍识别全新会话为 undefined，显式写 [] 后返回 []', async () => {
  const { SessionManager } = await import('../dist/core/session.js')
  const { tempDirSync } = await import('./temp.ts')
  const dir = tempDirSync('bz-read-active-race-')
  const manager = new SessionManager({
    ctx: {
      agents: { get: () => undefined, list: () => [] },
      skills: {
        list: async () => [],
        snapshot: async () => ({ skills: [], complete: true }),
        get: async () => undefined,
        registerProvider: () => () => {},
      },
      logger: { info() {}, warn() {} },
    } as unknown as HostContext,
    config: { dataDir: dir, providerId: 'workbuddy' },
  })
  // 模拟前端并发调用 GET /state 先于 GET /providers：只读 loadState 会把 revision=0 放进内存缓存。
  await manager.loadState('s-fresh')
  assert.equal(
    await manager.readActive('s-fresh'),
    undefined,
    '只读 loadState 不得把全新会话误判成已初始化',
  )

  // 显式清空写入磁盘（revision>=1）后，readActive 必须返回 [] 尊重用户选择。
  await manager.writeActive('s-fresh', [])
  assert.deepEqual(await manager.readActive('s-fresh'), [])
})

test('connectors/session：控制器缺失与缺 sessionId 是两个不同的答案', async () => {
  // 控制器没注入：宿主没挂连接器插件。这不是「你没带 sessionId」——
  // 此前两者并成一个 if，两者都回 400「sessionId is required」，排查会往错的参数上找。
  const missing = makeHarness({ connectors: undefined })
  const missingHandler = missing.routes.get('/dsh-bazaar/connectors/session')
  const unavailable = await call(missingHandler, 'POST', '/dsh-bazaar/connectors/session', {
    sessionId: 'sess-1',
    disabled: [],
  })
  assert.equal(unavailable.status, 200)
  assert.deepEqual(unavailable.body, { ok: false, error: 'connector controller unavailable' })
  assert.equal(
    missing.calls.some((entry) => entry[0] === 'setConnectorsSession'),
    false,
  )

  // 控制器在，但没带会话：现在才轮到 400 + sessionId is required。
  const calls: Array<[string, ...unknown[]]> = []
  const controller = {
    setSession(sessionId: string, disabled: unknown) {
      calls.push(['setConnectorsSession', sessionId, disabled])
      return Array.isArray(disabled) ? (disabled as string[]) : []
    },
    // 成功后这条路由还要回 `panelState()`，面板状态会向控制器要停用表与视图；
    // 桩只要形状够用即可（真实语义由 connector-* 那组用例守着）。
    disabledOf() {
      return []
    },
    connectorViews() {
      return { items: [], total: 0 }
    },
    states() {
      return {}
    },
    pendingOperations() {
      return []
    },
  } as unknown as WebUiDeps['connectors']
  const wired = makeHarness({ connectors: controller })
  const handler = wired.routes.get('/dsh-bazaar/connectors/session')
  const badRequest = await call(handler, 'POST', '/dsh-bazaar/connectors/session', { disabled: [] })
  assert.equal(badRequest.status, 400)
  assert.deepEqual(badRequest.body, { ok: false, error: 'sessionId is required' })

  // 反向控制：同一控制器 + 合法会话必须真的写进去，而不是被闸门连坐拦下。
  const accepted = await call(handler, 'POST', '/dsh-bazaar/connectors/session', {
    sessionId: 'sess-2',
    disabled: ['amap'],
  })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.ok, true)
  assert.deepEqual(accepted.body.disabled, ['amap'])
  assert.deepEqual(calls, [['setConnectorsSession', 'sess-2', ['amap']]])
})
