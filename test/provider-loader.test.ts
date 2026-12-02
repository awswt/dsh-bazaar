import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'
import { stubFetchInit } from './kit-fixtures.ts'

/**
 * 「读 Provider 集合」这一件事只写一处。
 *
 * 抽之前两个屏各写一遍，三处已经漂移，每一处都有用户能看见的后果：
 * - 胶囊的成功分支不写 `message` → 该字段退化成 `undefined`，与
 *   `domainState()` 那条「八字段一次写全」是同一个纪律；
 * - 胶囊的失败分支 `void error` → 原因被吞掉，而它连「出错」分支都没有渲染，
 *   于是 `enabledProviders` 变成空数组、三个胶囊的数字全变 0，用户看到的是
 *   「我什么都没选」，既没有文案也没有重试入口；
 * - 新会话自动全选：会话面板内联一份 `postJson`（没有本地回填、没有 tick、
 *   没有换库后的域缓存作废、错误还被 `void err` 吞），胶囊走 `applyActive`。
 */

interface ProvidersStateSnapshot {
  phase: string
  items: Array<Record<string, unknown>>
  activeProviders: string[]
  message: string | null
}

interface ProviderLoaderInternals {
  createProviderLoader: (options: Record<string, unknown>) => {
    load: () => Promise<{ items: unknown[] } | null>
  }
}

async function bootHelpers(): Promise<ProviderLoaderInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.createProviderLoader, 'function', 'createProviderLoader 应被导出')
  return internals as unknown as ProviderLoaderInternals
}

function okResponse(body: unknown): { ok: true; status: number; json: () => Promise<unknown> } {
  return { ok: true, status: 200, json: async () => body }
}

/** 收一份 `setProviders` 的入参，模拟 React 的「传入即整份替换」语义。 */
function makeState(initial: ProvidersStateSnapshot) {
  const state = { value: initial }
  return {
    read: (): ProvidersStateSnapshot => state.value,
    set: (
      next: ProvidersStateSnapshot | ((prev: ProvidersStateSnapshot) => ProvidersStateSnapshot),
    ) => {
      state.value = typeof next === 'function' ? next(state.value) : next
    },
  }
}

test('成功分支把四个字段一次写全，message 归 null', async () => {
  const { createProviderLoader } = await bootHelpers()
  const stub = stubFetchInit(() =>
    okResponse({
      items: [{ id: 'workbuddy', enabled: true }],
      activeProviders: ['workbuddy'],
      initialized: true,
    }),
  )
  try {
    const state = makeState({ phase: 'loading', items: [], activeProviders: [], message: null })
    const loader = createProviderLoader({
      getSessionId: () => 's-1',
      setProviders: state.set,
      readAutoActivated: () => true,
      markAutoActivated: () => {},
      autoActivate: async () => {},
    })
    const body = await loader.load()
    assert.deepEqual(state.read(), {
      phase: 'ready',
      items: [{ id: 'workbuddy', enabled: true }],
      activeProviders: ['workbuddy'],
      message: null,
    })
    // 反向控制：`message` 必须是**显式的 null**，不是缺席。写漏这一项时 `message`
    // 退化成 `undefined`，`domainFailed` 那套「有没有原因」的判据就永远拿不到值。
    assert.equal('message' in state.read(), true, 'message 字段必须在')
    assert.equal(state.read().message, null, '成功态的 message 是 null 而不是 undefined')
    assert.equal(body?.items.length, 1, 'load() 返回归一后的 body')
  } finally {
    stub.restore()
  }
})

test('失败分支把原因写进 message，且不吞错', async () => {
  const { createProviderLoader } = await bootHelpers()
  const stub = stubFetchInit(() => {
    throw new Error('providers 走不通')
  })
  try {
    const state = makeState({ phase: 'loading', items: [], activeProviders: [], message: null })
    let marked = false
    const loader = createProviderLoader({
      getSessionId: () => 's-1',
      setProviders: state.set,
      readAutoActivated: () => false,
      markAutoActivated: () => {
        marked = true
      },
      autoActivate: async () => {
        throw new Error('失败态不该触发自动全选')
      },
    })
    const body = await loader.load()
    assert.equal(body, null, '失败时 load() 返回 null，调用方据此不再往下走')
    assert.equal(state.read().phase, 'error')
    assert.deepEqual(state.read().items, [])
    assert.deepEqual(state.read().activeProviders, [])
    // 反向控制：这正是胶囊那份 `void error` 吞掉的东西。没有它，「出错」那一档
    // 就只能是「有个错」，说不出是哪一条。
    assert.notEqual(state.read().message, undefined, 'message 不许缺席')
    assert.match(String(state.read().message), /providers 走不通/)
    assert.equal(marked, false, '失败不该标记「已自动激活过」')
  } finally {
    stub.restore()
  }
})

test('成功但不需要自动全选时，一条写请求都不发', async () => {
  const { createProviderLoader } = await bootHelpers()
  const stub = stubFetchInit(() =>
    okResponse({ items: [{ id: 'workbuddy' }], activeProviders: ['workbuddy'], initialized: true }),
  )
  try {
    const state = makeState({ phase: 'loading', items: [], activeProviders: [], message: null })
    const activated: string[][] = []
    const loader = createProviderLoader({
      getSessionId: () => 's-1',
      setProviders: state.set,
      // 已经自动激活过（第二个新会话又会重新挂载，靠的是外部 effect 重置这个标记）。
      readAutoActivated: () => true,
      markAutoActivated: () => {},
      autoActivate: async (ids: string[]) => {
        activated.push(ids)
      },
    })
    await loader.load()
    assert.equal(activated.length, 0, '已激活过就不再自动全选')
    assert.equal(stub.calls.length, 1, '只应有那一次读请求')
  } finally {
    stub.restore()
  }
})

test('要自动全选时只标记一次，且把 id 数组交给注入的 autoActivate', async () => {
  const { createProviderLoader } = await bootHelpers()
  const stub = stubFetchInit(() =>
    okResponse({
      items: [
        { id: 'workbuddy', enabled: true },
        { id: 'doubao', enabled: true },
      ],
      activeProviders: [],
      initialized: false,
    }),
  )
  try {
    const state = makeState({ phase: 'loading', items: [], activeProviders: [], message: null })
    const activated: string[][] = []
    let marks = 0
    const loader = createProviderLoader({
      getSessionId: () => 's-1',
      setProviders: state.set,
      readAutoActivated: () => false,
      markAutoActivated: () => {
        marks += 1
      },
      autoActivate: async (ids: string[]) => {
        activated.push(ids)
      },
    })
    await loader.load()
    assert.equal(marks, 1, '标记只置一次')
    assert.equal(activated.length, 1, '自动全选只触发一次')
    assert.deepEqual(activated[0], ['workbuddy', 'doubao'], '交给 autoActivate 的是 id 数组')
    // 自动全选走注入的 `autoActivate`（两屏都是 `applyActive` + `{silent: true}`），
    // 不再内联发一次写请求——那样就没有本地回填、没有 tick、没有换库后作废域缓存。
    assert.equal(stub.calls.length, 1, '写请求由 autoActivate 负责，loader 自己不发')
  } finally {
    stub.restore()
  }
})

test('空 sessionId 不触发自动全选', async () => {
  const { createProviderLoader } = await bootHelpers()
  const stub = stubFetchInit(() =>
    okResponse({
      items: [{ id: 'workbuddy', enabled: true }],
      activeProviders: [],
      initialized: false,
    }),
  )
  try {
    const state = makeState({ phase: 'loading', items: [], activeProviders: [], message: null })
    const activated: string[][] = []
    let marks = 0
    const loader = createProviderLoader({
      getSessionId: () => '   ',
      setProviders: state.set,
      readAutoActivated: () => false,
      markAutoActivated: () => {
        marks += 1
      },
      autoActivate: async (ids: string[]) => {
        activated.push(ids)
      },
    })
    await loader.load()
    assert.equal(activated.length, 0, '会话 id 还没就绪时不该替用户做选择')
    assert.equal(marks, 0, '也不该标记已激活，否则这个会话永远不会自动全选')
  } finally {
    stub.restore()
  }
})
