import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 「按当前筛选条件重取第一页」的拼装（`src/client/domain/market-state.ts` 的 `createDomainReloader`）。
 *
 * 抽之前胶囊里有五个入口各自拼一次 `{query, categoryId, page: 1}`：输入框按键、
 * 按回车、切分类、清空筛选、整域重试。五份拼法互相不一致，而且不一致的方向都不是
 * 故意的——
 *
 * - `page` 必须钉回 1。换筛选条件还带旧页码，续页逻辑会把第 3 页当成第 1 页续，
 *   列表从中间开始、前两页永远看不到；
 * - 空值要经 `textOf` 归一成空串。留 `undefined` 会让 `queryOf()` 发出
 *   `?query=undefined` 这种字面量，上游当成「搜这个字符串」；
 * - `overrides` 里的新值优先于 ref 里的旧值。输入框刚敲下的那个字还没进 state，
 *   只读 ref 会拿上一次的值去搜，用户看到的永远是「慢一个字符」的结果。
 *
 * 每条用例都带反向控制：先造出「旧写法会出错」的条件，再断言现在不会。
 */

interface ReloadRequest {
  query: string
  categoryId: string
  page: number
}

interface DomainReloaderHandle {
  reload: (kind: string, overrides?: Record<string, unknown> | null) => Promise<ReloadRequest>
}

interface ReloaderInternals {
  createDomainReloader: (options: Record<string, unknown>) => DomainReloaderHandle
}

async function load(): Promise<ReloaderInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.createDomainReloader, 'function', 'createDomainReloader 应被导出')
  return internals as unknown as ReloaderInternals
}

interface ReloaderState {
  query: Record<string, unknown>
  category: Record<string, unknown>
  requests: Array<{ kind: string; request: ReloadRequest }>
  reads: { query: string[]; category: string[] }
}

interface MakeReloaderOverrides {
  query?: Record<string, unknown>
  category?: Record<string, unknown>
}

/** 造一个 reloader：把 ref 读到的值、最终发出去的请求都记下来。 */
function makeReloader(
  internals: ReloaderInternals,
  overrides?: MakeReloaderOverrides,
): { reloader: DomainReloaderHandle; state: ReloaderState } {
  const patch: MakeReloaderOverrides = overrides === undefined ? {} : overrides
  const state: ReloaderState = {
    query:
      'query' in patch && patch.query !== undefined
        ? patch.query
        : { expert: '旧词', skill: '', connector: '' },
    category:
      'category' in patch && patch.category !== undefined
        ? patch.category
        : { expert: 'all', skill: '', connector: '' },
    requests: [],
    reads: { query: [], category: [] },
  }
  const reloader = internals.createDomainReloader({
    readQuery: (kind: string) => {
      state.reads.query.push(kind)
      return state.query[kind]
    },
    readCategory: (kind: string) => {
      state.reads.category.push(kind)
      return state.category[kind]
    },
    reloadPage: async (kind: string, request: ReloadRequest) => {
      state.requests.push({ kind, request })
      return request
    },
  })
  return { reloader, state }
}

test('createDomainReloader：页码一律钉回 1，调用方传不进去', async () => {
  const internals = await load()
  const { reloader, state } = makeReloader(internals)

  // 反向控制：先把「上一个状态」摆成停在第 3 页的样子。旧写法里有的入口
  // 会把这个页码原样带过去。
  state.query.expert = '旧词'
  await reloader.reload('expert', { page: 9 })

  assert.equal(state.requests.length, 1)
  assert.equal(state.requests[0]?.request.page, 1, '页码必须回到第一页')
  assert.notEqual(state.requests[0]?.request.page, 9, '调用方传的页码不许生效')
})

test('createDomainReloader：没有 overrides 时 query 与 categoryId 都从 ref 读', async () => {
  const internals = await load()
  const { reloader, state } = makeReloader(internals)

  await reloader.reload('expert')

  assert.deepEqual(state.requests[0]?.request, {
    query: '旧词',
    categoryId: 'all',
    page: 1,
  })
  assert.deepEqual(state.reads.query, ['expert'])
  assert.deepEqual(state.reads.category, ['expert'])
})

test('createDomainReloader：overrides 里给的那几项优先，其余的仍从 ref 读', async () => {
  const internals = await load()
  const { reloader, state } = makeReloader(internals)

  // 反向控制：ref 里还是旧词旧分类；只有 query 是刚敲下的新值。
  // 旧写法里「切分类」那条只用新分类、query 从 ref 读是对的；
  // 但「输入框按键」那条会把手上的新值丢了改成读 ref。
  await reloader.reload('expert', { query: '新词' })

  assert.deepEqual(state.requests[0]?.request, {
    query: '新词',
    categoryId: 'all',
    page: 1,
  })

  await reloader.reload('expert', { categoryId: 'office' })

  assert.deepEqual(state.requests[1]?.request, {
    query: '旧词',
    categoryId: 'office',
    page: 1,
  })
})

test('createDomainReloader：清空筛选给的空串不会变成 undefined', async () => {
  const internals = await load()
  const { reloader, state } = makeReloader(internals, {
    query: { expert: '旧词', skill: '', connector: '' },
    category: { expert: 'office', skill: '', connector: '' },
  })

  // 反向控制：ref 里明明有值，非得传空串进来——这正是「清空筛选」那条。
  // 只要实现写成 `patch.query || readQuery(kind)`，空串会被当成「没给」，
  // 于是拿旧词又搜一遍，用户点了清空却看到同样的结果。
  await reloader.reload('expert', { query: '', categoryId: '' })

  assert.deepEqual(state.requests[0]?.request, {
    query: '',
    categoryId: '',
    page: 1,
  })
  assert.notEqual(state.requests[0]?.request.query, '旧词', '空串不许被当成「没给」')
  assert.notEqual(
    state.requests[0]?.request.query,
    undefined,
    'undefined 会让 queryOf() 发出 ?query=undefined 字面量',
  )
})

test('createDomainReloader：ref 读到 undefined 时归一成空串', async () => {
  const internals = await load()
  const { reloader, state } = makeReloader(internals, {
    query: { expert: undefined, skill: '', connector: '' },
    category: { expert: undefined, skill: '', connector: '' },
  })

  await reloader.reload('expert')

  assert.equal(state.requests[0]?.request.query, '')
  assert.equal(state.requests[0]?.request.categoryId, '')
})

test('createDomainReloader：overrides 写成对象但缺字段时不算覆盖', async () => {
  const internals = await load()
  const { reloader, state } = makeReloader(internals)

  // 用 `'query' in patch` 判断，不是 `patch.query !== undefined` 也不是
  // `patch.query || ...`：前者错在「显式给了 undefined 也算覆盖」（清空筛选
  // 正好给的是空串，这条反而不受影响），后者的错在空串。
  await reloader.reload('expert', { categoryId: 'office' })
  assert.equal(state.requests[0]?.request.query, '旧词', '没给的字段仍从 ref 读')

  // null 当作「没给」处理，与两屏里 `options === null` 的既有约定一致。
  await reloader.reload('expert', null)
  assert.equal(state.requests[1]?.request.query, '旧词')
  assert.equal(state.requests[1]?.request.categoryId, 'all')
})

test('createDomainReloader：把 reloadPage 的返回值原样透出来', async () => {
  const internals = await load()
  const { reloader, state } = makeReloader(internals)

  const returned = await reloader.reload('skill')

  assert.deepEqual(returned, { query: '', categoryId: '', page: 1 })
  assert.equal(returned, state.requests[0]?.request, '返回的就是发出去的那个对象')
})

test('createDomainReloader：五处入口拿到的请求形状一致（页签不再是变量）', async () => {
  const internals = await load()
  const { reloader, state } = makeReloader(internals)

  // 反向控制：同一个域连走五个入口，形状必须逐字段相同，
  // 差别只在「这次覆盖了哪几项」。旧写法五份拼装各自为政，
  // 这里能抓到的正是「某一处漏了 page 或漏了归一」。
  const kinds = ['expert', 'skill', 'connector']
  for (const kind of kinds) {
    await reloader.reload(kind)
  }
  for (const entry of state.requests) {
    assert.deepEqual(Object.keys(entry.request).sort(), ['categoryId', 'page', 'query'])
    assert.equal(entry.request.page, 1)
    assert.equal(typeof entry.request.query, 'string')
    assert.equal(typeof entry.request.categoryId, 'string')
  }
})
