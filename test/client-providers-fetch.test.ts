import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 拉 provider 列表的共用实现（`src/client/core/http.ts` 的 `fetchProviders`）。
 *
 * 三屏（设置页 / 工作台 / 胶囊）各写一遍时漂了三处：
 *   1. `items` / `activeProviders` 的「不是数组就当空数组」判断三份。
 *   2. `initialized` 只有屏 B 两屏读，设置页压根没读——加字段时容易只改一处。
 *   3. `defaultProvider` 只有设置页读，且缺省落 `null` 的写法与别处不同。
 * 归一之后，这三个字段的取值口径只有一处判定，各屏只负责装自己的 state。
 *
 * 断言分三层：正向（三个字段都归一）、反向控制（`initialized` 只认显式 false，
 * 缺省必须是 true，否则老服务端不返回该字段会让两屏反复自动激活）、边界
 * （字段类型全错时给安全缺省且不抛错）。
 */

interface FetchProvidersResult {
  items: unknown[]
  activeProviders: string[]
  initialized: boolean
  defaultProvider: string | null
}

type FetchProvidersFn = (sessionId: string) => Promise<FetchProvidersResult>

async function loadFetchProviders(): Promise<FetchProvidersFn> {
  const harness = createHarness()
  const doc = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = doc
  const loaded = await loadClientModule(harness, { document: doc, window: {} })
  const fetchProviders = loaded.exports.__internals.fetchProviders
  assert.equal(typeof fetchProviders, 'function', 'fetchProviders 应该被导出到 __internals')
  return fetchProviders as FetchProvidersFn
}

/** 回放一个固定响应，并记录请求 url。 */
function withBody(body: unknown, status?: number) {
  const realFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    calls.push(String(url))
    const code = status === undefined ? 200 : status
    return {
      ok: code < 400,
      status: code,
      headers: { get: () => 'application/json' },
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response
  }) as typeof fetch
  return {
    calls,
    restore: () => {
      globalThis.fetch = realFetch
    },
  }
}

test('fetchProviders：三个字段按契约归一，请求带上 sessionId', async () => {
  const fetchProviders = await loadFetchProviders()
  const wire = withBody({
    ok: true,
    items: [{ id: 'workbuddy', enabled: true }],
    activeProviders: ['workbuddy'],
    initialized: false,
    defaultProvider: 'workbuddy',
  })
  try {
    const body = await fetchProviders('sess-1')
    assert.deepEqual(body.items, [{ id: 'workbuddy', enabled: true }])
    assert.deepEqual(body.activeProviders, ['workbuddy'])
    assert.equal(body.initialized, false)
    assert.equal(body.defaultProvider, 'workbuddy')
    assert.equal(wire.calls.length, 1, '一次调用只应发一次请求')
    assert.match(String(wire.calls[0]), /sessionId=sess-1/)
  } finally {
    wire.restore()
  }
})

test('fetchProviders：initialized 只认显式 false，缺省必须是 true', async () => {
  const fetchProviders = await loadFetchProviders()
  const wire = withBody({ ok: true, items: [], activeProviders: [] })
  try {
    const body = await fetchProviders('sess-2')
    // 反向控制：老服务端不返回 initialized 时，若这里落成 false，屏 B 两屏会
    // 把「已经初始化过的会话」当成新会话，每次挂载都重发一次激活请求。
    assert.equal(body.initialized, true, '缺省必须视作已初始化')
    assert.equal(body.defaultProvider, null, '缺省落 null，不是 undefined')
  } finally {
    wire.restore()
  }
})

test('fetchProviders：字段类型全错时给安全缺省，不抛错', async () => {
  const fetchProviders = await loadFetchProviders()
  const wire = withBody({ ok: true, items: null, activeProviders: 'workbuddy' })
  try {
    const body = await fetchProviders('')
    assert.deepEqual(body.items, [])
    assert.deepEqual(body.activeProviders, [])
    assert.equal(body.initialized, true)
    assert.equal(body.defaultProvider, null)
  } finally {
    wire.restore()
  }
})

test('fetchProviders：非 2xx 直接把错误抛给调用方，由各屏决定怎么落 error 态', async () => {
  const fetchProviders = await loadFetchProviders()
  const wire = withBody({ ok: false, code: 'BAZAAR_INTERNAL', message: '炸了' }, 500)
  try {
    await assert.rejects(
      () => fetchProviders('sess-3'),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        assert.match(String(message), /炸了|500/)
        return true
      },
    )
  } finally {
    wire.restore()
  }
})
