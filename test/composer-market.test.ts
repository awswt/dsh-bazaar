import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule, type Harness } from './ui-harness.ts'
import { stubFetch } from './kit-fixtures.ts'

/**
 * `useComposerMarket` 的用例：从 `ComposerEntry` 里切出来的「市场浏览线」hook。
 *
 * 这条线管四件事：三域缓存（domains/queryMap/categoryMap）、取数（loadDomain）、
 * 翻页（loadMoreFor）与按筛选条件重取第一页（domainReloader.reload）。它们原先
 * 长在组件体里，判据散布近 150 行；抽成 hook 后可以在这里一次说清一条判据，
 * 不必在两屏 e2e 里摆一整套假后端才能碰到「换分类不闪骨架」这类中间态。
 *
 * 注意：`loadClientModule` 用 `new Function('require', 'window', 'document', body)`
 * 把 `window` / `document` 注入成**形参**，出网走 `globalThis.fetch`（`getJson`
 * 的桩点），所以换 DOM 必须走 env 参数、换网络必须换 globalThis.fetch。
 *
 * 每条都带反向控制：先证明「判据删掉会红」，再证明「当前实现不踩它」。
 */

interface DomainSnapshot {
  phase: string
  groups: Array<Record<string, unknown>>
  hasMore: boolean
  page: number
  total: number
  remoteQuery: string
  remoteCategory: string
  message: string | null
}

interface ComposerMarketValue {
  domains: Record<'expert' | 'skill' | 'connector', DomainSnapshot | null>
  loadDomain: (kind: string, options?: Record<string, unknown>) => Promise<void>
  domainReloader: {
    reload: (kind: string, overrides?: Record<string, unknown>) => Promise<void>
  }
  searchDebounce: {
    schedule: (fn: () => void) => void
    cancel: () => void
  }
}

interface BootResult {
  harness: Harness
  render: (props?: Record<string, unknown>) => Promise<ComposerMarketValue>
  seen: ComposerMarketValue[]
  notices: string[]
  disabledWrites: string[][]
}

const READY_DOMAIN: DomainSnapshot = {
  phase: 'ready',
  groups: [
    { providerId: 'workbuddy', displayName: 'WorkBuddy', status: 'ok', items: [{ id: 'a-1' }] },
  ],
  hasMore: false,
  page: 1,
  total: 1,
  remoteQuery: '',
  remoteCategory: '',
  message: null,
}

function okResponse(body: unknown): { ok: true; status: number; json: () => Promise<unknown> } {
  return { ok: true, status: 200, json: async () => body }
}

const PROVIDERS_READY = {
  phase: 'ready',
  items: [{ id: 'workbuddy', enabled: true }],
  activeProviders: ['workbuddy'],
  message: null,
}

/**
 * 挂一个探针组件：调 `useComposerMarket`，把每次渲染的返回值写进 `seen`。
 * `providers` / `kind` 走 prop，`showNotice` / `onDisabledIds` 用注入点收集调用。
 */
async function bootHook(inputOverrides?: Record<string, unknown>): Promise<BootResult> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const useComposerMarket = loaded.exports.__internals.useComposerMarket
  assert.equal(typeof useComposerMarket, 'function', 'useComposerMarket 应该被导出到 __internals')
  const hookFn = useComposerMarket as (options: Record<string, unknown>) => ComposerMarketValue

  const notices: string[] = []
  const disabledWrites: string[][] = []
  const seen: ComposerMarketValue[] = []

  function Probe(props: Record<string, unknown>): unknown {
    const market = hookFn({
      sessionId: 's-1',
      providers: props.providers,
      kind: props.kind,
      showNotice: (message: string) => {
        notices.push(message)
      },
      onDisabledIds: (ids: string[]) => {
        disabledWrites.push(ids)
      },
      ...(inputOverrides === undefined ? {} : inputOverrides),
    })
    seen.push(market)
    return harness.React.createElement('span', null, 'probe')
  }

  async function render(props?: Record<string, unknown>): Promise<ComposerMarketValue> {
    harness.mount(harness.React.createElement(Probe, props === undefined ? {} : props))
    // mount() 同步跑 effect，但 effect 里的异步取数与 setState 要 flush 几轮才落地。
    await harness.flush(6)
    const latest = seen[seen.length - 1]
    assert.notEqual(latest, undefined)
    return latest as ComposerMarketValue
  }

  return { harness, render, seen, notices, disabledWrites }
}

function latestMarket(ui: BootResult): ComposerMarketValue {
  const latest = ui.seen[ui.seen.length - 1]
  assert.notEqual(latest, undefined)
  return latest as ComposerMarketValue
}

test('kind 打开且域为空时自动首载，域已有数据不重发', async () => {
  const stub = stubFetch(() => okResponse(READY_DOMAIN))
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, kind: null })
    const before = stub.calls.length
    assert.equal(before, 0, 'kind 为 null 时一条请求都不发')

    await ui.render({ providers: PROVIDERS_READY, kind: 'skill' })
    assert.ok(stub.calls.length > 0, 'kind 打开且域为 null 必须发起首载')
    const afterFirst = stub.calls.length

    // 同一个 kind 再渲染：域已是 ready，不能重发（首载只做一次）。
    await ui.render({ providers: PROVIDERS_READY, kind: 'skill' })
    assert.equal(stub.calls.length, afterFirst, '域已有数据时再渲染不许重发')
  } finally {
    stub.restore()
  }
})

test('空库早退写成 ready，不发请求（反向控制盯住「没启用却报错」）', async () => {
  const stub = stubFetch(() => {
    throw new Error('空库不该出网')
  })
  try {
    const ui = await bootHook()
    const market = await ui.render({
      providers: { phase: 'ready', items: [], activeProviders: [], message: null },
      kind: 'expert',
    })
    assert.equal(stub.calls.length, 0, '一家库都没启用时不许出网')
    const domain = market.domains.expert
    assert.notEqual(domain, null)
    assert.equal(domain?.phase, 'ready', '空库早退必须是 ready（不是 error：没启用不是读失败）')
    assert.deepEqual(domain?.groups, [])
  } finally {
    stub.restore()
  }
})

test('换分类重取时保住已有分组，不闪成空骨架', async () => {
  let calls = 0
  const stub = stubFetch(() => {
    calls += 1
    if (calls === 1) return okResponse(READY_DOMAIN)
    // 第二次（重取）延迟一点，让「loading 中」这个中间态可被观察到。
    return new Promise((resolve) => {
      setTimeout(() => resolve(okResponse(READY_DOMAIN)), 5)
    })
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, kind: 'skill' })
    // 触发按当前筛选重取第一页。
    const market = latestMarket(ui)
    const pending = market.domainReloader.reload('skill', { query: '新词' })
    await ui.harness.flush(2)
    const loading = latestMarket(ui).domains.skill
    assert.notEqual(loading, null)
    assert.equal(loading?.phase, 'loading', '重取期间应是 loading')
    // 反向控制判据：loading 中 groups 必须还在——整域清空会让面板闪成空骨架。
    assert.equal(loading?.groups.length, 1, 'loading 期间必须保住上一状态的分组')
    await pending
    await ui.harness.flush(8)
    assert.equal(latestMarket(ui).domains.skill?.phase, 'ready', '取完回到 ready')
  } finally {
    stub.restore()
  }
})

test('连接器域取数成功后无条件回写停用表（空表也是答案）', async () => {
  const stub = stubFetch((url) => {
    if (url.includes('view=plugins')) {
      return okResponse({ disabled: ['conn-1', 'conn-1', 'conn-2'] })
    }
    return okResponse(READY_DOMAIN)
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, kind: 'connector' })
    assert.deepEqual(ui.disabledWrites, [['conn-1', 'conn-2']], '停用表必须回写且按出现顺序去重')
    // 再取一次：无条件回写，不是「有变化才写」。
    const count = ui.disabledWrites.length
    await ui.render({ providers: PROVIDERS_READY, kind: null })
    await ui.render({ providers: PROVIDERS_READY, kind: 'connector' })
    assert.equal(ui.disabledWrites.length, count + 0, '域已有数据时不重取、不重复回写')
  } finally {
    stub.restore()
  }
})

test('空停用表也必须回写（反向控制盯住「分组为空时旧表残留」）', async () => {
  let flatCalls = 0
  const stub = stubFetch((url) => {
    if (url.includes('view=plugins')) {
      flatCalls += 1
      return okResponse(flatCalls === 1 ? { disabled: ['stale-1'] } : { disabled: [] })
    }
    if (flatCalls === 1) return okResponse(READY_DOMAIN)
    // 第二次取数：groups 为空、停用表为空。
    return okResponse({
      phase: 'ready',
      groups: [],
      hasMore: false,
      page: 1,
      total: 0,
      remoteQuery: '',
      remoteCategory: '',
      message: null,
    })
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, kind: 'connector' })
    assert.deepEqual(ui.disabledWrites[0], ['stale-1'], '首载先拿到旧表')
    void latestMarket(ui).domainReloader.reload('connector', { query: '' })
    await ui.harness.flush(8)
    const last = ui.disabledWrites[ui.disabledWrites.length - 1]
    assert.deepEqual(last, [], '空表是无条件答案，必须覆盖旧表（否则旧 id 误标新库的行）')
  } finally {
    stub.restore()
  }
})

test('加载更多失败走提示条，不清掉已有分组', async () => {
  let calls = 0
  const stub = stubFetch(() => {
    calls += 1
    if (calls === 1) return okResponse(READY_DOMAIN)
    throw new Error('上游断了')
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, kind: 'skill' })
    const market = latestMarket(ui)
    await market.loadDomain('skill', { append: true, page: 2, query: '', categoryId: '' })
    await ui.harness.flush(4)
    assert.equal(ui.notices.length, 1, 'append 失败必须弹提示条')
    const firstNotice = ui.notices[0] ?? ''
    assert.ok(firstNotice.includes('加载更多失败'), '提示文案必须带「加载更多失败」前缀')
    assert.ok(firstNotice.includes('上游断了'), '提示必须带上游原因，不许吞掉')
    const domain = latestMarket(ui).domains.skill
    assert.notEqual(domain, null)
    assert.equal(domain?.phase, 'ready', 'append 失败不清域：分组还在')
    assert.deepEqual(domain?.groups.length, 1, '已有分组不许被失败抹掉')
  } finally {
    stub.restore()
  }
})

test('非 append 失败且手上无分组时才让位错误页，message 必须带上原因', async () => {
  const stub = stubFetch(() => {
    throw new Error('首载就断了')
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, kind: 'expert' })
    const domain = latestMarket(ui).domains.expert
    assert.notEqual(domain, null)
    assert.equal(domain?.phase, 'error', '首载失败且无内容：错误页')
    assert.ok(
      String(domain?.message ?? '').includes('首载就断了'),
      '错误 message 必须带原因（fetch 抛错折成网络错误后仍含原文）',
    )
  } finally {
    stub.restore()
  }
})

test('卸载清理随线搬入：防抖排程后 cancel 不发、到期只发一次', async () => {
  let calls = 0
  const stub = stubFetch(() => {
    calls += 1
    return okResponse(READY_DOMAIN)
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, kind: 'skill' })
    const market = latestMarket(ui)
    // 连排三次：同一槽位只留最后一次，到期只发一次远端请求。
    market.searchDebounce.schedule(() => {
      void market.domainReloader.reload('skill', { query: '词一' })
    })
    market.searchDebounce.schedule(() => {
      void market.domainReloader.reload('skill', { query: '词二' })
    })
    market.searchDebounce.cancel()
    await new Promise((resolve) => setTimeout(resolve, 450))
    const afterCancel = calls
    assert.equal(afterCancel, 1, 'cancel 后待发的防抖请求不许补发（首载那 1 次之外）')
    market.searchDebounce.schedule(() => {
      void market.domainReloader.reload('skill', { query: '词三' })
    })
    await new Promise((resolve) => setTimeout(resolve, 450))
    assert.equal(calls, afterCancel + 1, '到期只发一次，防抖窗口内的连打合并成一次')
  } finally {
    stub.restore()
  }
})

test('静态守卫：ComposerEntry 不许再内联这条线的判据（反向控制）', async () => {
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const composer = await fs.readFile(
    path.join(here, '..', 'src', 'client', 'composer', 'composer-entry.ts'),
    'utf8',
  )
  const market = await fs.readFile(
    path.join(here, '..', 'src', 'client', 'hooks', 'composer-market.ts'),
    'utf8',
  )

  // 判据只许住在 hook 里：组件体里再出现第二份「首载守卫」「append 失败收场」就是分叉。
  assert.equal(
    composer.includes('void loadDomain(kind)'),
    false,
    '首载守卫已搬进 hook，组件体不许留副本',
  )
  assert.equal(
    composer.includes('domainLoading(previous'),
    false,
    'domainLoading 收场已搬进 hook，组件体不许留副本',
  )
  assert.equal(
    composer.includes('mergeDomainGroups(current.groups'),
    false,
    'append 合并已搬进 hook，组件体不许留副本',
  )
  assert.equal(market.includes('void loadDomain(kind)'), true, 'hook 里必须有首载守卫')

  // hook 的导出接线：__internals 里没有它，测试与未来消费方都摸不到。
  const exportsSource = await fs.readFile(
    path.join(here, '..', 'src', 'client', 'index.ts'),
    'utf8',
  )
  assert.equal(
    exportsSource.includes('useComposerMarket'),
    true,
    '__internals 必须导出 useComposerMarket',
  )
})
