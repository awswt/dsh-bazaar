import test from 'node:test'
import assert from 'node:assert/strict'

import { createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 取数中、取数失败这两种「中间收场」的域状态构造点各只有一个。
 *
 * 为什么值得一条用例：这两种收场原先在两个屏里各手写一份，而且互不相同——
 * 换搜索词用 `Object.assign({}, previous, {phase:'loading'})` 保住全部字段，
 * 单库重试只保住 `groups`，胶囊的整域加载连 `groups` 都不保。失败侧更糟：
 * 一处整域换成错误页（已取好的内容一起抹掉），一处只弹提示不改 `phase`
 * （永久停在 loading，分组还在、`hasMore` 已是 false，界面一直转圈且没有出口）。
 * 这两种形态静态看都正常，只有点下去才知道。
 */

interface DomainCarrySnapshot {
  groups: Array<Record<string, unknown>>
  hasMore: boolean
  page: number
  total: number
  remoteQuery: string
  remoteCategory: string
}

interface DomainStateSnapshot extends DomainCarrySnapshot {
  phase: string
  message: string | null
}

interface DomainCarryInternals {
  domainCarry: (previous: unknown) => DomainCarrySnapshot
  domainLoading: (previous: unknown) => DomainStateSnapshot
  domainFailed: (previous: unknown, message: string | null) => DomainStateSnapshot
}

async function boot(): Promise<DomainCarryInternals> {
  const harness = createHarness()
  const loaded = await loadClientModule(harness, {})
  return loaded.exports.__internals as unknown as DomainCarryInternals
}

function filled(): DomainStateSnapshot {
  return {
    phase: 'ready',
    groups: [{ providerId: 'workbuddy', items: [{ id: 'a' }] }],
    hasMore: true,
    page: 3,
    total: 91,
    remoteQuery: '报表',
    remoteCategory: 'data',
    message: null,
  }
}

test('domainCarry 把分页与远端证据原样带过去，缺字段给缺省值', async () => {
  const { domainCarry } = await boot()

  assert.deepEqual(domainCarry(filled()), {
    groups: [{ providerId: 'workbuddy', items: [{ id: 'a' }] }],
    hasMore: true,
    page: 3,
    total: 91,
    remoteQuery: '报表',
    remoteCategory: 'data',
  })

  // 反向控制：不能连 `phase` / `message` 一起抄过去——它们正是「这次收场」要改的东西。
  const carried = domainCarry(filled())
  assert.equal('phase' in carried, false)
  assert.equal('message' in carried, false)

  // 空输入退化缺省值：`page` 从 1 起、`total` 为 0，而不是 `undefined`。
  assert.deepEqual(domainCarry(null), {
    groups: [],
    hasMore: false,
    page: 1,
    total: 0,
    remoteQuery: '',
    remoteCategory: '',
  })
  assert.deepEqual(domainCarry(undefined), domainCarry(null))
})

test('domainLoading 只换 phase，其余字段原样保留', async () => {
  const { domainLoading } = await boot()

  const loading = domainLoading(filled())
  assert.equal(loading.phase, 'loading')
  assert.equal(loading.message, null)
  assert.equal(loading.hasMore, true)
  assert.equal(loading.page, 3)
  assert.equal(loading.total, 91)
  assert.equal(loading.groups.length, 1)
  assert.equal(loading.remoteQuery, '报表')

  // 反向控制：旧写法 `domainState('loading')` 会把 groups 清成空数组、hasMore 变
  // false——面板在取数期间闪成空骨架，而用户只是换了分类。
  const cleared = domainLoading(null)
  assert.deepEqual(cleared.groups, [])
  assert.equal(cleared.hasMore, false)
  assert.notEqual(loading.groups.length, cleared.groups.length)
})

test('domainFailed 手上还有内容就退回 ready 保住它，空的才让位给错误页', async () => {
  const { domainFailed } = await boot()

  const reverted = domainFailed(filled(), '网络断了')
  assert.equal(reverted.phase, 'ready')
  assert.equal(reverted.groups.length, 1)
  assert.equal(reverted.hasMore, true)
  assert.equal(reverted.page, 3)
  // 反向控制：保住内容的同时不能把错误吞掉——`message` 必须带上，否则用户
  // 只看到「内容还在」而不知道刚才失败了。
  assert.equal(reverted.message, '网络断了')

  const failed = domainFailed(null, '网络断了')
  assert.equal(failed.phase, 'error')
  assert.equal(failed.message, '网络断了')
  assert.deepEqual(failed.groups, [])

  // 反向控制：分组为空数组时（首载就失败）必须走错误页，不能退成「空 ready」——
  // 空 ready 在界面上是「这个域没有内容」，与「读取失败」是两件事。
  const emptyGroups = domainFailed({ groups: [] }, '网络断了')
  assert.equal(emptyGroups.phase, 'error')
  assert.notEqual(reverted.phase, emptyGroups.phase)
})
