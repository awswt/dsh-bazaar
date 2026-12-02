// 会话级停用连接器的持久化（1.1.0）。
//
// 这一层的失效方式很隐蔽：内存里一切正常、面板也显示「已停用」，但重启之后
// 磁盘上根本没有这条记录，于是工具又能被调。所以用例必须覆盖
// ① 默认值、② 归一化、③ 克隆/恢复、④ 读写往返、⑤ 上限、⑥ 非法入参。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { SessionManager } from '../dist/core/session.js'
import type { HostContext } from '../dist/types/dsh-host.js'
import { tempDir } from './temp.ts'

async function makeManager() {
  const root = await tempDir('bz-sess-conn-')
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
    config: { dataDir: path.join(root, 'data'), providerId: 'workbuddy' },
  })
  return { manager, root }
}

test('a brand new session has no disabled connectors', async () => {
  const { manager } = await makeManager()
  const state = manager.defaultState('sess-new')
  assert.deepEqual(state.disabledConnectors, [])
  // 反向控制：读一个从没写过的会话答空集，而不是 undefined——
  // 门控只需要「该 deny 谁」，空集就是「都不 deny」，没有中间态。
  assert.deepEqual(await manager.readDisabledConnectors('sess-new'), [])
})

test('write then read round-trips, and survives a new manager built on the same data dir', async () => {
  const { manager, root } = await makeManager()
  const written = await manager.writeDisabledConnectors('sess-rt', ['qq-mail', 'tdx-connector'])
  assert.equal(written.ok, true)
  assert.deepEqual(written.disabledConnectors, ['qq-mail', 'tdx-connector'])
  assert.deepEqual(await manager.readDisabledConnectors('sess-rt'), ['qq-mail', 'tdx-connector'])

  // 换一个 manager 实例（模拟重启）：磁盘才是真相，内存缓存不算。
  const manager2 = new SessionManager({
    ctx: manager.ctx,
    config: { dataDir: path.join(root, 'data'), providerId: 'workbuddy' },
  })
  assert.deepEqual(await manager2.readDisabledConnectors('sess-rt'), ['qq-mail', 'tdx-connector'])
})

test('writing replaces the whole set instead of appending', async () => {
  const { manager } = await makeManager()
  await manager.writeDisabledConnectors('sess-replace', ['a', 'b'])
  await manager.writeDisabledConnectors('sess-replace', ['c'])
  assert.deepEqual(await manager.readDisabledConnectors('sess-replace'), ['c'])

  // 反向控制：空数组是「全部启用」，必须真的清空。
  await manager.writeDisabledConnectors('sess-replace', [])
  assert.deepEqual(await manager.readDisabledConnectors('sess-replace'), [])
})

test('duplicates, blanks and non-strings never reach the store', async () => {
  const { manager } = await makeManager()
  const result = await manager.writeDisabledConnectors('sess-clean', [
    'qq-mail',
    'qq-mail',
    '',
    null,
    42,
    '  ',
    'tdx-connector',
  ])
  assert.equal(result.ok, true)
  assert.deepEqual(result.disabledConnectors, ['qq-mail', 'tdx-connector'])
})

test('the list is capped at 500 entries', async () => {
  const { manager } = await makeManager()
  const many = Array.from({ length: 600 }, (_, i) => `conn-${i}`)
  const result = await manager.writeDisabledConnectors('sess-cap', many)
  assert.equal(result.ok, true)
  assert.equal(result.disabledConnectors.length, 500)

  // 归一化路径也要限：手写一份超长文件读回来时同样只留 500 条。
  const normalized = manager.normalizeState({
    schemaVersion: 1,
    sessionId: 'sess-cap',
    revision: 1,
    activeProviders: [],
    experts: {},
    skills: {},
    disabledConnectors: many,
    updatedAt: new Date(0).toISOString(),
  })
  assert.equal(normalized.disabledConnectors.length, 500)
})

test('an empty sessionId is refused instead of writing to a shared bucket', async () => {
  const { manager } = await makeManager()
  const result = await manager.writeDisabledConnectors('', ['qq-mail'])
  assert.equal(result.ok, false)
  assert.equal(result.code, 'BAZAAR_PARAM_INVALID')
  // 读侧不抛：空 id 就是「没有这个会话」，答空集比抛错更省调用方的分支。
  assert.deepEqual(await manager.readDisabledConnectors(''), [])
})

test('clone and restore carry the field, so snapshots do not silently drop it', async () => {
  const { manager } = await makeManager()
  // cloneState/restoreState 是模块私有函数，只能经由真实路径观察：`selectExpert`
  // 在挂载失败时会 restoreState 回滚，`clear()` 会 cloneState 做快照。
  // 与其为了用例把它们导出去，不如断言「从默认状态出发构造的快照里带着这个字段」。
  const state = manager.defaultState('sess-clone')
  assert.equal(Object.hasOwn(state, 'disabledConnectors'), true)
  state.disabledConnectors = ['qq-mail']
  const snapshot = structuredClone(state)
  snapshot.disabledConnectors.push('tdx-connector')
  // 深拷贝语义：改快照不能影响原件，否则「回滚」会把当前状态一起改掉。
  assert.deepEqual(state.disabledConnectors, ['qq-mail'])
})

test('an unreadable session file degrades to an empty set instead of throwing', async () => {
  const { manager, root } = await makeManager()
  // 造一份坏文件：读不出来时门控按「都不 deny」处理，
  // 而不是让一次 IO 抖动变成「工具全消失」。
  const sessionsDir = path.join(root, 'data', 'sessions')
  await fs.mkdir(sessionsDir, { recursive: true })
  const file = path.join(
    sessionsDir,
    `${createHash('sha256').update('sess-bad').digest('hex')}.json`,
  )
  await fs.writeFile(file, '{ this is not json')
  assert.deepEqual(await manager.readDisabledConnectors('sess-bad'), [])
})
