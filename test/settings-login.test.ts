import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule, type Harness } from './ui-harness.ts'
import { stubFetchPayload } from './kit-fixtures.ts'

/**
 * `useSettingsLogin` 的用例：设置页（`SettingsScreen`）的「动作线」hook。
 *
 * 七段动作（连接器动作 / 本页连接 / 令牌提交 / 登录轮询 / 发起登录 / 刷新凭证 /
 * 取消登录）与三份 state（ui / confirm / tokenTarget）原先长在
 * `SettingsScreen` 体内各一段 `useCallback`；判据逐字搬进
 * `src/client/hooks/settings-login.ts` 的 `useSettingsLogin()` 后，差异只剩注入项
 * （`scope` / `reloadAccounts` / `loadPane` / `reloadConnectors` / `loadProviders` /
 * `readListItems`）。这里钉住的是**装配与分流**层：
 *
 *   1. 三份 state 归 hook 持有，`ui` 经渲染返回值可见；
 *   2. 直登分流走 `readListItems()` 注入——hook 不认识列表 state，列表留在
 *      组件体（屏 A 特有的「保留当前选中项」语义不走 hook）；
 *   3. `pollLogin` 的 pending 不落状态、成功落 `reloadAccounts`+`loadPane`；
 *   4. `cancelLogin` 先读当前槽再清——`uiRef` 镜像 ref 保证读到最新值；
 *   5. `connectConnectorHere` 的 `needsToken` 弹令牌表单（tokenTarget state），
 *      `submitToken` 经 `tokenTargetRef` 读目标并提交后清空；
 *   6. `resumePendingLogin` 的守卫序：pane/accounts/pending 空、已有等待态、
 *      已驱动——任何一档命中都不发起新轮询。
 *
 * 每条都带反向控制：先证明「判据删掉会红」，再证明「当前实现不踩它」。
 */

interface ProviderUiSlot {
  busy?: string | null
  login?: { loginId?: string; url?: string | null; region?: unknown } | null
}

interface TokenTargetState {
  providerId: string
  item: { id: string }
  credentialLabel: string
  credentialHelp: string
  message: string
}

interface SettingsLoginValue {
  ui: Record<string, ProviderUiSlot>
  confirm: unknown
  tokenTarget: TokenTargetState | null
  patchUi: (providerId: string, patch: Partial<ProviderUiSlot>) => void
  startLogin: (providerId: string) => Promise<void>
  pollLogin: (providerId: string, loginId: string) => Promise<void>
  cancelLogin: (providerId: string) => Promise<void>
  connectConnectorHere: (providerId: string, item: { id: string }) => Promise<void>
  submitToken: (token: string) => Promise<void>
  runConnectorAction: (providerId: string, item: { id: string }, action: string) => Promise<void>
  resumePendingLogin: (providerId: string, pane: Record<string, unknown> | null) => void
  toggleProviderEnabled: (providerId: string, enabled: boolean) => Promise<void>
}

interface FakeSettingsScope {
  timers: Array<{ key: unknown; fn: unknown; ms: number }>
  driven: Array<{ loginId: unknown; providerId: unknown }>
  start: (key: unknown, fn: unknown, ms: number) => void
  stop: (key: unknown) => void
  stopAll: () => void
  releaseDriven: (loginId: unknown) => void
  markDriven: (loginId: unknown, providerId: unknown) => void
  isDriven: (loginId: unknown) => boolean
}

interface RecordedCalls {
  notices: string[]
  reloadAccounts: string[]
  loadPane: string[]
  reloadConnectors: string[]
  loadProviders: number
  listItems: number[]
}

interface BootHookResult {
  harness: Harness
  render: (props?: Record<string, unknown>) => Promise<SettingsLoginValue>
  seen: SettingsLoginValue[]
  calls: RecordedCalls
  scope: FakeSettingsScope
}

const PROVIDERS_DOUBAO = {
  phase: 'ready',
  items: [{ id: 'doubao', enabled: true, actions: ['login'] }],
  activeProviders: ['doubao'],
  message: null,
}

function okResponse(body: unknown): { ok: true; status: number; json: () => Promise<unknown> } {
  return { ok: true, status: 200, json: async () => body }
}

/** 只记 key 不排真定时器的 scope（与 market-actions-hook.test.ts 同款）。 */
function fakeScope(): FakeSettingsScope {
  const timers: Array<{ key: unknown; fn: unknown; ms: number }> = []
  const driven: Array<{ loginId: unknown; providerId: unknown }> = []
  return {
    timers,
    driven,
    start(key, fn, ms) {
      timers.push({ key, fn, ms })
    },
    stop(key) {
      const at = timers.findIndex((entry) => entry.key === key)
      if (at !== -1) timers.splice(at, 1)
    },
    stopAll() {
      timers.length = 0
    },
    releaseDriven(loginId) {
      const at = driven.findIndex((entry) => entry.loginId === loginId)
      if (at !== -1) driven.splice(at, 1)
    },
    markDriven(loginId, providerId) {
      driven.push({ loginId, providerId })
    },
    isDriven(loginId) {
      return driven.some((entry) => entry.loginId === loginId)
    },
  }
}

/**
 * 挂一个探针组件调 `useSettingsLogin`，把每次渲染的返回值写进 `seen`。
 * `readListItems` 的形状在 Probe 里按帧读 props（真实屏是 `list.items` 的
 * getter），其余注入项都在 Probe 外保持引用稳定。
 */
async function bootHook(inputOverrides?: Record<string, unknown>): Promise<BootHookResult> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const useSettingsLogin = loaded.exports.__internals.useSettingsLogin
  assert.equal(typeof useSettingsLogin, 'function', 'useSettingsLogin 应该被导出到 __internals')
  const hookFn = useSettingsLogin as (options: Record<string, unknown>) => SettingsLoginValue

  const calls: RecordedCalls = {
    notices: [],
    reloadAccounts: [],
    loadPane: [],
    reloadConnectors: [],
    loadProviders: 0,
    listItems: [],
  }
  const scope = fakeScope()
  const seen: SettingsLoginValue[] = []
  // 稳定引用类：真实屏里 reloadAccounts / loadPane / reloadConnectors 是
  // useSettingsPanes 的 useCallback 产物，loadProviders 是组件体 useCallback。
  const reloadAccounts = async (providerId: string) => {
    calls.reloadAccounts.push(providerId)
  }
  const loadPane = async (providerId: string) => {
    calls.loadPane.push(providerId)
  }
  const reloadConnectors = async (providerId: string) => {
    calls.reloadConnectors.push(providerId)
  }
  const loadProviders = async () => {
    calls.loadProviders += 1
  }
  const showNotice = (message: string) => {
    calls.notices.push(message)
  }

  function Probe(props: Record<string, unknown>): unknown {
    const actions = hookFn({
      scope,
      sessionId: 's-1',
      reloadAccounts,
      loadPane,
      reloadConnectors,
      loadProviders,
      showNotice,
      readListItems: () => {
        const items = (props.listItems as unknown[] | undefined) ?? []
        calls.listItems.push(items.length)
        return items
      },
      ...(inputOverrides === undefined ? {} : inputOverrides),
    })
    seen.push(actions)
    return harness.React.createElement('span', null, 'probe')
  }

  async function render(props?: Record<string, unknown>): Promise<SettingsLoginValue> {
    harness.mount(harness.React.createElement(Probe, props === undefined ? {} : props))
    await harness.flush(4)
    const latest = seen[seen.length - 1]
    assert.notEqual(latest, undefined)
    return latest as SettingsLoginValue
  }

  return { harness, render, seen, calls, scope }
}

function latestLogin(ui: BootHookResult): SettingsLoginValue {
  const latest = ui.seen[ui.seen.length - 1]
  assert.notEqual(latest, undefined)
  return latest as SettingsLoginValue
}

test('三份 state 归 hook 持有：ui 经渲染可见、confirm 初始 null、tokenTarget 初始 null', async () => {
  const stub = stubFetchPayload(() => okResponse({}))
  try {
    const ui = await bootHook()
    const actions = await ui.render()
    assert.deepEqual(actions.ui, {}, 'ui 初始是空 map')
    assert.equal(actions.confirm, null, 'confirm 初始 null')
    assert.equal(actions.tokenTarget, null, 'tokenTarget 初始 null')
    // patchUi 只覆盖指定键，不影响其它 provider 的键。
    actions.patchUi('doubao', { busy: 'login' })
    await ui.harness.flush(2)
    const after = latestLogin(ui)
    assert.equal(after.ui.doubao?.busy, 'login', 'patchUi 要落指定键')
    assert.equal(after.ui.other, undefined, '没动过的键不得凭空出现')
  } finally {
    stub.restore()
  }
})

test('直登分流走 readListItems：带 login 动作的库走 provider 自定义动作，不走 accounts/action', async () => {
  const stub = stubFetchPayload((url) => {
    if (url.includes('/providers/doubao/actions/')) {
      return okResponse({ ok: true, message: '直登完成' })
    }
    if (url.includes('accounts/action')) {
      return okResponse({ ok: true, result: { loginId: 'lg-x' } })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render({ listItems: PROVIDERS_DOUBAO.items })
    void latestLogin(ui).startLogin('doubao')
    await ui.harness.flush(6)
    const actionCalls = stub.calls.filter((entry) => entry.url.includes('accounts/action'))
    assert.equal(
      actionCalls.length,
      0,
      '带 login 动作的库不许发 accounts/action：那是 loginId 轮询路，直登库没有 loginId',
    )
    assert.equal(
      stub.calls.some((entry) => entry.url.includes('/providers/doubao/actions/')),
      true,
      '直登库必须发 provider 自定义动作',
    )
    assert.equal(
      ui.calls.listItems.length > 0,
      true,
      '分流必须读 readListItems 注入（hook 不认识列表 state）',
    )
    assert.equal(
      ui.calls.notices.some((entry) => entry.includes('直登完成')),
      true,
      '直登回执的 message 要透成提示',
    )
  } finally {
    stub.restore()
  }
})

test('轮询路：发起回执落 login 槽 + 定时器排进 scope，pending 不落状态，成功清槽并重取账号', async () => {
  const stub = stubFetchPayload((url, rawPayload) => {
    const payload = (rawPayload ?? {}) as Record<string, unknown>
    if (url.includes('accounts/action')) {
      if (payload.action === 'login') {
        return okResponse({
          ok: true,
          result: { loginId: 'lg-1', verificationUri: 'https://x/login' },
        })
      }
      if (payload.action === 'poll') {
        return okResponse({ ok: true, result: { done: true, token: 't' } })
      }
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render({ listItems: [{ id: 'workbuddy', enabled: true }] })
    void latestLogin(ui).startLogin('workbuddy')
    await ui.harness.flush(6)
    const started = latestLogin(ui)
    assert.equal(started.ui.workbuddy?.login?.loginId, 'lg-1', '发起回执要落 login 槽')
    assert.equal(
      ui.scope.timers.some((entry) => entry.key === 'workbuddy' && entry.ms === 1500),
      true,
      '轮询定时器要排进 scope（裸 providerId 键、1500ms）',
    )
    assert.equal(
      ui.scope.driven.some((entry) => entry.loginId === 'lg-1'),
      true,
      '发起后要 markDriven：续轮询据此认「用户发起过」',
    )
    void started.pollLogin('workbuddy', 'lg-1')
    await ui.harness.flush(6)
    assert.equal(latestLogin(ui).ui.workbuddy?.login, null, 'poll 成功要清 login 槽')
    assert.deepEqual(ui.calls.reloadAccounts, ['workbuddy'], 'poll 成功要重取账号域')
    assert.deepEqual(ui.calls.loadPane, ['workbuddy'], 'poll 成功要重取面板')
    assert.equal(
      ui.calls.notices.some((entry) => entry.includes('登录成功')),
      true,
      'poll 成功要有完成提示',
    )
  } finally {
    stub.restore()
  }
})

test('poll 的 pending 不算失败：不落状态不清槽不重取（判据在 kits/inline-auth 一处）', async () => {
  const stub = stubFetchPayload((_url, rawPayload) => {
    const payload = (rawPayload ?? {}) as Record<string, unknown>
    if (payload.action === 'login') {
      return okResponse({ ok: true, result: { loginId: 'lg-2' } })
    }
    if (payload.action === 'poll') {
      return okResponse({ ok: true, result: { done: false } })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render({ listItems: [{ id: 'workbuddy', enabled: true }] })
    void latestLogin(ui).startLogin('workbuddy')
    await ui.harness.flush(6)
    const before = latestLogin(ui)
    void before.pollLogin('workbuddy', 'lg-2')
    await ui.harness.flush(4)
    const after = latestLogin(ui)
    assert.equal(
      after.ui.workbuddy !== undefined &&
        after.ui.workbuddy.login !== undefined &&
        after.ui.workbuddy.login !== null &&
        after.ui.workbuddy.login.loginId === 'lg-2',
      true,
      'pending 必须保住 login 槽：上游 11217 的 done:false 不是失败',
    )
    assert.equal(ui.calls.reloadAccounts.length, 0, 'pending 不许重取账号域')
    assert.equal(
      ui.calls.notices.some((entry) => entry.includes('失败')),
      false,
      'pending 不许报失败提示',
    )
  } finally {
    stub.restore()
  }
})

test('cancelLogin 先读当前槽再清：uiRef 镜像保证闭包外读到最新 loginId', async () => {
  const stub = stubFetchPayload((_url, rawPayload) => {
    const payload = (rawPayload ?? {}) as Record<string, unknown>
    if (payload.action === 'login') {
      return okResponse({ ok: true, result: { loginId: 'lg-3' } })
    }
    if (payload.action === 'cancel') {
      return okResponse({ ok: true })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render({ listItems: [{ id: 'workbuddy', enabled: true }] })
    void latestLogin(ui).startLogin('workbuddy')
    await ui.harness.flush(6)
    assert.equal(
      stub.calls.some((entry) => {
        const p = (entry.payload ?? {}) as Record<string, unknown>
        return p.action === 'cancel' && p.loginId === 'lg-3'
      }),
      false,
      '前置：还没取消过',
    )
    void latestLogin(ui).cancelLogin('workbuddy')
    await ui.harness.flush(6)
    const cancelCall = stub.calls.find(
      (entry) => ((entry.payload ?? {}) as Record<string, unknown>).action === 'cancel',
    )
    assert.notEqual(cancelCall, undefined, '取消动作要发出去')
    assert.equal(
      ((cancelCall?.payload ?? {}) as Record<string, unknown>).loginId,
      'lg-3',
      'cancel 的 loginId 必须来自当前槽（uiRef），不是闭包里的旧 null',
    )
    assert.equal(latestLogin(ui).ui.workbuddy?.login, null, '取消后槽要清空')
    // 槽为空时取消不发 cancel 请求（幂等早退）。
    void latestLogin(ui).cancelLogin('workbuddy')
    await ui.harness.flush(4)
    assert.equal(
      stub.calls.filter(
        (entry) => ((entry.payload ?? {}) as Record<string, unknown>).action === 'cancel',
      ).length,
      1,
      '槽空时二次取消不许再发 cancel 请求',
    )
  } finally {
    stub.restore()
  }
})

test('connectConnectorHere 的 needsToken 弹令牌表单；submitToken 经 tokenTargetRef 提交后清空', async () => {
  const stub = stubFetchPayload((url, rawPayload) => {
    const payload = (rawPayload ?? {}) as Record<string, unknown>
    if (
      url.includes('/connectors/action') ||
      (url.includes('/providers/') && payload.action === 'connect')
    ) {
      if (payload.token === undefined) {
        return okResponse({ needsToken: true, credentialLabel: 'API Key', message: '需要令牌' })
      }
      return okResponse({ applied: true, message: '' })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render()
    void latestLogin(ui).connectConnectorHere('workbuddy', { id: 'c-1' })
    await ui.harness.flush(4)
    const target = latestLogin(ui).tokenTarget
    assert.notEqual(target, null, 'needsToken 要落 tokenTarget 弹表单')
    assert.equal(target?.providerId, 'workbuddy')
    assert.equal(target?.item.id, 'c-1')
    assert.equal(target?.credentialLabel, 'API Key')
    assert.equal(target?.message, '需要令牌')
    assert.equal(ui.calls.reloadConnectors.length, 0, 'needsToken 分支不许当连接成功重取连接器域')
    // 提交：走 ref 里的目标，带 token 再发一次 connect，成功后清空。
    void latestLogin(ui).submitToken('tok-1')
    await ui.harness.flush(4)
    const submitCall = stub.calls.find(
      (entry) => ((entry.payload ?? {}) as Record<string, unknown>).token === 'tok-1',
    )
    assert.notEqual(submitCall, undefined, 'submitToken 要带 token 再发 connect')
    assert.equal(
      ((submitCall?.payload ?? {}) as Record<string, unknown>).id,
      'c-1',
      'submitToken 的目标 id 来自 tokenTargetRef',
    )
    assert.equal(latestLogin(ui).tokenTarget, null, '提交成功后 tokenTarget 要清空（关表单）')
    assert.deepEqual(ui.calls.reloadConnectors, ['workbuddy'], '提交成功要重取连接器域')
    // tokenTarget 为空时 submitToken 直接早退，不发请求。
    void latestLogin(ui).submitToken('tok-2')
    await ui.harness.flush(4)
    assert.equal(
      stub.calls.some(
        (entry) => ((entry.payload ?? {}) as Record<string, unknown>).token === 'tok-2',
      ),
      false,
      '目标为空时 submitToken 不许发请求',
    )
  } finally {
    stub.restore()
  }
})

test('runConnectorAction 按动作分文案并重取连接器域；disconnect 走同一入口', async () => {
  const stub = stubFetchPayload((url, rawPayload) => {
    const payload = (rawPayload ?? {}) as Record<string, unknown>
    if (url.includes('/connectors/action') && payload.action === 'authorize') {
      return okResponse({ authorizeUrl: 'https://x/auth', message: '' })
    }
    if (url.includes('/connectors/action') && payload.action === 'disconnect') {
      return okResponse({ message: '已清除' })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render()
    void latestLogin(ui).runConnectorAction('workbuddy', { id: 'c-9' }, 'disconnect')
    await ui.harness.flush(4)
    assert.equal(
      ui.calls.notices.some((entry) => entry.includes('已清除')),
      true,
      'disconnect 的回执 message 要透成提示（不许共用授权文案）',
    )
    assert.deepEqual(ui.calls.reloadConnectors, ['workbuddy'], '动作成功要重取连接器域')
  } finally {
    stub.restore()
  }
})

test('resumePendingLogin 的守卫序：pane/accounts/pending 空早退，isDriven 或已有等待态不覆盖', async () => {
  const stub = stubFetchPayload((_url, rawPayload) => {
    const payload = (rawPayload ?? {}) as Record<string, unknown>
    if (payload.action === 'login') {
      return okResponse({ ok: true, result: { loginId: 'lg-9' } })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render({ listItems: [{ id: 'workbuddy', enabled: true }] })
    const actions = latestLogin(ui)
    // 空档全命中：一个请求都不发。
    actions.resumePendingLogin('workbuddy', null)
    actions.resumePendingLogin('workbuddy', {
      status: null,
      accounts: null,
      connectors: null,
      message: null,
    })
    actions.resumePendingLogin('workbuddy', {
      status: null,
      accounts: { items: [], pending: [] },
      connectors: null,
      message: null,
    })
    await ui.harness.flush(4)
    assert.equal(
      stub.calls.some((entry) => entry.url.includes('accounts/action')),
      false,
      'pane/accounts/pending 空时一个请求都不发',
    )
    // pending 有值且还没驱动：排定时器续轮询。
    actions.resumePendingLogin('workbuddy', {
      status: null,
      accounts: { items: [], pending: [{ loginId: 'lg-8' }] },
      connectors: null,
      message: null,
    })
    await ui.harness.flush(4)
    assert.equal(
      ui.scope.timers.some((entry) => entry.key === 'workbuddy'),
      true,
      'pending 有值且未驱动要续上轮询定时器',
    )
    // 已驱动（用户刚发起新登录）：不覆盖。
    ui.scope.timers.length = 0
    void actions.startLogin('workbuddy')
    await ui.harness.flush(6)
    ui.scope.timers.length = 0
    actions.resumePendingLogin('workbuddy', {
      status: null,
      accounts: { items: [], pending: [{ loginId: 'lg-8' }] },
      connectors: null,
      message: null,
    })
    await ui.harness.flush(4)
    assert.equal(ui.scope.timers.length, 0, '已有等待态（新登录的槽）时 resume 不许覆盖')
  } finally {
    stub.restore()
  }
})

test('toggleProviderEnabled 成功后调 loadProviders 重取整份列表；失败给错误提示', async () => {
  let mode = 'ok'
  const stub = stubFetchPayload((url, rawPayload) => {
    const payload = (rawPayload ?? {}) as Record<string, unknown>
    if (url.includes('/enabled') && payload.enabled !== undefined) {
      if (mode === 'fail') return { ok: false, status: 500, json: async () => ({ error: '炸了' }) }
      return okResponse({ ok: true })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    await ui.render()
    void latestLogin(ui).toggleProviderEnabled('doubao', true)
    await ui.harness.flush(4)
    assert.equal(ui.calls.loadProviders, 1, '切换成功要重取整份 Provider 列表')
    assert.equal(
      ui.calls.notices.some((entry) => entry.includes('已启用')),
      true,
      '启用要有对应文案',
    )
    mode = 'fail'
    void latestLogin(ui).toggleProviderEnabled('doubao', false)
    await ui.harness.flush(4)
    assert.equal(ui.calls.loadProviders, 1, '切换失败不许重取列表')
    assert.equal(
      ui.calls.notices.some((entry) => entry.includes('切换失败')),
      true,
      '失败要有错误提示',
    )
  } finally {
    stub.restore()
  }
})

test('静态守卫：SettingsScreen 不许再内联七段动作，hook 在 hooks/settings-login.ts、入口导出（反向控制）', async () => {
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const settings = await fs.readFile(
    path.join(here, '..', 'src', 'client', 'settings', 'settings-screen.ts'),
    'utf8',
  )
  const market = await fs.readFile(
    path.join(here, '..', 'src', 'client', 'hooks', 'settings-login.ts'),
    'utf8',
  )
  const exportsSource = await fs.readFile(
    path.join(here, '..', 'src', 'client', 'index.ts'),
    'utf8',
  )

  // 反向控制：抽之前七段动作就长这样，扫描器必须抓得住，否则全绿是空转。
  const LEGACY_SHAPES = [
    'const runConnectorAction = useCallback',
    'const submitSettingsToken = useCallback',
    'const toggleProviderEnabled = useCallback',
    'setConnectorTokenTarget',
  ]
  const scanner = (source: string, shape: string): number => source.split(shape).length - 1
  for (const shape of LEGACY_SHAPES) {
    assert.equal(scanner('x\n' + shape + '\n', shape), 1, '扫描器必须认得出旧形状：' + shape)
    assert.equal(scanner(settings, shape), 0, 'SettingsScreen 里还有内联的动作装配：' + shape)
  }

  assert.equal(
    settings.includes('useSettingsLogin'),
    true,
    'SettingsScreen 必须消费 useSettingsLogin',
  )
  assert.equal(
    market.includes('function useSettingsLogin('),
    true,
    'hook 必须在 hooks/settings-login.ts',
  )
  assert.equal(
    exportsSource.includes('useSettingsLogin'),
    true,
    '__internals 必须导出 useSettingsLogin',
  )
})
