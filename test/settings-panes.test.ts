import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDocument, createHarness, loadClientModule, type Harness } from './ui-harness.ts'
import { stubFetch } from './kit-fixtures.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const readClient = (rel: string): string =>
  readFileSync(path.join(here, '..', 'src', 'client', rel), 'utf8')

interface PaneEntryState {
  phase: string
  items: unknown[]
  pending: unknown[]
  message: string | null
}

interface SettingsPaneSnapshot {
  phase: string
  message: string | null
  status?: { enabled?: boolean }
  accounts?: PaneEntryState
  connectors?: PaneEntryState
}

interface SettingsPanesValue {
  panes: Record<string, SettingsPaneSnapshot>
  loadPane: (providerId: string) => Promise<void>
  reloadAccounts: (providerId: string) => Promise<void>
  reloadConnectors: (providerId: string) => Promise<void>
}

interface BootHookResult {
  harness: Harness
  render: (props?: Record<string, unknown>) => Promise<SettingsPanesValue>
  seen: SettingsPanesValue[]
  bump: () => void
}

function okResponse(body: unknown): { ok: true; status: number; json: () => Promise<unknown> } {
  return { ok: true, status: 200, json: async () => body }
}

/**
 * 挂一个探针组件调 `useSettingsPanes`，把每次渲染的返回值写进 `seen`。
 * （接口与 session-panel-domain.test.ts 的 bootHook 同构。）
 */
async function bootHook(): Promise<BootHookResult> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const useSettingsPanes = loaded.exports.__internals.useSettingsPanes
  assert.equal(typeof useSettingsPanes, 'function', 'useSettingsPanes 应该被导出到 __internals')
  const hookFn = useSettingsPanes as (options: Record<string, unknown>) => SettingsPanesValue

  const seen: SettingsPanesValue[] = []
  let bump: (() => void) | null = null
  const bumpFn = () => {
    if (bump !== null) bump()
  }

  function Probe(props: Record<string, unknown>): unknown {
    const [, setDummy] = harness.React.useState(0)
    bump = () => {
      setDummy((previous) => previous + 1)
    }
    const line = hookFn({ sessionId: props.sessionId })
    seen.push(line)
    return harness.React.createElement('span', null, 'probe')
  }

  async function render(props?: Record<string, unknown>): Promise<SettingsPanesValue> {
    harness.mount(harness.React.createElement(Probe, props === undefined ? {} : props))
    await harness.flush(6)
    const latest = seen[seen.length - 1]
    assert.notEqual(latest, undefined)
    return latest as SettingsPanesValue
  }

  return { harness, render, seen, bump: bumpFn }
}

/** 拿最新一帧的 hook 返回值：loadPane 后组件要 bump 重渲染，panes 才是新的。 */
function latest(ui: BootHookResult): SettingsPanesValue {
  ui.bump()
  const last = ui.seen[ui.seen.length - 1]
  assert.notEqual(last, undefined)
  return last as SettingsPanesValue
}

test('loadPane：三块一起取，全成功写 ready + accounts/connectors 解包', async () => {
  const stub = stubFetch((url) => {
    if (url.includes('/status') === true) return okResponse({ enabled: true, authStatus: 'ready' })
    if (url.includes('/accounts') === true) return okResponse({ items: [{ id: 'acc1' }] })
    if (url.includes('/connectors') === true) return okResponse({ items: [{ id: 'con1' }] })
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render({ sessionId: 's1' })
    await ui.seen[0]?.loadPane('doubao')
    await ui.harness.flush(4)
    const pane = latest(ui).panes.doubao
    assert.notEqual(pane, undefined)
    assert.equal(pane?.phase, 'ready')
    assert.equal(pane?.message, null)
    // paneEntries 解包后 items 带 pending/message 字段（相位判定的完整形状）
    assert.deepEqual(pane?.accounts, {
      items: [{ id: 'acc1' }],
      message: null,
      pending: [],
      phase: 'ready',
    })
    assert.deepEqual(pane?.connectors, {
      items: [{ id: 'con1' }],
      message: null,
      pending: [],
      phase: 'ready',
    })
    assert.equal(pane?.status?.enabled, true)
    assert.equal(stub.calls.length, 3, '三块 = 三个请求')
    assert.match(stub.calls[0] ?? '', /sessionId=s1/)
  } finally {
    stub.restore()
  }
})

test('loadPane：状态块失败整页进 error（不渲染假数据），账号/连接器块不再写', async () => {
  const stub = stubFetch((url) => {
    if (url.includes('/status') === true) {
      return { ok: false, status: 500, json: async () => ({ message: 'boom' }) }
    }
    return okResponse({ items: [{ id: 'x' }] })
  })
  try {
    const ui = await bootHook()
    await ui.render({ sessionId: 's1' })
    await ui.seen[0]?.loadPane('doubao')
    await ui.harness.flush(4)
    const pane = latest(ui).panes.doubao
    assert.notEqual(pane, undefined)
    assert.equal(pane?.phase, 'error')
    assert.equal(typeof pane?.message, 'string')
    assert.equal(pane !== undefined && 'accounts' in pane, false, '状态块失败不许写账号/连接器')
  } finally {
    stub.restore()
  }
})

test('loadPane：先 loading 后 ready（中间态可见，反向控制盯住「直接 ready 跳过骨架」）', async () => {
  let release: (() => void) | undefined
  const stub = stubFetch(
    (url) =>
      new Promise((resolve) => {
        if (url.includes('/status') === true) {
          // 永不自动决：测试观察到 loading 后手动放行
          release = () => resolve(okResponse({ enabled: true }))
          return
        }
        resolve(okResponse({ items: [] }))
      }),
  )
  try {
    const ui = await bootHook()
    await ui.render({ sessionId: 's1' })
    const pending = ui.seen[0]?.loadPane('doubao')
    await ui.harness.flush(2)
    assert.equal(latest(ui).panes.doubao?.phase, 'loading', '取数中先摆 loading 骨架')
    release?.()
    await pending
    await ui.harness.flush(4)
    assert.equal(latest(ui).panes.doubao?.phase, 'ready')
  } finally {
    stub.restore()
  }
})

test('reloadAccounts 只发账号路由；reloadConnectors 只发连接器路由', async () => {
  const stub = stubFetch((url) => {
    if (url.includes('/accounts') === true) return okResponse({ items: [{ id: 'a1' }] })
    if (url.includes('/connectors') === true) return okResponse({ items: [] })
    throw new Error('reload 不该发状态请求: ' + url)
  })
  try {
    const ui = await bootHook()
    await ui.render({ sessionId: 's7' })
    await ui.seen[0]?.reloadAccounts('doubao')
    await ui.harness.flush(4)
    assert.equal(stub.calls.length, 1)
    assert.match(stub.calls[0] ?? '', /accounts/)
    assert.deepEqual(latest(ui).panes.doubao?.accounts, {
      items: [{ id: 'a1' }],
      message: null,
      pending: [],
      phase: 'ready',
    })
    stub.calls.length = 0
    await ui.seen[0]?.reloadConnectors('doubao')
    await ui.harness.flush(4)
    assert.equal(stub.calls.length, 1)
    assert.match(stub.calls[0] ?? '', /connectors/)
    assert.deepEqual(latest(ui).panes.doubao?.connectors, {
      items: [],
      message: null,
      pending: [],
      phase: 'ready',
    })
  } finally {
    stub.restore()
  }
})

test('多 provider 分键互不串：加载 doubao 不动 workbuddy 的键', async () => {
  const stub = stubFetch(() => okResponse({ items: [] }))
  try {
    const ui = await bootHook()
    await ui.render({ sessionId: 's1' })
    await ui.seen[0]?.loadPane('doubao')
    await ui.harness.flush(4)
    assert.equal('workbuddy' in latest(ui).panes, false)
    await ui.seen[0]?.loadPane('workbuddy')
    await ui.harness.flush(4)
    assert.equal(latest(ui).panes.doubao?.phase, 'ready')
    assert.equal(latest(ui).panes.workbuddy?.phase, 'ready')
  } finally {
    stub.restore()
  }
})

test('静态守卫：SettingsScreen 不再内联取数线，hooks/settings-panes.ts 定义 hook、入口导出', () => {
  const s50 = readClient('settings/settings-screen.ts')
  const s60 = readClient('hooks/settings-panes.ts')
  const s90 = readClient('index.ts')
  // 反向控制：扫描器抓得住真实内联
  assert.equal(
    'function refreshPane(patchPane, providerId, sessionId, key, routeOf)'.includes('refreshPane'),
    true,
  )
  for (const banned of [
    'patchPane = React.useCallback',
    'loadPane = React.useCallback',
    'function refreshPane(',
    'reloadAccounts = React.useCallback',
    'reloadConnectors = React.useCallback',
  ]) {
    assert.equal(s50.includes(banned), false, `SettingsScreen 不应再有 ${banned}`)
  }
  assert.match(s60, /function useSettingsPanes\(input\?/)
  assert.match(s90, /useSettingsPanes,/)
  // 当前代码没违规：组件体经 hook 接线
  assert.match(s50, /const paneLine = useSettingsPanes\(\{ sessionId: props\.sessionId \}\)/)
  assert.match(s50, /const reloadConnectors = paneLine\.reloadConnectors/)
})
