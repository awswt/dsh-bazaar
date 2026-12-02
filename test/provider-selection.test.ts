import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 「本会话启用哪几家库」这一组判定。
 *
 * 抽之前这三件事在两个屏各写一遍，而且都已经漂移：
 * - 切一个 id：一份拿已算好的 `on` 布尔决定增删，一份拿 `indexOf` 的 `-1`；
 * - 读 id 列表：一份按 `Array.isArray`，一份按 `phase === 'ready'`——后者在
 *   `applyActive` 回填后必然返回空数组（回填保留了 `previous.phase`），
 *   表现是「刚勾上的库当场从胶囊里消失」；
 * - 新会话自动全选：一份内联 `postJson`、一份复用 `applyActive`，副作用不同。
 */

interface ProviderSelectionInternals {
  toggleInList: (list: unknown, id: string) => string[]
  activeProviderIds: (providers: unknown) => string[]
  autoActivatePlan: (body: unknown) => string[] | null
  createActiveSwitcher: (options: Record<string, unknown>) => {
    apply: (nextIds: string[], opts?: { silent?: boolean }) => Promise<void>
  }
}

async function bootHelpers(): Promise<ProviderSelectionInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.toggleInList, 'function', 'toggleInList 应被导出')
  assert.equal(typeof internals.activeProviderIds, 'function', 'activeProviderIds 应被导出')
  assert.equal(typeof internals.autoActivatePlan, 'function', 'autoActivatePlan 应被导出')
  assert.equal(typeof internals.createActiveSwitcher, 'function', 'createActiveSwitcher 应被导出')
  return internals as unknown as ProviderSelectionInternals
}

test('toggleInList 增删一个 id 且不改入参', async () => {
  const { toggleInList } = await bootHelpers()

  const base = ['workbuddy']
  const added = toggleInList(base, 'doubao')
  assert.deepEqual(added, ['workbuddy', 'doubao'], '不在列表里就追加到末尾')
  assert.deepEqual(base, ['workbuddy'], '不许改入参')

  const removed = toggleInList(added, 'workbuddy')
  assert.deepEqual(removed, ['doubao'], '在列表里就删掉那一位')
  assert.deepEqual(added, ['workbuddy', 'doubao'], '删的时候也不许改入参')

  // 反向控制：连切两次必须回到原状，否则「点两次没反应」这类问题测不出来。
  const roundTrip = toggleInList(toggleInList(base, 'doubao'), 'doubao')
  assert.deepEqual(roundTrip, base, '同一 id 切两次应回到原状')

  // 非数组入参退化成空列表，而不是抛错——调用方可能在首帧拿到 undefined。
  assert.deepEqual(toggleInList(undefined, 'x'), ['x'], 'undefined 按空列表处理')
  assert.deepEqual(toggleInList(null, 'x'), ['x'], 'null 按空列表处理')
})

test('activeProviderIds 只认字段本身，不认 phase', async () => {
  const { activeProviderIds } = await bootHelpers()

  // 反向控制：这正是胶囊原先那份判据错的地方——`applyActive` 回填保留了
  // `previous.phase`，所以「刚切换完」那一刻 phase 还是 loading、id 已经是新值。
  const justSwitched = { phase: 'loading', items: [], activeProviders: ['doubao'], message: null }
  assert.deepEqual(activeProviderIds(justSwitched), ['doubao'], 'phase 还是 loading 也要读出 id')

  assert.deepEqual(
    activeProviderIds({ phase: 'ready', items: [], activeProviders: ['workbuddy'] }),
    ['workbuddy'],
    '正常 ready 态',
  )
  assert.deepEqual(activeProviderIds({ phase: 'ready', items: [] }), [], '字段缺失按空列表')
  assert.deepEqual(
    activeProviderIds({ phase: 'ready', activeProviders: 'workbuddy' }),
    [],
    '非数组按空列表',
  )
  assert.deepEqual(activeProviderIds(null), [], 'null 按空列表')
  assert.deepEqual(activeProviderIds(undefined), [], 'undefined 按空列表')
})

test('autoActivatePlan 只在该会话还没定过、且没有任何启用项时才给方案', async () => {
  const { autoActivatePlan } = await bootHelpers()

  const fresh = {
    initialized: false,
    activeProviders: [],
    items: [{ id: 'workbuddy', enabled: true }, { id: 'doubao', enabled: false }, { id: 'other' }],
  }
  assert.deepEqual(
    autoActivatePlan(fresh),
    ['workbuddy', 'other'],
    '启用的库全选，enabled:false 不入选',
  )

  // 反向控制：已经定过的会话不许被「自动全选」改写。
  assert.equal(
    autoActivatePlan(Object.assign({}, fresh, { initialized: true })),
    null,
    '已初始化不动',
  )
  // 反向控制：已经选过库的会话同样不动。
  assert.equal(
    autoActivatePlan(Object.assign({}, fresh, { activeProviders: ['workbuddy'] })),
    null,
    '已有选择不动',
  )
  // 反向控制：一家都启用不了就不该发出一次空写入。
  assert.equal(
    autoActivatePlan({
      initialized: false,
      activeProviders: [],
      items: [{ id: 'a', enabled: false }],
    }),
    null,
    '全禁用时无方案',
  )
  // `initialized` 缺字段按已初始化处理：老服务端不回这个字段，那时不该替用户选库。
  assert.equal(
    autoActivatePlan({ activeProviders: [], items: [{ id: 'a' }] }),
    null,
    '缺 initialized 不动',
  )
  assert.equal(autoActivatePlan(null), null, 'null 无方案')
})

test('createActiveSwitcher 成功后回填并提示，失败只提示不改状态', async () => {
  const { createActiveSwitcher } = await bootHelpers()

  const calls: Array<{ url: string; body: unknown }> = []
  interface ProvidersBox {
    phase: string
    items: Array<{ id: string }>
    activeProviders: string[]
    message: string
  }
  let providersState: ProvidersBox = {
    phase: 'loading',
    items: [{ id: 'workbuddy' }],
    activeProviders: [],
    message: '旧错误',
  }
  let tick = 0
  let resetCount = 0
  const notices: Array<{ text: string; kind: string | undefined }> = []

  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : null,
      })
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as unknown as Response
    }) as typeof fetch
    const switcher = createActiveSwitcher({
      getSessionId: () => 'sess-1',
      setProviders: (updater: ProvidersBox | ((prev: ProvidersBox) => ProvidersBox)) => {
        providersState = typeof updater === 'function' ? updater(providersState) : updater
      },
      setTick: (updater: number | ((prev: number) => number)) => {
        tick = typeof updater === 'function' ? updater(tick) : updater
      },
      showNotice: (text: string, kind?: string) => notices.push({ text, kind }),
      resetDomains: () => {
        resetCount += 1
      },
    })

    await switcher.apply(['workbuddy', 'doubao'])
    assert.equal(calls.length, 1, '应发出一次写入')
    assert.deepEqual(calls[0]?.body, {
      sessionId: 'sess-1',
      activeProviders: ['workbuddy', 'doubao'],
    })
    assert.deepEqual(providersState.activeProviders, ['workbuddy', 'doubao'], '本地回填新选择')
    assert.equal(providersState.message, '旧错误', '回填不许抹掉正在显示的错误')
    assert.equal(providersState.phase, 'loading', '回填不许改取数进度')
    assert.equal(resetCount, 1, '注入了 resetDomains 就要调')
    assert.equal(tick, 1, 'tick 前进一次')
    assert.equal(notices.length, 1, '成功应提示一次')
    assert.match(notices[0]?.text ?? '', /已在当前会话启用 2 个来源/, '提示要说清启用了几家')

    // 反向控制：清空是合法空态，提示不能是「启用 0 个」。
    await switcher.apply([])
    assert.match(notices[1]?.text ?? '', /已清空本会话的来源/, '空态有专门文案')

    // 反向控制：`silent` 只给自动激活用，不许弹提示，但回填必须照做。
    await switcher.apply(['doubao'], { silent: true })
    assert.equal(notices.length, 2, 'silent 不弹提示')
    assert.deepEqual(providersState.activeProviders, ['doubao'], 'silent 也要回填')
    assert.equal(tick, 3, 'silent 也要推进 tick')

    // 失败路径：状态不动，只提示。
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({ error: { message: 'boom' } }),
      }) as unknown as Response) as typeof fetch
    const before = providersState.activeProviders.slice()
    await switcher.apply(['other'])
    assert.deepEqual(providersState.activeProviders, before, '失败不许回填')
    assert.equal(notices.length, 3, '失败提示一次')
    assert.equal(notices[2]?.kind, 'error', '失败用 error 样式')

    // 反向控制：silent 的失败也不该弹提示（自动激活失败不该在挂载瞬间报警）。
    await switcher.apply(['other'], { silent: true })
    assert.equal(notices.length, 3, 'silent 失败不提示')
  } finally {
    globalThis.fetch = originalFetch
  }
})
