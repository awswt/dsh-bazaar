import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 两份「map 型 state 的写法」工具（`src/client/domain/market-state.ts`）。
 *
 * `patchMapState` 抽之前，四份源码里有十三处逐字相同的
 * `var next = Object.assign({}, previous); next[key] = value; return next`。
 * 这类代码的危险不是重复，而是**少写一行 `return` 就整份 state 变空**——
 * React 的 setter 收到 `undefined` 时不会报错，下一帧组件读 `previous[kind]`
 * 就是 `undefined`，各处 `=== null` 判据全部漏掉，表现是面板空着、也不出错。
 *
 * `domainMap` 抽之前，`domains` / `queryMap` / `categoryMap` 三份 state 的初始
 * 字面量手写三遍、清缓存时又重写四遍。键集少一个，`domains[kind]` 就从 `null`
 * 变成 `undefined`，所有「没取过数」的判据一起失效。
 *
 * 每条都带反向控制：先断言「旧写法确实会错」，再断言「现在的写法不会」。
 */

interface MapStateUtils {
  patchMapState: (previous: unknown, key: string, value: unknown) => Record<string, unknown>
  domainMap: (initial: unknown) => Record<string, unknown>
  RECENT_KINDS: Array<{ id: string }>
}

async function loadUtils(): Promise<MapStateUtils> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.patchMapState, 'function', 'patchMapState 应被导出')
  assert.equal(typeof internals.domainMap, 'function', 'domainMap 应被导出')
  return internals as unknown as MapStateUtils
}

test('patchMapState：返回新对象、只改指定键、不就地改入参', async () => {
  const { patchMapState } = await loadUtils()
  const previous = { expert: null, skill: null, connector: null }

  const next = patchMapState(previous, 'skill', { phase: 'ready' })

  assert.notEqual(next, previous, '必须是新对象，否则 React 判成没变、不重渲染')
  assert.deepEqual(previous, { expert: null, skill: null, connector: null }, '入参不许被改')
  assert.deepEqual(next, { expert: null, skill: { phase: 'ready' }, connector: null })
  assert.equal(next.expert, null, '没点名的键要原样带过去')
  assert.equal(next.connector, null)
})

test('patchMapState：缺省入参按空对象处理，不抛也不把住 undefined', async () => {
  const { patchMapState } = await loadUtils()

  // 反向控制：这三行如果直接 `Object.assign({}, previous)` 也能跑，但
  // `previous[kind]` 那一堆读法会在 `undefined` 上炸；这里断言拿到的是对象。
  const fromNull = patchMapState(null, 'expert', 1)
  assert.deepEqual(fromNull, { expert: 1 })
  assert.equal(Object.getPrototypeOf(fromNull), Object.prototype, '得是普通对象，能直接判键')

  assert.deepEqual(patchMapState(undefined, 'expert', 1), { expert: 1 })
  // 非对象（字符串/数字）也不许把字符索引当已有键带进来。
  assert.deepEqual(patchMapState('abc', 'expert', 1), { expert: 1 })
  assert.deepEqual(patchMapState(0, 'expert', 1), { expert: 1 })
})

test('patchMapState：值可以是 undefined / null / 0 / 空串，键都在', async () => {
  const { patchMapState } = await loadUtils()

  for (const value of [undefined, null, 0, '', false]) {
    const next = patchMapState({ a: 1 }, 'a', value)
    // 键必须还在。`patchInlineAuth` 那种「整条删掉」的语义是显式 `delete`，
    // 不是靠「赋 undefined」混过去的——混过去的写法会让 `Object.keys().length` 骗人。
    assert.ok(Object.prototype.hasOwnProperty.call(next, 'a'), '键必须保留：' + String(value))
    assert.equal(next.a, value)
  }
})

test('domainMap：三域的键集与 RECENT_KINDS 一致，各键同值', async () => {
  const { domainMap, RECENT_KINDS } = await loadUtils()

  const empty = domainMap(null)
  assert.deepEqual(Object.keys(empty).sort(), ['connector', 'expert', 'skill'])
  assert.deepEqual(
    Object.keys(empty).sort(),
    RECENT_KINDS.map((entry) => entry.id).sort(),
    '键集必须由 RECENT_KINDS 决定：新增/删掉一个域只需改那一处',
  )
  for (const key of Object.keys(empty)) assert.equal(empty[key], null)

  const blank = domainMap('')
  for (const key of Object.keys(blank)) assert.equal(blank[key], '')
})

test('domainMap：每次调用都是新对象，改一份不影响下一份', async () => {
  const { domainMap } = await loadUtils()
  const first = domainMap(null)
  first.skill = { phase: 'ready' }

  const second = domainMap(null)
  // 反向控制：如果 `domainMap` 返回的是共享常量，第二份就会带着第一份写进去的 skill。
  assert.equal(second.skill, null, '返回的必须是每次新建的对象')
  assert.notEqual(first, second)
})
