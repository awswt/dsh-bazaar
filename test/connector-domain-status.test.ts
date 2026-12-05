/**
 * 连接器状态词表的跨层一致性（契约词表 ↔ provider ↔ 分组层）。
 *
 * 这里要钉的是一个真实存在过的 bug：provider 按 `stateKey` 筛过一遍，分组层
 * （`src/provider/domains.ts`）又用自己那套 `connecting|connected|action-required|bound|
 * disconnected` 再筛一遍。两套词表没有一个交集，于是 `?status=connected` 先被 provider
 * 留下、再被分组层全部滤掉，HTTP 上永远返回空列表——空列表还会被读成「这个库没有已连接的
 * 条目」，比报错更难查。
 *
 * 所以本文件的三条断言构成一组反向控制：
 * 1. provider **正确实现** status 时，结果必须原样穿过分组层（旧代码在这里返回 0 条）。
 * 2. provider **完全没实现** status 时，分组层仍要按同一套词表筛对（复核兜底）。
 * 3. 不在契约里的词必须显式拒绝，不能静默返回空列表。
 *
 * 三条缺任何一条，词表分裂都能悄悄复活：只留 1，provider 漏实现就没人兜；只留 2，
 * 分组层可以自己另起一套词表；只留 3，非法词与「真的没有」还是分不清。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  createActiveProviderSet,
  type ActiveSetSessionAdapter,
} from '../dist/provider/active-set.js'
import {
  CONNECTOR_STATE_KEYS,
  CONNECTOR_STATUS_FILTERS,
  type ProviderContractInput,
} from '../dist/provider/contract.js'
import { createDomainDispatcher } from '../dist/provider/dispatch.js'
import { createDomainViews } from '../dist/provider/domains.js'
import { CODES } from '../dist/provider/errors.js'
import { createProviderRegistry, type RegistrySessionAdapter } from '../dist/provider/registry.js'
import type { FailEnvelope, OkEnvelope, PlainObject } from '../dist/types/common.js'

interface SessionPartition {
  activeProviders?: string[]
}

/** 会话适配器：注册表要 clearProvider，活跃集要 readActive/writeActive。 */
function sessionAdapter(
  initial: Record<string, SessionPartition> = {},
): RegistrySessionAdapter & ActiveSetSessionAdapter & { state: Map<string, SessionPartition> } {
  const state = new Map<string, SessionPartition>(Object.entries(initial))
  return {
    state,
    async readActive(sessionId) {
      const partition = state.get(sessionId)
      return partition === undefined ? undefined : partition.activeProviders
    },
    async writeActive(sessionId, ids) {
      const partition = state.get(sessionId) ?? {}
      state.set(sessionId, { ...partition, activeProviders: ids.slice() })
      return { ok: true, activeProviders: ids.slice() }
    },
    async clearProvider(providerId) {
      for (const [sessionId, partition] of state) {
        const next = { ...partition }
        next.activeProviders = (partition.activeProviders ?? []).filter(function (id) {
          return id !== providerId
        })
        state.set(sessionId, next)
      }
      return { ok: true, providerId }
    },
  }
}

function wiring(sessionId = 's1') {
  const session = sessionAdapter({ [sessionId]: { activeProviders: ['demo'] } })
  const registry = createProviderRegistry({ session })
  const active = createActiveProviderSet(registry, { session, defaultProvider: '' })
  const dispatcher = createDomainDispatcher(registry)
  const views = createDomainViews({ registry, active, dispatcher })
  return { session, registry, active, dispatcher, views, sessionId }
}

interface FakeConnectorItem {
  id: string
  name: string
  summary?: string
  stateKey?: string
  state?: string
  enabled?: boolean
}

/**
 * 假连接器 provider。
 *
 * `honoursStatus` 决定它是否自己实现 status 筛选——两种形态都要能正确穿过分组层：
 * - true：provider 先筛（真实 provider 的做法），分组层只能做幂等复核。
 * - false：provider 忽略 status（漏实现的库），分组层必须自己兜住。
 */
function connectorProvider(
  items: FakeConnectorItem[],
  options: { honoursStatus?: boolean } = {},
): ProviderContractInput & { calls: PlainObject[] } {
  const calls: PlainObject[] = []
  const honoursStatus = options.honoursStatus !== false
  return {
    calls,
    apiVersion: 1,
    id: 'demo',
    displayName: '示例库',
    capabilities: { connectorMarket: true },
    impl: {
      connectorMarket: {
        async listConnectors(params: PlainObject = {}) {
          calls.push(params)
          let listed = items.slice()
          if (honoursStatus) {
            const status = typeof params.status === 'string' ? params.status : ''
            if (status === 'enabled') listed = listed.filter((item) => item.enabled !== false)
            else if (status === 'disabled') listed = listed.filter((item) => item.enabled === false)
            else if (status !== '') {
              listed = listed.filter((item) => (item.stateKey ?? item.state) === status)
            }
          }
          return { items: listed, total: listed.length, source: 'live' }
        },
        async getConnector(params: PlainObject) {
          const hit = items.find((item) => item.id === params.id)
          if (hit === undefined) {
            return { ok: false, code: CODES.PARAM_INVALID, message: '没有 ' + String(params.id) }
          }
          return { item: hit }
        },
        async connectorAction() {
          return { ok: true }
        },
      },
    },
  }
}

const ITEMS: FakeConnectorItem[] = [
  {
    id: 'a',
    name: '已连接 A',
    summary: '已连接 A 的简介',
    stateKey: 'connected',
    state: 'connected',
    enabled: true,
  },
  {
    id: 'b',
    name: '需配置 B',
    summary: '需配置 B 的简介',
    stateKey: 'needs-config',
    state: 'needs-config',
    enabled: false,
  },
  {
    id: 'c',
    name: '授权中 C',
    summary: '授权中 C 的简介',
    stateKey: 'authorizing',
    state: 'authorizing',
    enabled: true,
  },
  {
    id: 'd',
    name: '外部管理 D',
    summary: '外部管理 D 的简介',
    stateKey: 'external',
    state: 'external',
    enabled: true,
  },
]

function idsOf(result: OkEnvelope | FailEnvelope): string[] {
  assert.equal(
    result.ok,
    true,
    (!result.ok ? result.message : undefined) ?? 'listConnectors 应该成功',
  )
  assert.ok(result.ok)
  const items = (result as { items?: Array<{ id: string }> }).items ?? []
  return items.map((item) => item.id).sort()
}

test('provider 自己实现了 status 时，结果必须原样穿过分组层（旧词表会把它滤成空）', async () => {
  const { registry, views, sessionId } = wiring()
  await registry.register(connectorProvider(ITEMS, { honoursStatus: true }))

  const connected = await views.listConnectors({ sessionId, status: 'connected' })
  // 反向控制：这条断言在「分组层另起一套词表」的实现下必然得到 []。
  assert.deepEqual(idsOf(connected), ['a'])

  const authorizing = await views.listConnectors({ sessionId, status: 'authorizing' })
  assert.deepEqual(idsOf(authorizing), ['c'])

  // 未筛时四条都在，证明上面不是「provider 本来就只返回一条」。
  assert.deepEqual(idsOf(await views.listConnectors({ sessionId })), ['a', 'b', 'c', 'd'])
})

test('provider 完全没实现 status 时，分组层按同一套词表兜住', async () => {
  const { registry, views, sessionId } = wiring()
  const provider = connectorProvider(ITEMS, { honoursStatus: false })
  await registry.register(provider)

  const connected = await views.listConnectors({ sessionId, status: 'connected' })
  assert.deepEqual(idsOf(connected), ['a'])
  // provider 收到了 status 参数（透传没丢），只是它自己没实现——这正是要靠复核兜的场景。
  assert.equal(provider.calls[0]?.status, 'connected')

  const disabled = await views.listConnectors({ sessionId, status: 'disabled' })
  assert.deepEqual(idsOf(disabled), ['b'])

  const enabled = await views.listConnectors({ sessionId, status: 'enabled' })
  assert.deepEqual(idsOf(enabled), ['a', 'c', 'd'])
})

test('七态词表与契约常量逐字一致，且老形状（只有 state、没有 stateKey）仍能筛', async () => {
  const legacy: FakeConnectorItem[] = [
    {
      id: 'old',
      name: '老形状',
      summary: '老形状的简介',
      state: 'session-disabled',
      enabled: true,
    },
  ]
  const { registry, views, sessionId } = wiring()
  await registry.register(connectorProvider(legacy, { honoursStatus: false }))

  const hit = await views.listConnectors({ sessionId, status: 'session-disabled' })
  assert.deepEqual(idsOf(hit), ['old'])

  // 七态逐条都能被分组层认出来——这条守着「词表被悄悄改名」。
  assert.deepEqual(
    CONNECTOR_STATE_KEYS,
    [
      'connectable',
      'needs-config',
      'authorizing',
      'connected',
      'session-disabled',
      'external',
      'unsupported',
    ],
    '契约词表变了就要同步 provider、分组层与两份文档',
  )
  assert.deepEqual(
    CONNECTOR_STATUS_FILTERS,
    [...CONNECTOR_STATE_KEYS, 'enabled', 'disabled'],
    'enabled/disabled 是与状态正交的开关位，必须单独列在后面',
  )
})

test('无简介目录项在列表层保留展示，page/pageSize 只返回当前页', async () => {
  const mixed: FakeConnectorItem[] = [
    { id: 'a', name: '有描述 A', summary: '简介 A' },
    { id: 'b', name: '无描述 B' },
    { id: 'c', name: '有描述 C', summary: '简介 C' },
    { id: 'd', name: '有描述 D', summary: '简介 D' },
  ]
  const { registry, views, sessionId } = wiring()
  await registry.register(connectorProvider(mixed))

  const page1 = await views.listConnectors({ sessionId, page: 1, pageSize: 2 })
  assert.deepEqual(idsOf(page1), ['a', 'b'])
  assert.ok(page1.ok)
  assert.equal(page1.total, 4, '无描述条目不得被剔除，总数应包含全部条目')
  assert.equal(page1.hasMore, true)

  const page2 = await views.listConnectors({ sessionId, page: 2, pageSize: 2 })
  assert.deepEqual(idsOf(page2), ['c', 'd'])
  assert.ok(page2.ok)
  assert.equal(page2.hasMore, false)

  // 反向控制：不传 pageSize 时返回全部条目（含无描述项），分页不是「永久截断」。
  const all = await views.listConnectors({ sessionId })
  assert.deepEqual(idsOf(all), ['a', 'b', 'c', 'd'])
})

test('不在契约里的 status 显式拒绝，不静默返回空列表', async () => {
  const { registry, views, sessionId } = wiring()
  await registry.register(connectorProvider(ITEMS))

  // 'bound' 是旧词表里的词，现在必须被拒——静默返回 [] 会让「词写错了」看起来像「没有」。
  const bad = await views.listConnectors({ sessionId, status: 'bound' })
  assert.equal(bad.ok, false)
  assert.ok(!bad.ok)
  assert.equal(bad.code, CODES.PARAM_INVALID)
  // 失败信封把 details 平铺在同一层（契约要求平铺 JSON），不是塞进 details 子对象。
  assert.equal(bad.field, 'status')
  assert.equal(bad.value, 'bound')
  assert.deepEqual(bad.allowed, CONNECTOR_STATUS_FILTERS)

  // 反向控制：合法词仍然成功，证明拒绝不是「所有 status 都被拒」。
  const good = await views.listConnectors({ sessionId, status: 'external' })
  assert.equal(good.ok, true)
  assert.deepEqual(idsOf(good), ['d'])
})
