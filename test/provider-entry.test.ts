/**
 * 插件入口侧的 provider 集合接线（任务 2.6 的「四处读同一份集合」在 src/index.ts 上的证明）。
 *
 * 上一批用例证的是 provider 层纯函数；这里证入口真的挂上了同一个实例：ctx.bazaar 四个方法、
 * 工具的 providers 动作与 provider 参数、HTTP 路由、配置里的 defaultProvider。假 ctx 参照
 * test/host-integration.ts 的形状，另加 webServer 注入。
 *
 * 注意工具的输出形状：bazaar_helper 返回的是 data 的 JSON 文本（引导错误才是纯文案），
 * 所以 callText() 拿原文、call() 尽力解析——两种都要断言，否则等于没测 execute 的出口。
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { sealJson } from '../dist/core/secret-seal.js'
import { apply } from '../dist/index.js'
import { REQUIRED_METHODS } from '../dist/provider/contract.js'
import { CODES } from '../dist/provider/errors.js'
import { PROVIDER_PREFIX, PROVIDER_ROUTES } from '../dist/provider/routes.js'
import { PROVIDER_ID as DOUBAO_PROVIDER_ID } from '../dist/providers/doubao/index.js'
import { PROVIDER_ID as BUILTIN_PROVIDER_ID } from '../dist/providers/workbuddy/index.js'
import type { PlainObject } from '../dist/types/common.js'
import type { HostContext, WebServerRoute } from '../dist/types/dsh-host.js'
import { tempDir } from './temp.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST = '127.0.0.1:3080'

interface BazaarProvidersHandle {
  register: (candidate: unknown) => Promise<PlainObject>
  unregister: (id: string) => Promise<PlainObject>
  list: () => Array<{ id: string; capabilities: Record<string, boolean>; displayName: string }>
  get: (id: string) => PlainObject
}

interface EntryHostCtx extends HostContext {
  bazaar?: {
    providers: BazaarProvidersHandle
  }
  registeredTool?: {
    execute: (args: PlainObject, context: { agent: unknown }) => Promise<unknown>
  }
  [key: string]: unknown
}

/**
 * 等内置 provider 的注册落定。
 *
 * apply() 里的注册是 `void register...().then(...)`：注册表把写路径串行化，第一条返回时
 * 第二条还在链上。轮询到「集合不再增长」为止（连续两次读数相同且非空即认为落定），
 * 超时则原样返回让断言自己报出真实快照——不在这里吞掉失败。
 */
async function settleProviders(
  hostCtx: EntryHostCtx,
  options: { timeoutMs?: number } = {},
): Promise<string[]> {
  const deadline = Date.now() + (options.timeoutMs ?? 1000)
  const read = (): string[] => {
    try {
      return hostCtx.bazaar?.providers.list().map((p) => p.id) ?? []
    } catch {
      return []
    }
  }
  let previous: string[] = []
  while (Date.now() < deadline) {
    const current = read()
    if (current.length > 0 && current.length === previous.length) return current
    previous = current
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return read()
}

type HarnessConfig = NonNullable<Parameters<typeof apply>[1]> & {
  ctxWrap?: (base: EntryHostCtx) => EntryHostCtx
}

type FakeEntryRequest =
  | (Readable & { method: string; url: string; headers: Record<string, string> })
  | { method: string; url: string; headers: Record<string, string> }

async function harness(config: HarnessConfig = {}) {
  const dataDir = await tempDir('bz-provider-entry-')
  const routes = new Map<string, (req: unknown, res: unknown) => unknown>()
  const notices: string[] = []
  const agent = {
    id: 'sess-provider',
    session: { header: { cwd: process.cwd() } },
    ctx: {
      async plugin() {
        return { async dispose() {} }
      },
    },
  }
  const ctx: EntryHostCtx = {
    tools: {
      register(definition) {
        ctx.registeredTool = definition as EntryHostCtx['registeredTool']
      },
    },
    agents: {
      get: (id) => (id === agent.id ? (agent as unknown as never) : undefined),
      list: () => [agent as unknown as never],
    },
    systemPrompt: { section: () => () => {} },
    skills: {
      async list() {
        return []
      },
      async snapshot() {
        return { skills: [], complete: true }
      },
      registerProvider: () => () => {},
    },
    get: ((name: string) => {
      if (name === 'commands') return { register() {} }
      return undefined
    }) as HostContext['get'],
    inject(deps, fn) {
      if (deps.includes('webServer') === false) return
      fn({
        webServer: {
          register(spec: WebServerRoute) {
            const key = String(spec.kind ?? 'exact') + ' ' + spec.path
            routes.set(key, spec.handler as (req: unknown, res: unknown) => unknown)
            return () => routes.delete(key)
          },
        },
      })
    },
    on() {},
    effect(cb) {
      cb()
      return () => {}
    },
    logger: { info() {}, warn: (message) => notices.push(String(message)) },
  }
  // ctxWrap 默认是恒等：绝大多数用例测的是 provider 层接线，不关心宿主 ctx 的 set 语义。
  // 只有「provide 声明」那条用例传 cordisLikeCtx 进来，把宿主 Proxy 的行为补上。
  const hostCtx = config.ctxWrap ? config.ctxWrap(ctx) : ctx
  const { ctxWrap: _ignored, ...pluginConfig } = config
  apply(hostCtx, {
    dataDir,
    authMode: 'none',
    fetchImpl: (async () => {
      throw new Error('offline fixture: these cases never reach upstream')
    }) as typeof fetch,
    ...pluginConfig,
  })

  // 两个内置库的注册挂在注册表的串行链上（`void register...().then(...)`），apply() 返回时
  // 它们只落定了第一条。用例若立刻读 list()，拿到的是「一半就绪」的快照——实测全量跑时
  // 偶发能看到两条、单文件跑时只看到 workbuddy，这就是竞态，不是断言写错。
  // 这里等到链上不再增长（或超时）再交给用例：产品语义是「启动即可见」，测试就该等它就绪，
  // 而不是把断言放宽成「至少有一个」。
  await settleProviders(hostCtx)

  const callText = async (args: PlainObject): Promise<string> => {
    assert.ok(ctx.registeredTool !== undefined)
    return String(await ctx.registeredTool.execute(args, { agent }))
  }
  const call = async (args: PlainObject): Promise<PlainObject> => {
    const text = await callText(args)
    return text.startsWith('{') || text.startsWith('[')
      ? (JSON.parse(text) as PlainObject)
      : { text: text }
  }

  const requestFor = (body: unknown): FakeEntryRequest => {
    const stream = new Readable({ read() {} }) as Readable & {
      method: string
      url: string
      headers: Record<string, string>
    }
    stream.method = 'POST'
    stream.url = PROVIDER_ROUTES.active
    stream.headers = { host: HOST }
    setImmediate(() => {
      stream.push(JSON.stringify(body))
      stream.push(null)
    })
    return stream
  }

  const reply = async (key: string, request: FakeEntryRequest) => {
    const handler = routes.get(key)
    assert.ok(handler, 'route must exist: ' + key)
    const chunks: string[] = []
    const response = {
      status: undefined as number | undefined,
      writeHead(status: number) {
        response.status = status
      },
      end(payload?: unknown) {
        chunks.push(String(payload ?? ''))
      },
      get text() {
        return chunks.join('')
      },
      json<T = PlainObject>(): T {
        return JSON.parse(chunks.join('')) as T
      },
    }
    await handler(request, response)
    return response
  }

  const getRequest = (urlPath: string): FakeEntryRequest => ({
    method: 'GET',
    url: urlPath,
    headers: { host: HOST },
  })

  return {
    ctx: hostCtx,
    agent,
    call,
    callText,
    reply,
    requestFor,
    getRequest,
    routes,
    notices,
    dataDir,
  }
}

/** 契约完整、离线可用的示例 provider：五域全声明，方法只返回固定值。 */
function demoProvider(id: string) {
  const asyncFn = async function () {
    return { items: [], total: 0 }
  }
  return {
    apiVersion: 1,
    id: id,
    displayName: 'ACME 专家库',
    capabilities: {
      expertMarket: true,
      skillMarket: true,
      memoryMarket: true,
      connectorMarket: true,
      account: true,
    },
    impl: {
      expertMarket: { listExperts: asyncFn, getExpert: asyncFn },
      skillMarket: { listSkills: asyncFn, installSkill: asyncFn },
      memoryMarket: { listMemorySkills: asyncFn, searchMemory: asyncFn },
      connectorMarket: { listConnectors: asyncFn, getConnector: asyncFn, connectorAction: asyncFn },
      account: { listAccounts: asyncFn, accountAction: asyncFn },
    },
  }
}

function providersOf(ctx: EntryHostCtx): BazaarProvidersHandle {
  assert.ok(ctx.bazaar?.providers !== undefined)
  return ctx.bazaar.providers
}

test('apply() 挂出 ctx.bazaar 的四个方法，注册即可被列举', async () => {
  const setup = await harness()
  const providers = providersOf(setup.ctx)
  assert.equal(typeof providers.register, 'function')
  assert.equal(typeof providers.unregister, 'function')
  assert.equal(typeof providers.list, 'function')
  assert.equal(typeof providers.get, 'function')
  // 2.7 起 apply() 会自注册内置 workbuddy provider；1.2.0 起再并列自注册豆包。
  // 两个内置库走的是同一条 register（同一套校验、同一份 onChange），不是直插内部表。
  const initial = providers.list()
  assert.deepEqual(
    initial.map((p) => p.id),
    [BUILTIN_PROVIDER_ID, DOUBAO_PROVIDER_ID],
    '内置库必须注册且排在首位：' + JSON.stringify(initial),
  )
  assert.ok(initial[0] !== undefined)
  assert.deepEqual(
    Object.keys(initial[0].capabilities).sort(),
    Object.keys(REQUIRED_METHODS).sort(),
  )
  assert.equal(
    setup.notices.some((line) => line.includes('内置 provider')),
    false,
    '内置自注册不该失败：' + setup.notices.join('\n'),
  )
  const registered = await providers.register(demoProvider('acme'))
  assert.equal(registered.ok, true, JSON.stringify(registered))
  assert.deepEqual(
    providers.list().map((p) => p.id),
    [BUILTIN_PROVIDER_ID, DOUBAO_PROVIDER_ID, 'acme'],
  )
  assert.equal(providers.get('acme').ok, true)
  assert.equal(providers.get('ghost').code, CODES.PROVIDER_UNKNOWN)
  assert.equal(Object.prototype.hasOwnProperty.call(providers.get('acme').provider, 'impl'), false)
})

test('契约不合法的注册经 ctx.bazaar 被拒，且不进入列举', async () => {
  const setup = await harness()
  const providers = providersOf(setup.ctx)
  assert.equal(
    (await providers.register({ ...demoProvider('bad1'), apiVersion: 2 })).code,
    CODES.PROVIDER_API_VERSION,
  )
  assert.equal((await providers.register(demoProvider('../evil'))).code, CODES.PROVIDER_INVALID_ID)
  assert.deepEqual(
    providers.list().map((p) => p.id),
    [BUILTIN_PROVIDER_ID, DOUBAO_PROVIDER_ID],
    '被拒的注册不占位，集合里只剩两个内置库',
  )
})

test('工具的 providers 动作与 GET /dsh-bazaar/providers 读同一集合', async () => {
  const setup = await harness()
  await providersOf(setup.ctx).register(demoProvider('acme'))
  const viaTool = (await setup.call({ action: 'providers' })) as {
    items: Array<{
      id: string
      displayName: string
      capabilities: Record<string, boolean>
      active: boolean
    }>
    activeProviders: string[]
    defaultProvider: string
  }
  const acme = viaTool.items.find((p) => p.id === 'acme')
  assert.ok(acme !== undefined)
  assert.equal(acme.displayName, 'ACME 专家库')
  assert.deepEqual(Object.keys(acme.capabilities).sort(), Object.keys(REQUIRED_METHODS).sort())
  assert.equal(acme.active, false, '未选择时是空态，不是默认激活')
  assert.equal(viaTool.defaultProvider, '')
  const url = new URL(PROVIDER_ROUTES.list, 'http://' + HOST)
  url.searchParams.set('sessionId', setup.agent.id)
  const viaRoute = await setup.reply(
    'exact ' + PROVIDER_ROUTES.list,
    setup.getRequest(url.pathname + url.search),
  )
  assert.equal(viaRoute.status, 200, viaRoute.text)
  const routeJson = viaRoute.json<{ items: unknown[]; activeProviders: string[] }>()
  assert.deepEqual(routeJson.items, viaTool.items, '两处集合必须逐字段相同')
  assert.deepEqual(routeJson.activeProviders, viaTool.activeProviders)
})

test('provider 参数非法或未注册时各回各码，且不带 JSON 数据', async () => {
  const setup = await harness()
  await providersOf(setup.ctx).register(demoProvider('acme'))
  const unknown = await setup.callText({ action: 'status', provider: 'ghost' })
  assert.ok(unknown.includes(CODES.PROVIDER_UNKNOWN), unknown)
  // 可选项必须出现在文案里：工具入口只透出 code + message，光靠信封字段调用方看不到该改成什么。
  assert.ok(unknown.includes('acme'), '未注册要把已注册的可选项说出去：' + unknown)
  const illegal = await setup.callText({ action: 'status', provider: '../acme' })
  assert.ok(illegal.includes(CODES.PROVIDER_INVALID_ID), illegal)
  // 合法 provider 不拦：走的是既有 action 的正常路径。
  const fine = await setup.callText({ action: 'status', provider: 'acme' })
  assert.equal(fine.includes(CODES.PROVIDER_UNKNOWN), false, fine.slice(0, 200))
})

test('POST /dsh-bazaar/providers/active 写入后，工具侧立刻看到 active', async () => {
  const setup = await harness()
  await providersOf(setup.ctx).register(demoProvider('acme'))
  const written = await setup.reply(
    'exact ' + PROVIDER_ROUTES.active,
    setup.requestFor({ sessionId: setup.agent.id, activeProviders: ['acme'] }),
  )
  assert.equal(written.status, 200, written.text)
  assert.deepEqual(written.json().activeProviders, ['acme'])
  const seen = (await setup.call({ action: 'providers' })) as {
    activeProviders: string[]
    items: Array<{ id: string; active: boolean }>
  }
  assert.deepEqual(seen.activeProviders, ['acme'], '写入后工具侧必须立刻可见（同一个实例）')
  assert.equal(seen.items.find((p) => p.id === 'acme')?.active, true)
})

test('活跃集写入被拒时不落半份，工具侧仍是空态', async () => {
  const setup = await harness()
  await providersOf(setup.ctx).register(demoProvider('acme'))
  const bad = await setup.reply(
    'exact ' + PROVIDER_ROUTES.active,
    setup.requestFor({ sessionId: setup.agent.id, activeProviders: ['acme', 'ghost'] }),
  )
  assert.equal(bad.status, 400, bad.text)
  assert.equal(bad.json().code, CODES.PROVIDER_UNKNOWN)
  const seen = await setup.call({ action: 'providers' })
  assert.deepEqual(seen.activeProviders, [])
})

test('defaultProvider 指向未注册 id：回落首个已注册并留下 warn 提示', async () => {
  const setup = await harness({ defaultProvider: 'ghost' })
  await providersOf(setup.ctx).register(demoProvider('acme'))
  const seen = (await setup.call({ action: 'providers' })) as {
    activeProviders: string[]
    items: Array<{ id: string; active: boolean }>
  }
  // 首个已注册是内置 workbuddy（自注册早于本用例的 acme），回落目标随之变成它。
  assert.deepEqual(seen.activeProviders, [BUILTIN_PROVIDER_ID])
  assert.equal(seen.items.find((p) => p.id === BUILTIN_PROVIDER_ID)?.active, true)
  assert.equal(
    setup.notices.some((line) => line.includes('ghost')),
    true,
    setup.notices.join('\n'),
  )
})

test('经 ctx.bazaar 注销 provider 后，列举与活跃集同步收缩', async () => {
  const setup = await harness()
  const providers = providersOf(setup.ctx)
  await providers.register(demoProvider('acme'))
  await providers.register(demoProvider('other'))
  await setup.reply(
    'exact ' + PROVIDER_ROUTES.active,
    setup.requestFor({ sessionId: setup.agent.id, activeProviders: ['acme', 'other'] }),
  )
  const result = await providers.unregister('acme')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(
    providers.list().map((p) => p.id),
    [BUILTIN_PROVIDER_ID, DOUBAO_PROVIDER_ID, 'other'],
    '注销只摘掉 acme，两个内置库与 other 原样保留',
  )
  const seen = await setup.call({ action: 'providers' })
  assert.deepEqual(seen.activeProviders, ['other'], '注销后该会话不再向 acme 派发')
})

/**
 * 宿主 cordis 的 ctx 是 Proxy：往未声明的属性上 set 会直接抛
 * `cannot set property "<name>" without provide`，而 apply() 是同步执行的——抛出去等于
 * 整个插件加载失败（路由、工具、会话状态全都不会挂上，面板两处报「读取失败」）。
 * 所以 apply() 必须走 ctx.provide() 声明服务，不能裸赋值。这个假 ctx 把那条语义抄过来：
 * 有 provide 就先声明、声明过才允许赋值，否则 Proxy 的 set trap 抛错。
 */
function cordisLikeCtx(base: EntryHostCtx): EntryHostCtx {
  const declared = new Set<string>()
  const target: EntryHostCtx = {
    ...base,
    provide(name: string, value: unknown) {
      declared.add(name)
      target[name] = value
      return () => {}
    },
  }
  return new Proxy(target, {
    set(obj, prop, value) {
      if (typeof prop === 'symbol' || prop in obj || declared.has(prop)) {
        obj[prop as string] = value
        return true
      }
      throw new Error(`cannot set property "${String(prop)}" without provide`)
    },
  })
}

test('apply() 在 cordis 风格 ctx 上走 provide 声明 bazaar，不裸赋值', async () => {
  // 反证先跑：未被 provide 声明过的名字，set 必须抛（否则这套假 ctx 复现不了宿主语义，
  // 下面的正向断言就变成空转）。用独立实例，避免 apply() 的声明把这条反证提前满足掉。
  const probe = cordisLikeCtx({} as EntryHostCtx)
  assert.throws(
    () => {
      probe.bazaar = {} as EntryHostCtx['bazaar']
    },
    /cannot set property "bazaar" without provide/,
    '假 ctx 必须复现宿主的 set trap 语义，否则这条用例是空转',
  )
  // 正向：apply() 没被中途抛错打断，且服务、路由都在。
  const setup = await harness({ ctxWrap: cordisLikeCtx })
  const providers = providersOf(setup.ctx)
  assert.equal(typeof providers.register, 'function')
  assert.equal(providers.list()[0]?.id, BUILTIN_PROVIDER_ID)
  assert.ok(
    setup.routes.has('exact ' + PROVIDER_ROUTES.list),
    'apply() 没被中途抛错打断：路由必须注册到 webServer',
  )
})

test('provider 路由前缀与 src/core/webui.ts 的 PREFIX 同源', async () => {
  const webui = await fs.readFile(path.join(root, 'src', 'core', 'webui.ts'), 'utf8')
  const match = /const PREFIX = '([^']+)'/.exec(webui)
  assert.ok(match, 'src/core/webui.ts must keep one PREFIX constant')
  assert.equal(PROVIDER_PREFIX, String(match[1]) + '/providers')
})

test('三条入口共用同一实例：路由写入、工具读取、命令走同一条 run()', async () => {
  const setup = await harness()
  const providers = providersOf(setup.ctx)
  await providers.register(demoProvider('acme'))
  const listed = providers.list()
  const viaRoute = await setup.reply(
    'exact ' + PROVIDER_ROUTES.list,
    setup.getRequest(PROVIDER_ROUTES.list),
  )
  const viaTool = (await setup.call({ action: 'providers' })) as {
    items: Array<{ id: string }>
  }
  assert.deepEqual(
    viaRoute.json<{ items: Array<{ id: string }> }>().items.map((p) => p.id),
    listed.map((p) => p.id),
  )
  assert.deepEqual(
    viaTool.items.map((p) => p.id),
    listed.map((p) => p.id),
  )
})

test('安全隔离：bazaar_helper 工具与 WebUI 账号/连接器路由严禁暴露用户 PII、明文凭据或账密路径', async () => {
  const setup = await harness()
  const vaultRoot = path.join(setup.dataDir, 'providers', 'workbuddy', 'accounts')
  const cnDir = path.join(vaultRoot, 'cn')
  await fs.mkdir(cnDir, { recursive: true })
  const sealed = await sealJson(
    {
      account: {
        uid: 'uid-pii-secret-999',
        uin: '888777666',
        nickname: '绝不外泄昵称',
        avatarUrl: 'https://cdn.example/private-avatar.png',
      },
      auth: {
        accessToken: 'wb_tok_plaintext_forbidden',
        refreshToken: 'wb_ref_plaintext_forbidden',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        domain: 'www.codebuddy.cn',
      },
    },
    { keyDir: path.join(setup.dataDir, 'providers', 'workbuddy', 'vault') },
  )
  await fs.writeFile(
    path.join(cnDir, 'deadbeef01.json'),
    JSON.stringify({
      version: 2,
      accountId: 'deadbeef01',
      region: 'cn',
      refreshedAtMs: Date.now(),
      sealed,
    }),
    'utf8',
  )

  const checkNoLeak = (label: string, payload: unknown): void => {
    const serialized = JSON.stringify(payload)
    for (const forbidden of [
      'uid-pii-secret-999',
      '888777666',
      '绝不外泄昵称',
      'private-avatar.png',
      'wb_tok_plaintext_forbidden',
      'wb_ref_plaintext_forbidden',
      'deadbeef01.json',
      vaultRoot,
    ]) {
      assert.equal(serialized.includes(forbidden), false, `${label} 不得泄露 ${forbidden}`)
    }
  }

  checkNoLeak('bazaar_helper(status)', await setup.call({ action: 'status' }))
  checkNoLeak(
    'bazaar_helper(account list)',
    await setup.call({ action: 'account', accountAction: 'list' }),
  )
  checkNoLeak(
    'bazaar_helper(connector status)',
    await setup.call({ action: 'connector', connectorAction: 'status' }),
  )

  const accountsRes = await setup.reply(
    'exact /dsh-bazaar/accounts',
    setup.getRequest('/dsh-bazaar/accounts'),
  )
  assert.equal(accountsRes.status, 200)
  checkNoLeak('GET /dsh-bazaar/accounts', accountsRes.json())
})
