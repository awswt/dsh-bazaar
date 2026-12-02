import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 「取下一页」的守卫与收尾（`src/client/domain/market-state.ts` 的 `createDomainPager`）。
 *
 * 抽之前两个屏各写一份，守卫集**不一致**：会话面板判 `hasMore`、判 `loadingMore`、
 * 还判「本会话一家库都没启用」；胶囊漏了最后一条——取消最后一家库的勾选后立刻点
 * 「加载更多」，会一路走到「按空 ids 取一页」那条路，把已经取好的分组换成空数组
 * （面板自己清空，而且不报错）。另一处反复出错的是 `finally`：`setLoading(false)`
 * 一旦漏进 `catch`，加载更多失败之后就永久停在加载中，按钮再也点不动。
 *
 * 每条用例都带反向控制：先造出「旧写法会出错」的条件，再断言现在不会。
 */

interface PagingPayload {
  page: number
  query: string
  categoryId: string
}

interface DomainPagerHandle {
  loadMore: (kind: string) => Promise<boolean>
}

interface PagerInternals {
  createDomainPager: (options: Record<string, unknown>) => DomainPagerHandle
}

async function load(): Promise<PagerInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.createDomainPager, 'function', 'createDomainPager 应被导出')
  return internals as unknown as PagerInternals
}

interface PagerTestState {
  domain: Record<string, unknown> | null | undefined
  providerIds: string[]
  loading: boolean
  pages: Array<{ kind: string; paging: PagingPayload }>
  loadingWhileFetching: boolean | null
  failures: string[]
  result: unknown
}

interface MakePagerOverrides {
  domain?: Record<string, unknown> | null | undefined
  providerIds?: string[]
  fail?: boolean
}

/** 造一个 pager：可观察它有没有真的去取页、有没有把 loading 收干净。 */
function makePager(
  internals: PagerInternals,
  overrides?: MakePagerOverrides,
): { pager: DomainPagerHandle; state: PagerTestState } {
  const state: PagerTestState = {
    domain: { phase: 'ready', groups: [{ providerId: 'a', items: [] }], hasMore: true, page: 1 },
    providerIds: ['a'],
    loading: false,
    pages: [],
    loadingWhileFetching: null,
    failures: [],
    result: null,
  }
  const patch: MakePagerOverrides = overrides === undefined ? {} : overrides
  // 用 `in` 而不是 `!== undefined` 判断「这次要不要覆盖」：本文件有一半用例
  // 要造的正是域状态为 `undefined` 的情形，用值判会把它们静默替换成默认值，
  // 于是「域状态没落地要早退」那条用例测的其实是「正常有数据」，永远绿。
  const hasDomain = 'domain' in patch
  const hasProviderIds = 'providerIds' in patch
  const pager = internals.createDomainPager({
    readDomain: () => (hasDomain ? patch.domain : state.domain),
    readProviderIds: () => (hasProviderIds ? patch.providerIds : state.providerIds),
    readLoading: () => state.loading,
    setLoading: (value: boolean) => {
      state.loading = value
    },
    loadPage: async (kind: string, paging: PagingPayload) => {
      // 取页那一刻的 loading 值必须已经打开，否则按钮不禁用、能连点。
      state.loadingWhileFetching = state.loading
      state.pages.push({ kind, paging })
      if (patch.fail === true) throw new Error('boom')
      return paging
    },
    onError:
      patch.fail === true
        ? (error: Error) => {
            state.failures.push(error.message)
          }
        : undefined,
  })
  return { pager, state }
}

test('loadMore：翻的是下一页，带上一次的远端查询与分类', async () => {
  const internals = await load()
  const domain = {
    phase: 'ready',
    groups: [],
    hasMore: true,
    page: 3,
    remoteQuery: '表格',
    remoteCategory: 'data',
  }
  const made = makePager(internals, { domain })

  const ok = await made.pager.loadMore('expert')

  assert.equal(ok, true)
  assert.equal(made.state.pages.length, 1)
  assert.deepEqual(made.state.pages[0], {
    kind: 'expert',
    // 反向控制：page 必须是 4（3+1），remoteQuery/remoteCategory 必须原样带上；
    // 少带一样，服务端就按「第 1 页、无查询」返回，续页把列表从头覆盖。
    paging: { page: 4, query: '表格', categoryId: 'data' },
  })
})

test('loadMore：不再有下一页时一个请求都不发', async () => {
  const internals = await load()
  const made = makePager(internals, {
    domain: { phase: 'ready', groups: [], hasMore: false, page: 1 },
  })

  assert.equal(await made.pager.loadMore('skill'), false)
  assert.equal(made.state.pages.length, 0)
  assert.equal(made.state.loading, false, '守卫早退不许把 loading 打开')
})

test('loadMore：域状态还没落地时（null / undefined）直接早退', async () => {
  const internals = await load()
  for (const domain of [null, undefined]) {
    const made = makePager(internals, { domain })
    assert.equal(await made.pager.loadMore('connector'), false)
    assert.equal(made.state.pages.length, 0)
  }
})

test('loadMore：一家库都没启用时不发请求——胶囊旧写法会在这里把分组清空', async () => {
  const internals = await load()
  const made = makePager(internals, { providerIds: [] })

  const ok = await made.pager.loadMore('expert')

  assert.equal(ok, false)
  // 反向控制：这条守卫就是胶囊原先缺的那条。没有它，`loadDomain` 会走空 ids
  // 早退分支把 `domains[kind]` 换成 `domainState('ready')`（空 groups）。
  assert.equal(made.state.pages.length, 0, '不该去取页')
  assert.equal(made.state.loading, false)
})

test('loadMore：正在加载时连点第二次不重发，避免同页结果合并出重复行', async () => {
  const internals = await load()
  const made = makePager(internals)
  made.state.loading = true

  assert.equal(await made.pager.loadMore('expert'), false)
  assert.equal(made.state.pages.length, 0)
  made.state.loading = false
})

test('loadMore：取页期间 loading 是打开的，结束后无论成败都收干净', async () => {
  const internals = await load()

  const ok = makePager(internals)
  await ok.pager.loadMore('expert')
  assert.equal(ok.state.loadingWhileFetching, true, '取页期间必须处于加载中（按钮要禁用）')
  assert.equal(ok.state.loading, false, '成功后必须收')

  const bad = makePager(internals, { fail: true })
  const result = await bad.pager.loadMore('expert')
  assert.equal(result, false, '失败要如实返回 false')
  // 反向控制：`setLoading(false)` 若写在 try 里而不是 finally 里，失败后 loading
  // 永远是 true，按钮再也不可点——这是「加载更多点一次就废」的真实成因。
  assert.equal(bad.state.loading, false, '失败后也必须收干净')
  assert.deepEqual(bad.state.failures, ['boom'], '失败要交给调用方提示，不许静默')
})

test('loadMore：没给 onError 时失败也不抛，只返回 false', async () => {
  const internals = await load()
  const made = makePager(internals, { fail: true })
  // 把 onError 拿掉，模拟「这一屏本来就没有提示条」。
  const pager = internals.createDomainPager({
    readDomain: () => made.state.domain,
    readProviderIds: () => made.state.providerIds,
    readLoading: () => made.state.loading,
    setLoading: (value: boolean) => {
      made.state.loading = value
    },
    loadPage: async () => {
      throw new Error('boom')
    },
  })

  assert.equal(await pager.loadMore('expert'), false)
  assert.equal(made.state.loading, false)
})
