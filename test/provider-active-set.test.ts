/**
 * 「当前 provider 集合是唯一取值来源」的用例（任务 2.6 的 spec 场景）。
 *
 * 持久化用注入的假适配器（真 saveState 分组属 3.4），这里证判定本身：空态不回落、
 * 配置错误才回落且必须发提示、写入整笔原子、四条入口读到同一集合。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { type DefaultProviderNotice, createActiveProviderSet } from '../dist/provider/active-set.js'
import { CODES } from '../dist/provider/errors.js'
import { createProviderRegistry } from '../dist/provider/registry.js'

const fn = async function () {
  return {}
}

function stack(config: { defaultProvider?: string } = {}) {
  const notices: DefaultProviderNotice[] = []
  const persisted = new Map<string, string[]>()
  const session = {
    async clearProvider(id: string) {
      return { ok: true as const, providerId: id }
    },
    async readActive(sessionId: string) {
      return persisted.get(sessionId)
    },
    async writeActive(sessionId: string, ids: string[]) {
      persisted.set(sessionId, ids.slice())
      return { ok: true as const }
    },
  }
  const registry = createProviderRegistry({ session: session })
  const active = createActiveProviderSet(registry, {
    defaultProvider: config.defaultProvider,
    session: session,
    onNotice: (notice) => notices.push(notice),
  })
  return { registry: registry, active: active, notices: notices, persisted: persisted }
}

async function withTwo(setup: ReturnType<typeof stack>) {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['workbuddy', 'WorkBuddy 专家库'],
    ['demo', '示例库'],
  ]
  for (const [id, displayName] of pairs) {
    await setup.registry.register({
      apiVersion: 1,
      id,
      displayName,
      capabilities: { expertMarket: true },
      impl: { expertMarket: { listExperts: fn, getExpert: fn } },
    })
  }
}

test('defaultProvider 默认空：新会话活跃集为空，未传 provider 的调用被拦下', async () => {
  const setup = stack()
  await withTwo(setup)
  assert.deepEqual(await setup.active.activeFor('s1'), [], '新会话必须为空，而不是拿注册顺序的首个')
  const failure = await setup.active.resolveProvider('s1', undefined)
  assert.equal(failure.ok, false)
  assert.equal(failure.code, CODES.PROVIDER_REQUIRED)
  assert.ok(failure.message.includes('尚未选择专家库'), failure.message)
  // registered 只是可选项列表，不是回落结果：一条数据都不该返回。
  assert.deepEqual(failure.activeProviders, [])
  assert.deepEqual(failure.registered, ['workbuddy', 'demo'])
  assert.deepEqual(setup.notices, [], '空默认值不是配置错误，不该发提示')
})

test('defaultProvider 指向未注册 id：报 PROVIDER_UNKNOWN 并回落首个已注册，且发提示', async () => {
  const setup = stack({ defaultProvider: 'ghost' })
  await withTwo(setup)
  assert.deepEqual(await setup.active.activeFor('s1'), ['workbuddy'])
  assert.equal(setup.notices.length, 1)
  assert.equal(setup.notices[0]?.code, CODES.PROVIDER_UNKNOWN)
  assert.equal(setup.notices[0]?.providerId, 'ghost')
  assert.equal(setup.notices[0]?.fallback, 'workbuddy')
  assert.ok(setup.notices[0]?.message.includes('ghost'), setup.notices[0]?.message)
  const resolved = await setup.active.resolveProvider('s1', undefined)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.providerId, 'workbuddy')
  assert.equal(resolved.source, 'session')
})

test('注册表为空时不编造回落目标', async () => {
  const setup = stack({ defaultProvider: 'ghost' })
  assert.deepEqual(await setup.active.activeFor('s1'), [])
  assert.equal(setup.notices[0]?.fallback, undefined)
  assert.ok(setup.notices[0]?.message.includes('注册表为空'), setup.notices[0]?.message)
})

test('defaultProvider 非法 id 也走回落并指明原因', async () => {
  const setup = stack({ defaultProvider: '../evil' })
  await withTwo(setup)
  assert.deepEqual(await setup.active.activeFor('s1'), ['workbuddy'])
  assert.equal(setup.notices[0]?.code, CODES.PROVIDER_INVALID_ID)
})

test('合法 defaultProvider 直接成为活跃集，不发提示', async () => {
  const setup = stack({ defaultProvider: 'demo' })
  await withTwo(setup)
  assert.deepEqual(await setup.active.activeFor('s1'), ['demo'])
  assert.deepEqual(setup.notices, [])
})

test('显式清空活跃集是合法写入，回到空态而不是错误', async () => {
  const setup = stack()
  await withTwo(setup)
  const first = await setup.active.setActive('s1', ['workbuddy', 'demo'])
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.deepEqual(first.activeProviders, ['workbuddy', 'demo'])
  const cleared = await setup.active.setActive('s1', [])
  assert.equal(cleared.ok, true)
  assert.deepEqual(cleared.activeProviders, [])
  assert.deepEqual(await setup.active.activeFor('s1'), [])
  assert.deepEqual(setup.persisted.get('s1'), [])
})

test('写入活跃集整笔原子：含未注册或非法 id 时一笔都不落', async () => {
  const setup = stack()
  await withTwo(setup)
  const unknown = await setup.active.setActive('s1', ['workbuddy', 'ghost'])
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, CODES.PROVIDER_UNKNOWN)
  assert.equal(unknown.field, 'activeProviders[1]')
  assert.equal(setup.persisted.get('s1'), undefined, '被拒的写入不该留下半份')
  const illegal = await setup.active.setActive('s1', ['../workbuddy'])
  assert.equal(illegal.ok, false)
  assert.equal(illegal.code, CODES.PROVIDER_INVALID_ID)
  const nonArray = await setup.active.setActive('s1', 'workbuddy' as unknown as string[])
  assert.equal(nonArray.ok, false)
  assert.equal(nonArray.code, CODES.PARAM_INVALID)
  const missingSession = await setup.active.setActive(undefined as unknown as string, [])
  assert.equal(missingSession.ok, false)
  assert.equal(missingSession.field, 'sessionId')
  const dedup = await setup.active.setActive('s1', ['workbuddy', 'workbuddy'])
  assert.equal(dedup.ok, true)
  assert.deepEqual(dedup.activeProviders, ['workbuddy'])
})

test('持久化失败不报成功', async () => {
  const registry = createProviderRegistry({
    session: {
      async clearProvider(id) {
        return { ok: true, providerId: id }
      },
    },
  })
  await registry.register({
    apiVersion: 1,
    id: 'workbuddy',
    displayName: 'WorkBuddy 专家库',
    capabilities: { expertMarket: true },
    impl: { expertMarket: { listExperts: fn, getExpert: fn } },
  })
  const active = createActiveProviderSet(registry, {
    session: {
      async readActive() {
        return undefined
      },
      async writeActive() {
        return undefined as unknown as { ok: true }
      },
    },
  })
  const failure = await active.setActive('s1', ['workbuddy'])
  assert.equal(failure.ok, false)
  assert.ok(failure.message.includes('未返回结果'), failure.message)
})

test('面板、工具、命令、路由读同一份集合', async () => {
  const setup = stack()
  await withTwo(setup)
  await setup.active.setActive('s1', ['workbuddy', 'demo'])
  const described = await setup.active.describeProviders('s1')
  assert.deepEqual(
    described.items.map((p) => [p.id, p.active]),
    [
      ['workbuddy', true],
      ['demo', true],
    ],
  )
  assert.deepEqual(described.activeProviders, ['workbuddy', 'demo'])
  // 两库都活跃时不代选：四个入口必须一致地要求显式 provider。
  const ambiguous = await setup.active.resolveProvider('s1', undefined)
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, CODES.PROVIDER_REQUIRED)
  const explicit = await setup.active.resolveProvider('s1', 'demo')
  assert.equal(explicit.ok, true)
  assert.equal(explicit.providerId, 'demo')
  await setup.active.setActive('s1', ['demo'])
  const single = await setup.active.resolveProvider('s1', undefined)
  assert.equal(single.ok, true)
  assert.equal(single.providerId, 'demo')
  assert.deepEqual(
    (await setup.active.describeProviders('s1')).items.map((p) => [p.id, p.active]),
    [
      ['workbuddy', false],
      ['demo', true],
    ],
  )
})

test('providers 列举带 capabilities、active、enabled 与 storedActive，且不含 impl', async () => {
  const setup = stack()
  await withTwo(setup)
  await setup.active.setActive('s1', ['demo'])
  const described = await setup.active.describeProviders('s1')
  assert.equal(described.defaultProvider, '')
  const demo = described.items.find((p) => p.id === 'demo')
  assert.ok(demo !== undefined)
  // 四个状态字段互相不可替代：active=本会话选了它，enabled=设置页全局开关，
  // storedActive=落盘选择（禁用期间被冻结，重新启用即恢复）。合成一个字段会让界面
  // 无法区分「没选过」与「选了但被禁用」。
  assert.deepEqual(Object.keys(demo).sort(), [
    'active',
    'apiVersion',
    'capabilities',
    'displayName',
    'enabled',
    'id',
    'storedActive',
  ])
  assert.equal(demo.enabled, true, '未记录偏好即启用')
  assert.equal(JSON.stringify(described).includes('impl'), false)
})

test('注销一个库时把它从各会话活跃集剔除，其它库原样保留', async () => {
  const setup = stack()
  await withTwo(setup)
  await setup.active.setActive('s1', ['workbuddy', 'demo'])
  await setup.active.setActive('s2', ['demo'])
  const cleared = await setup.active.clearProvider('demo')
  assert.equal(cleared.ok, true)
  assert.deepEqual(cleared.cleared.sort(), ['s1', 's2'])
  assert.deepEqual(await setup.active.activeFor('s1'), ['workbuddy'])
  assert.deepEqual(await setup.active.activeFor('s2'), [])
})

test('注册表接线成同一实例：unregister 走 active-set 的 clearProvider 时分区被清', async () => {
  const setup = stack()
  await withTwo(setup)
  await setup.active.setActive('s1', ['workbuddy', 'demo'])
  // 注册表侧的注销用注入的 session.clearProvider；把 active-set 当适配器接上即可闭合。
  const linked = createProviderRegistry({ session: setup.active })
  for (const provider of setup.registry.list()) {
    const record = setup.registry.getRecord(provider.id)
    assert.ok(record !== undefined)
    await linked.register({ ...provider, impl: record.impl })
  }
  const result = await linked.unregister('demo')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(
    await setup.active.activeFor('s1'),
    ['workbuddy'],
    '注销后该会话不再向 demo 派发',
  )
})
