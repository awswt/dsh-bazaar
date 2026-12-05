import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'
import { stubFetchInit } from './kit-fixtures.ts'

/**
 * 「读本会话面板状态」这一件事只写一处。
 *
 * 抽之前两个屏各写一份 `loadPanel`，同一份 `ROUTES.state` 响应被装成两种形状：
 * - 屏 A：`setPanel({phase:'ready', data, message: null})`，失败写 `{phase:'error', …}`
 *   并把 `messageOf(error)` 落进 `message`；
 * - 屏 B：`setPanel(body.state ?? body)`——**裸 payload**，没有信封；失败 `setPanel(null)`
 *   且 `void error`。
 *
 * 后果不是风格问题：屏 B 的 `panel` 既可能是 `null`（还没取 / 取失败）也可能是 payload，
 * 于是每个消费点都得写 `panel !== null && Array.isArray(panel.experts)`，而「取失败」与
 * 「还没取」永远分不开——专家胶囊的副标题在失败时是空串，和「一个专家都没用过」一样。
 */

interface PanelEnvelope {
  phase: string
  data: Record<string, unknown> | null
  message: string | null
}

interface PanelLoaderInternals {
  createPanelLoader: (options: Record<string, unknown>) => {
    load: (options?: { fresh?: boolean }) => Promise<unknown>
  }
}

async function bootHelpers(): Promise<PanelLoaderInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.createPanelLoader, 'function', 'createPanelLoader 应被导出')
  return internals as unknown as PanelLoaderInternals
}

function okResponse(body: unknown): { ok: true; status: number; json: () => Promise<unknown> } {
  return { ok: true, status: 200, json: async () => body }
}

/** 收一份 `setPanel` 的入参，模拟 React 的「传入即整份替换」语义。 */
function makeState(initial: PanelEnvelope) {
  const state = { value: initial }
  return {
    read: (): PanelEnvelope => state.value,
    set: (next: PanelEnvelope | ((prev: PanelEnvelope) => PanelEnvelope)) => {
      state.value = typeof next === 'function' ? next(state.value) : next
    },
  }
}

test('成功分支把信封三字段一次写全，data 是解包后的 payload', async () => {
  const { createPanelLoader } = await bootHelpers()
  const payload = { expert: { id: 'e1' }, experts: [{ id: 'e1' }], categories: [{ id: 'c1' }] }
  const stub = stubFetchInit(() => okResponse({ ok: true, state: payload }))
  try {
    const state = makeState({ phase: 'loading', data: null, message: null })
    const loader = createPanelLoader({ getSessionId: () => 's-1', setPanel: state.set })
    const returned = await loader.load()
    assert.deepEqual(state.read(), { phase: 'ready', data: payload, message: null })
    assert.deepEqual(returned, payload, 'load() 返回解包后的 payload，调用方可直接用')
    // 反向控制：`message` 必须是**显式的 null**，不是缺席。屏 B 那份连字段都没写，
    // 于是 `panel.message` 退化成 `undefined`，和「有原因但为空」分不开。
    assert.equal('message' in state.read(), true, 'message 字段必须在')
    assert.equal(state.read().message, null, '成功态 message 是 null')
  } finally {
    stub.restore()
  }
})

test('成功分支调用 onStateChange，把同一份 payload 往上传', async () => {
  const { createPanelLoader } = await bootHelpers()
  const payload = { expert: null, experts: [], categories: [] }
  const stub = stubFetchInit(() => okResponse({ ok: true, state: payload }))
  try {
    const state = makeState({ phase: 'loading', data: null, message: null })
    const seen: unknown[] = []
    const loader = createPanelLoader({
      getSessionId: () => 's-1',
      setPanel: state.set,
      onStateChange: (value: unknown) => seen.push(value),
    })
    await loader.load()
    assert.equal(seen.length, 1, '成功时回调一次')
    assert.equal(seen[0], payload, '回调拿到的就是解包后的 payload')
  } finally {
    stub.restore()
  }
})

test('失败分支把原因写进 message，data 归 null，返回 null', async () => {
  const { createPanelLoader } = await bootHelpers()
  const stub = stubFetchInit(() => {
    throw new Error('state 读不到')
  })
  try {
    const state = makeState({ phase: 'ready', data: { expert: { id: 'e1' } }, message: null })
    const seen: unknown[] = []
    const loader = createPanelLoader({
      getSessionId: () => 's-1',
      setPanel: state.set,
      onStateChange: (value: unknown) => seen.push(value),
    })
    const returned = await loader.load()
    assert.equal(returned, null, '失败时返回 null，调用方据此不再往下走')
    assert.equal(state.read().phase, 'error')
    assert.equal(state.read().data, null, '失败态不留旧 data，否则界面继续展示过期状态')
    // 反向控制：这正是屏 B 那份 `void error` 吞掉的东西。没有它，「出错」那一档
    // 只能说「有个错」，说不出是哪一条。
    assert.notEqual(state.read().message, undefined, 'message 不许缺席')
    assert.match(String(state.read().message), /state 读不到/)
    assert.equal(seen.length, 0, '失败时不该把空 payload 往上传')
  } finally {
    stub.restore()
  }
})

test('失败不把上一份 data 留在 state 里', async () => {
  const { createPanelLoader } = await bootHelpers()
  // 先成功一次拿到 payload，再让第二次失败——旧实现若写 `setPanel(null)` 还好，
  // 但若照抄「只改 phase」的写法就会留着旧 experts，界面继续显示早已失效的专家。
  let mode = 'ok'
  const stub = stubFetchInit(() => {
    if (mode === 'fail') throw new Error('第二次失败')
    return okResponse({ ok: true, state: { expert: { id: 'e1' }, experts: [{ id: 'e1' }] } })
  })
  try {
    const state = makeState({ phase: 'loading', data: null, message: null })
    const loader = createPanelLoader({ getSessionId: () => 's-1', setPanel: state.set })
    await loader.load()
    assert.equal(state.read().phase, 'ready')
    mode = 'fail'
    await loader.load()
    assert.equal(state.read().phase, 'error')
    assert.equal(state.read().data, null, '失败态必须清掉旧 data')
  } finally {
    stub.restore()
  }
})

test('响应里没有 state 信封时，把整个 body 当成 payload', async () => {
  const { createPanelLoader } = await bootHelpers()
  // 有些宿主/旧路由直接回裸 payload，不带 `{ok, state}` 信封。两屏原先都写了这条兜底
  // （`body.state === undefined ? body : body.state`），抽出来后必须一并保留。
  const stub = stubFetchInit(() => okResponse({ expert: null, experts: [{ id: 'x' }] }))
  try {
    const state = makeState({ phase: 'loading', data: null, message: null })
    const loader = createPanelLoader({ getSessionId: () => 's-1', setPanel: state.set })
    const returned = await loader.load()
    assert.deepEqual(returned, { expert: null, experts: [{ id: 'x' }] })
    assert.equal(state.read().phase, 'ready')
    assert.deepEqual(state.read().data, { expert: null, experts: [{ id: 'x' }] })
  } finally {
    stub.restore()
  }
})

test('sessionId 为空也照发一次请求（服务端会拒，但错误要落到 message）', async () => {
  const { createPanelLoader } = await bootHelpers()
  const stub = stubFetchInit(() => ({ ok: false, status: 400, json: async () => ({ ok: false }) }))
  try {
    const state = makeState({ phase: 'loading', data: null, message: null })
    const loader = createPanelLoader({ getSessionId: () => '', setPanel: state.set })
    const returned = await loader.load()
    // 反向控制：这里不许「空 id 就静默早退」。早退会把面板永远留在 loading，
    // 而加载态没有任何文字，用户只能看到一个转圈。
    assert.equal(stub.calls.length, 1, '空 sessionId 也要发出去，让服务端说清楚')
    assert.equal(returned, null)
    assert.equal(state.read().phase, 'error')
    assert.notEqual(state.read().message, null, '失败原因要在')
  } finally {
    stub.restore()
  }
})

test('动作后的 fresh 拉取带 fresh=1，首次进入仍走缓存口径', async () => {
  const { createPanelLoader } = await bootHelpers()
  const stub = stubFetchInit(() => okResponse({ ok: true, state: { expert: null } }))
  try {
    const state = makeState({ phase: 'loading', data: null, message: null })
    const loader = createPanelLoader({ getSessionId: () => 's-1', setPanel: state.set })
    await loader.load()
    assert.equal(stub.calls[0]?.url.includes('fresh=1'), false, '首次进入不应绕过汇总缓存')
    await loader.load({ fresh: true })
    assert.equal(stub.calls[1]?.url.includes('fresh=1'), true, '动作后必须拿新快照')
  } finally {
    stub.restore()
  }
})
