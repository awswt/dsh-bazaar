// 会话门控的真实路径：controller.init() 注册生命周期钩子，
// pre-step 时把"停用的连接器工具"用 agent 作用域的 tools.restrict 藏掉。
// 这条链路一旦断掉，插件所有状态显示都正常，但模型照样能调到已停用的工具。
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  createConnectorController,
  type ConnectorProviderGate,
  type ConnectorSessionStore,
  type ConnectorToolsServiceLike,
} from '../dist/core/connectors.js'
import { tempDir } from './temp.ts'

type EventListener = (...args: unknown[]) => unknown

interface BuildOptions {
  providerGate?: ConnectorProviderGate
  sessionStore?: ConnectorSessionStore
}

async function build(options: BuildOptions = {}) {
  const root = await tempDir('bz-gate-')
  const profileDir = path.join(root, 'profile')
  const dataDir = path.join(root, 'data')
  await fs.mkdir(profileDir, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  const patchFile = path.join(profileDir, 'cordis.patch.yml')
  const catalogFile = path.join(root, 'mcp_connector.json')
  await fs.writeFile(patchFile, '[]')
  // 装机插件连接器：dsh-mcp-connector 同时提供 mcp_connector_* 管理工具，
  // 又是全部 mcp__<server>__ 工具的宿主。它不属于任何一家库。
  const pluginRoot = path.join(profileDir, 'node_modules', 'dsh-mcp-connector')
  await fs.mkdir(path.join(pluginRoot, 'lib'), { recursive: true })
  await fs.writeFile(
    path.join(pluginRoot, 'package.json'),
    JSON.stringify({ name: 'dsh-mcp-connector', version: '1.0.0', dsh: { connector: true } }),
  )
  await fs.writeFile(
    path.join(pluginRoot, 'lib', 'index.js'),
    ["name: 'mcp_connector_status'", "name: 'mcp_connector_tools_list'"].join('\n'),
  )
  await fs.writeFile(
    catalogFile,
    JSON.stringify({
      unit: { name: 'mcp_connector', version: 1 },
      tables: {
        catalog: {
          remote: {
            connectors: [
              {
                id: 'amap',
                name: '高德地图',
                auth: { mode: 'none' },
                servers: [
                  { serverName: 'amap', transport: 'stdio', command: 'npx', args: ['-y', 'x'] },
                ],
              },
            ],
          },
        },
      },
    }),
  )

  const pluginTools: ConnectorToolsServiceLike = {
    schemas: () => [
      { name: 'mcp__amap__maps_weather' },
      { name: 'mcp__amap__maps_geo' },
      { name: 'mcp_connector_status' },
      { name: 'mcp_connector_tools_list' },
      { name: 'bazaar_helper' },
    ],
  }
  const agentRestrict: string[][] = []
  const agentTools: ConnectorToolsServiceLike = {
    restrict(patch) {
      agentRestrict.push((patch.deny ?? []).slice())
      return () => {
        agentRestrict.push(['__disposed__'])
      }
    },
  }
  const handlers = new Map<string, EventListener[]>()
  const ctx = {
    on(event: string, fn: EventListener) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
    },
    get(name: string) {
      return name === 'tools' ? pluginTools : undefined
    },
    logger: { warn() {} },
  }
  const controller = createConnectorController(ctx, {
    profileDir,
    dataDir,
    patchFile,
    catalogFile,
    probeTimeoutMs: 20,
    probeIntervalMs: 5,
    ...(options.providerGate !== undefined ? { providerGate: options.providerGate } : {}),
    ...(options.sessionStore !== undefined ? { sessionStore: options.sessionStore } : {}),
  })
  controller.init()
  const agent = {
    id: 'sess-gate',
    ctx: { get: (name: string) => (name === 'tools' ? agentTools : undefined) },
  }
  const preStep = handlers.get('agent/pre-step') ?? []
  return { controller, agent, preStep, agentRestrict, handlers }
}

test('init() registers the connector lifecycle hooks', async () => {
  const { controller, handlers, preStep } = await build()
  for (const event of ['agent/created', 'agent/disposed', 'agent/pre-step', 'tools/change']) {
    assert.equal(handlers.get(event)?.length, 1, `missing hook for ${event}`)
  }
  assert.equal(preStep.length, 1)
  controller.dispose()
})

test('disabling a connector hides its tools from the agent scope at pre-step', async () => {
  const { controller, agent, preStep, agentRestrict } = await build()
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  const step = async () => hook({ agent, messages: [] }, () => {})

  await step()
  assert.deepEqual(agentRestrict, [] as string[], 'nothing disabled yet, so no restriction')

  await controller.setEnabled('amap', false)
  await step()
  assert.equal(agentRestrict.length, 1)
  assert.deepEqual(agentRestrict[0]?.sort(), ['mcp__amap__maps_geo', 'mcp__amap__maps_weather'])

  await controller.setEnabled('amap', true)
  await step()
  assert.deepEqual(
    agentRestrict.at(-1),
    ['__disposed__'],
    're-enabling must release the restriction',
  )
  controller.dispose()
})

test('provider gate: active provider keeps tools, inactive hides them, empty active set hides none', async () => {
  let active = ['workbuddy']
  const { controller, agent, preStep, agentRestrict } = await build({
    providerGate: {
      defaultProviderId: 'workbuddy',
      activeProvidersOf: () => active,
    },
  })
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  const step = async () => hook({ agent, messages: [] }, () => {})

  // 活跃且无停用：无 deny。
  await step()
  assert.deepEqual(agentRestrict, [] as string[])

  // 未活跃：整库工具一次 restrict 全进 deny。
  active = ['other-provider']
  await step()
  assert.equal(agentRestrict.length, 1)
  assert.deepEqual(agentRestrict[0]?.sort(), ['mcp__amap__maps_geo', 'mcp__amap__maps_weather'])

  // 切回活跃：restrict 被释放。
  active = ['workbuddy']
  await step()
  assert.deepEqual(agentRestrict.at(-1), ['__disposed__'])
  controller.dispose()
})

test('provider gate: active provider still hides session-disabled connector', async () => {
  const { controller, agent, preStep, agentRestrict } = await build({
    providerGate: {
      defaultProviderId: 'workbuddy',
      activeProvidersOf: () => ['workbuddy'],
    },
  })
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  const step = async () => hook({ agent, messages: [] }, () => {})

  await controller.setEnabled('amap', false)
  await step()
  assert.deepEqual(agentRestrict[0]?.sort(), ['mcp__amap__maps_geo', 'mcp__amap__maps_weather'])
  controller.dispose()
})

// ---------------------------------------------------------- 装机插件与 provider 门控
//
// 真机事故：会话只勾了豆包库，默认的 workbuddy 库失活；dsh-mcp-connector 这类
// 装机插件被当成 workbuddy 的连接器整库 deny，它名下的全部 mcp__<server>__ 工具
// 从会话里消失——面板显示「已连接、26 个工具」，模型却一个也调不到。
// 插件连接器不属于任何一家库：provider 活跃与否不能收窄它，只有会话级/全局
// 停用可以。

test('provider gate: 装机插件连接器不随默认库失活被 deny', async () => {
  const { controller, agent, preStep, agentRestrict } = await build({
    providerGate: {
      defaultProviderId: 'workbuddy',
      activeProvidersOf: () => ['doubao'],
    },
  })
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  await hook({ agent, messages: [] }, () => {})

  // 目录条目（amap）仍按 provider 归属收走；装机插件的工具必须留着。
  assert.equal(agentRestrict.length, 1)
  assert.deepEqual(agentRestrict[0]?.sort(), ['mcp__amap__maps_geo', 'mcp__amap__maps_weather'])
  controller.dispose()
})

test('provider gate: 会话停用装机插件只收它自己的工具，不吞宿主的 mcp__ 工具', async () => {
  const { controller, agent, preStep, agentRestrict } = await build({
    providerGate: {
      defaultProviderId: 'workbuddy',
      activeProvidersOf: () => ['workbuddy'],
    },
  })
  const hook = preStep[0]
  assert.ok(hook !== undefined)

  await controller.setEnabled('dsh-mcp-connector', false)
  await hook({ agent, messages: [] }, () => {})
  // 归属按前缀边界算：mcp_ 只接管 mcp_connector_*，不会把 mcp__ 一网打尽。
  assert.deepEqual(agentRestrict[0]?.sort(), ['mcp_connector_status', 'mcp_connector_tools_list'])
  controller.dispose()
})

test('the pre-step hook still calls next() when the gate throws', async () => {
  const { controller, preStep } = await build()
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  let called = false
  const broken = {
    id: 'sess-broken',
    ctx: {
      get() {
        throw new Error('agent scope already gone')
      },
    },
  }
  await hook({ agent: broken, messages: [] }, () => {
    called = true
  })
  assert.equal(called, true, 'a broken agent scope must not stall the step')
  controller.dispose()
})

// ---------------------------------------------------------------- 停用表落盘
//
// 内存表 `disabled` 是缓存，磁盘才是真相。这组用例守两件事：
// ① 面板关掉之后写盘（否则重启就忘）；② 重启后第一次门控能读回来
// （否则「显示已停用、实际还能调」——本插件最不该出现的一类错）。

/** 极小的落盘后端：一个对象就是一块盘。 */
function makeSessionStore(initial: Record<string, string[]> = {}) {
  const disk: Record<string, string[]> = { ...initial }
  const writes: Array<[string, string[]]> = []
  return {
    disk,
    writes,
    read: async (sessionId: string) => disk[sessionId] ?? [],
    write: async (sessionId: string, ids: string[]) => {
      writes.push([sessionId, [...ids]])
      if (ids.length === 0) delete disk[sessionId]
      else disk[sessionId] = [...ids]
      return { ok: true }
    },
  }
}

test('session gate: setSession writes through to the persistent store', async () => {
  const store = makeSessionStore()
  const { controller, agent, preStep } = await build({ sessionStore: store })
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  const step = async () => hook({ agent, messages: [] }, () => {})

  controller.setSession(agent.id, ['amap'])
  await step()
  // 写盘是副作用，不阻塞门控——所以这里等一轮微任务再断言，而不是同步断言。
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(store.writes, [[agent.id, ['amap']]])
  assert.deepEqual(store.disk[agent.id], ['amap'])
  controller.dispose()
})

test('session gate: a fresh controller rehydrates the disabled set from disk', async () => {
  const store = makeSessionStore({ 'sess-gate': ['amap'] })
  const { controller, agent, preStep, agentRestrict } = await build({ sessionStore: store })
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  const step = async () => hook({ agent, messages: [] }, () => {})

  // 门控必须等回灌完成再算，否则重启后头一轮会把已停用的工具放行。
  await step()
  assert.equal(agentRestrict.length, 1, 'persisted disabled connector must be denied after restart')
  assert.deepEqual(agentRestrict[0]?.sort(), ['mcp__amap__maps_geo', 'mcp__amap__maps_weather'])
  controller.dispose()
})

test('session gate: an unreadable store degrades to "nothing disabled", never to "deny everything"', async () => {
  const store: ConnectorSessionStore = {
    read: async () => {
      throw new Error('disk on fire')
    },
    write: async () => ({ ok: true }),
  }
  const { controller, agent, preStep, agentRestrict } = await build({ sessionStore: store })
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  const step = async () => hook({ agent, messages: [] }, () => {})

  await step()
  // 读失败的方向必须是「放行」：反过来会让一次 IO 抖动变成「工具全消失」。
  assert.deepEqual(agentRestrict, [], 'a broken store must not hide every tool')
  controller.dispose()
})

test('session gate: an empty persisted set is remembered, not re-read on every step', async () => {
  let reads = 0
  const store: ConnectorSessionStore = {
    read: async () => {
      reads += 1
      return []
    },
    write: async () => ({ ok: true }),
  }
  const { controller, agent, preStep } = await build({ sessionStore: store })
  const hook = preStep[0]
  assert.ok(hook !== undefined)
  const step = async () => hook({ agent, messages: [] }, () => {})

  await step()
  await step()
  await step()
  assert.equal(reads, 1, 'an empty result is still a result: 3 steps must not mean 3 disk reads')
  controller.dispose()
})

test('session gate: the panel can read the rehydrated set without knowing about hydration', async () => {
  // 面板路由用的是同步的 disabledOf()，而回灌是异步的。如果中间没人 await，
  // 重启之后面板会显示「都已启用」，但门控实际按磁盘内容在禁用——两边看到的
  // 不是同一份集合。disabledOfPersisted() 就是那个「同一处」。
  const store = makeSessionStore({ 'sess-gate': ['amap'] })
  const { controller } = await build({ sessionStore: store })

  // 反向控制：不 await 回灌的裸读此刻还是空的，说明这条用例真的在测回灌。
  assert.deepEqual([...controller.disabledOf('sess-gate')], [])
  assert.deepEqual(await controller.disabledOfPersisted('sess-gate'), ['amap'])
  // 回灌之后裸读也是对的：两条路最终指向同一份内存集合。
  assert.deepEqual([...controller.disabledOf('sess-gate')], ['amap'])
  controller.dispose()
})
