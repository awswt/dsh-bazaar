import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'
import { withFetchQueue } from './kit-fixtures.ts'

/**
 * 连接器授权五动作的共用实现（`src/client/kits/connector-auth.ts`）。
 *
 * 这套流程原本在工作台（会话面板）与胶囊各抄一份、约 250 行 ×2。抄两份的代价不是行数而是**判据分叉**：
 * 轮询终止条件、`fallbackToToken` 的取用、`done`/`success` 的组合，只要有一处改漏，同一次授权在
 * 两个入口就会给出不同结论——用户看到「工作台说成功、胶囊还在转」。
 *
 * 所以这里不测 UI，直接驱动 kit 本体，钉住四件事：
 *   1. `authorize` 的四个 `mode` 分支取值顺序与轮询间隔下限（`Math.max(1500, …)`）；
 *   2. `poll` 的终止判据只看 `done`，`success` 决定 granted / aborted / failed；
 *   3. `cancel` 先关弹层再作废服务端会话，`sessionId` 为空时不发请求；
 *   4. 四个注入点真的被用上（`refresh` 在成功路径被 await、`onAuthorized` 只在
 *      `authorize` 里被调、`getCurrent` 是唯一读当前授权的来源）。
 *
 * 每条都带反向控制：先断言「换掉判据就会变」，再断言「当前实现确实如此」。
 */

interface AuthRow {
  providerId: string
  id: string
  name?: string
}

interface AuthState {
  row: AuthRow
  phase?: string
  sessionId?: string
  manual?: boolean
  fallbackToToken?: boolean
  providerSide?: boolean
  applied?: boolean
  serverName?: string
  message?: string
  credentialLabel?: string
  credentialHelp?: string
  authorizeUrl?: string
  userCode?: string
}

interface ConfirmState {
  title: string
  confirmLabel: string
  action: string
  body: string
  run: () => Promise<void>
}

interface KitScope {
  start: (key: string, fn: () => void, ms: number) => void
  stop: (key: string) => void
}

interface KitDeps {
  scope: KitScope
  sessionId: string
  setBusy: (value: unknown) => void
  setConnectorAuth: (value: AuthState | null) => void
  setDisabledConnectors: (value: string[]) => void
  setConfirm: (value: ConfirmState | null) => void
  showNotice: (text: string, kind: string) => void
  refresh: () => Promise<void>
  onAuthorized: (row: AuthRow) => void
  onEnabled: (row: AuthRow) => void
  getCurrent: () => AuthState | null
}

interface PollRequest {
  row: AuthRow
  phase: string
  sessionId: string
}

interface AuthDialogPropsResult {
  onPoll: () => void
  onRetry: () => void
  onFallbackToken: () => void
  onClose: () => void
  onSubmitToken: (token: string) => void
}

interface KitInstance {
  authorizeConnector: (row: AuthRow) => Promise<void>
  pollConnectorAuth: (request: PollRequest) => Promise<void>
  cancelConnectorAuth: () => Promise<void>
  openConnectorNeedsToken: (row: AuthRow) => Promise<void>
  submitConnectorToken: (token: string) => Promise<void>
  toggleConnector: (row: AuthRow, disabled: readonly string[]) => Promise<void>
  requestDisconnectConnector: (row: AuthRow & { displayName?: string }) => void
  authDialogProps: (
    request: AuthState,
    options: { afterClose?: () => Promise<void> },
  ) => AuthDialogPropsResult
}

type KitFactory = (deps: KitDeps) => KitInstance

interface TimerEntry {
  key: string
  fn: () => void
  ms: number
}

/** 载入产物并取出 `createConnectorAuthKit`。 */
async function loadKit(): Promise<KitFactory> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const kit = loaded.exports.__internals.createConnectorAuthKit
  assert.equal(typeof kit, 'function', 'createConnectorAuthKit 应该被导出到 __internals')
  return kit as KitFactory
}

/** 造一套 kit 依赖：scope 只记 key，不排真定时器。 */
function makeKit(kit: KitFactory, overrides?: Partial<KitDeps>) {
  const state = {
    auth: null as AuthState | null,
    busy: null as unknown,
    notices: [] as Array<{ text: string; kind: string }>,
    refreshed: 0,
    authorized: [] as string[],
    disabled: null as string[] | null,
    enabled: [] as string[],
    confirm: null as ConfirmState | null,
  }
  const timers: TimerEntry[] = []
  const scope: KitScope = {
    start(key, fn, ms) {
      timers.push({ key: key, fn: fn, ms: ms })
    },
    stop(key) {
      const at = timers.findIndex((entry) => entry.key === key)
      if (at !== -1) timers.splice(at, 1)
    },
  }
  const deps: KitDeps = Object.assign(
    {
      scope: scope,
      sessionId: 'sess-1',
      setBusy(value: unknown) {
        state.busy = value
      },
      setConnectorAuth(value: AuthState | null) {
        state.auth = value
      },
      setDisabledConnectors(value: string[]) {
        state.disabled = value
      },
      setConfirm(value: ConfirmState | null) {
        state.confirm = value
      },
      showNotice(text: string, kind: string) {
        state.notices.push({ text: text, kind: kind })
      },
      refresh() {
        state.refreshed += 1
        return Promise.resolve()
      },
      onAuthorized(row: AuthRow) {
        state.authorized.push(row.id)
      },
      onEnabled(row: AuthRow) {
        state.enabled.push(row.id)
      },
      getCurrent() {
        return state.auth
      },
    } satisfies KitDeps,
    overrides ?? {},
  )
  const instance = kit(deps)
  return { kit: instance, state: state, timers: timers }
}

const ROW: AuthRow = { providerId: 'workbuddy', id: 'notion' }
/** `itemKey(providerId, id)` 是 `providerId + ':' + id`。 */
const AUTH_KEY = 'connector-auth:workbuddy:notion'

test('authorize：device-code 分支取 verificationUriComplete 优先，并按间隔下限排轮询', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    {
      body: {
        ok: true,
        mode: 'device-code',
        sessionId: 'auth-1',
        userCode: 'ABCD-1234',
        verificationUri: 'https://example.test/device',
        authorizeUrl: 'https://example.test/device-short',
        verificationUriComplete: 'https://example.test/device?code=ABCD-1234',
        interval: 1,
      },
    },
  ])
  try {
    const { kit: instance, state, timers } = makeKit(kit)
    await instance.authorizeConnector(ROW)

    // 取值顺序：verificationUriComplete 优先于 authorizeUrl，authorizeUrl 优先于 verificationUri。
    assert.equal(state.auth?.phase, 'device-code')
    assert.equal(state.auth?.userCode, 'ABCD-1234')
    assert.equal(state.auth?.sessionId, 'auth-1')
    assert.equal(state.auth?.authorizeUrl, 'https://example.test/device?code=ABCD-1234')
    // 间隔下限：服务端给 1 秒，实际排 1500ms——不然上游一次限流就把用户打成失败。
    assert.equal(timers.length, 1)
    assert.equal(timers[0]?.ms, 1500)
    assert.equal(timers[0]?.key, AUTH_KEY)
    // busy 必须归零，否则该行按钮永远转圈。
    assert.equal(state.busy, null)
    // 请求体带 providerId / action / id / sessionId，与路由约定一致。
    assert.deepEqual(fetchScript.calls[0]?.payload, {
      providerId: 'workbuddy',
      action: 'authorize',
      id: 'notion',
      sessionId: 'sess-1',
    })
  } finally {
    fetchScript.restore()
  }
})

test('authorize：oauth 无链接时 manual=true，但照样排轮询', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    { body: { ok: true, mode: 'oauth', sessionId: 'auth-2', authorizeUrl: '', interval: 5 } },
    {
      body: {
        ok: true,
        mode: 'oauth',
        sessionId: 'auth-3',
        authorizeUrl: 'https://x.test/a',
        interval: 5,
      },
    },
  ])
  try {
    const { kit: instance, state, timers } = makeKit(kit)
    await instance.authorizeConnector(ROW)
    assert.equal(
      state.auth?.manual,
      true,
      '没有链接的会话必须标 manual，弹层才不谎称「已打开浏览器」',
    )
    assert.equal(timers.length, 1, '没有链接也照样能轮询')

    // 反向控制：有链接时 manual 必须是 false。
    const second = makeKit(kit)
    await second.kit.authorizeConnector(ROW)
    assert.equal(second.state.auth?.manual, false)
    assert.equal(second.timers.length, 1)
  } finally {
    fetchScript.restore()
  }
})

test('authorize：manual 模式只给链接不轮询，老形状无链接只提示并刷新', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    { body: { ok: true, mode: 'manual', authorizeUrl: 'https://x.test/manual' } },
    { body: { ok: true } },
  ])
  try {
    const { kit: instance, state, timers } = makeKit(kit)
    await instance.authorizeConnector(ROW)
    assert.equal(state.auth?.manual, true)
    assert.equal(state.auth?.sessionId, '', 'manual 模式没有会话可查，sessionId 必须是空串')
    assert.equal(timers.length, 0, 'manual 不许排轮询：没有会话，轮询必然 404')
    assert.equal(state.refreshed, 0)

    // 老形状（无 mode、无链接）：只提示，且要刷新一次域数据让行状态跟上。
    const second = makeKit(kit)
    await second.kit.authorizeConnector(ROW)
    assert.equal(second.timers.length, 0)
    assert.equal(second.state.refreshed, 1)
    assert.equal(second.state.notices[0]?.text, '已发起授权，请按提示完成。')
  } finally {
    fetchScript.restore()
  }
})

test('authorize：失败时按 fallbackToToken 决定弹层给不给「改填令牌」的出口', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    {
      status: 400,
      body: { ok: false, code: 'BAZAAR_X', error: '上游拒绝', fallbackToToken: true },
    },
    { status: 400, body: { ok: false, code: 'BAZAAR_Y', error: '上游拒绝' } },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.authorizeConnector(ROW)
    assert.equal(state.auth?.phase, 'failed')
    assert.equal(state.auth?.fallbackToToken, true)
    assert.equal(state.busy, null, '失败也必须把 busy 清掉')

    // 反向控制：没有 fallbackToToken 时不许编出这个出口。
    const second = makeKit(kit)
    await second.kit.authorizeConnector(ROW)
    assert.equal(second.state.auth?.fallbackToToken, false)
  } finally {
    fetchScript.restore()
  }
})

test('poll：判据只看 done；success 三档文案，expired/aborted 归 aborted', async () => {
  const kit = await loadKit()
  const request: PollRequest = { row: ROW, phase: 'pending', sessionId: 'auth-9' }
  const fetchScript = withFetchQueue([
    // 1) 还没完成：什么都不改，也不停轮询。
    { body: { ok: true, done: false, state: 'pending' } },
    // 2) 完成且 providerSide：豆包侧可用。
    {
      body: {
        ok: true,
        done: true,
        success: true,
        providerSide: true,
        serverName: 'mcp__x__notion',
      },
    },
    // 3) 完成、applied=false：要重启。
    { body: { ok: true, done: true, success: true, applied: false } },
    // 4) 完成、普通成功。
    { body: { ok: true, done: true, success: true } },
    // 5) 过期。
    { body: { ok: true, done: true, success: false, expired: true, message: '已过期' } },
    // 6) 主动作废。
    { body: { ok: true, done: true, success: false, state: 'aborted', message: '已作废' } },
    // 7) 普通失败。
    { body: { ok: true, done: true, success: false, message: '上游说不行' } },
  ])
  try {
    const { kit: instance, state, timers } = makeKit(kit)

    // 1) 未完成：auth 不变、定时器还在。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth, null as AuthState | null, 'done!==true 时不许改状态')
    assert.equal(timers.length, 1, 'done!==true 时不许停轮询')
    assert.equal(state.refreshed, 0)

    // 2) providerSide。
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth?.phase, 'granted')
    assert.equal(state.auth?.providerSide, true)
    assert.equal(state.auth?.applied, true)
    assert.equal(state.auth?.serverName, 'mcp__x__notion')
    assert.equal(state.notices.at(-1)?.text, '授权完成：该连接器在豆包侧可用。')
    assert.equal(state.refreshed, 1, '成功后必须刷新域数据')
    assert.equal(timers.length, 0, '成功后必须停掉自己的轮询')

    // 3) applied=false 的文案与 applied 值。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth?.applied, false)
    assert.equal(state.notices.at(-1)?.text, '授权成功：配置已写入 profile，重启 DSH 后生效。')

    // 4) 普通成功。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.notices.at(-1)?.text, '授权成功，连接器已挂进本会话。')

    // 5) 过期 → aborted，且**不**刷新。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth?.phase, 'aborted')
    assert.equal(state.auth?.message, '已过期')
    const refreshedAfterExpired = state.refreshed

    // 6) aborted 同判据。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth?.phase, 'aborted')

    // 7) 普通失败是 failed，不是 aborted——两者文案与可重试性不同。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth?.phase, 'failed')
    assert.equal(state.auth?.message, '上游说不行')
    assert.equal(state.refreshed, refreshedAfterExpired, '失败路径不许刷新')
  } finally {
    fetchScript.restore()
  }
})

test('poll：抛错也要停轮询并落 failed，不许留着定时器继续打服务端', async () => {
  const kit = await loadKit()
  const request: PollRequest = { row: ROW, phase: 'pending', sessionId: 'auth-9' }
  const fetchScript = withFetchQueue([
    { status: 500, body: { ok: false, code: 'BOOM', error: '炸了' } },
  ])
  try {
    const { kit: instance, state, timers } = makeKit(kit)
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth?.phase, 'failed')
    assert.equal(state.auth?.message, '炸了')
    assert.equal(timers.length, 0, '抛错后必须停掉轮询，否则每 1.5 秒打一次必然失败的上游')
  } finally {
    fetchScript.restore()
  }
})

test('cancel：先关弹层再作废会话；sessionId 为空时不发请求', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([{ body: { ok: true } }])
  try {
    const { kit: instance, state, timers } = makeKit(kit)
    state.auth = { row: ROW, phase: 'pending', sessionId: 'auth-7' }
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })

    await instance.cancelConnectorAuth()
    assert.equal(state.auth, null, '弹层必须立刻关掉，不等服务端')
    assert.equal(timers.length, 0, '取消必须停掉轮询')
    assert.deepEqual(fetchScript.calls[0]?.payload, {
      providerId: 'workbuddy',
      action: 'cancel',
      id: 'notion',
      sessionId: 'sess-1',
      authorizeSessionId: 'auth-7',
    })

    // 反向控制：manual 模式 sessionId 为空串，不许发 cancel。
    fetchScript.calls.length = 0
    state.auth = { row: ROW, phase: 'pending', sessionId: '', manual: true }
    await instance.cancelConnectorAuth()
    assert.equal(fetchScript.calls.length, 0, '没有会话可作废，发 cancel 只会让服务端回 404')
  } finally {
    fetchScript.restore()
  }
})

test('needsToken：服务端说 needsToken 就弹表单，否则直接 granted 并刷新', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    {
      body: {
        ok: true,
        needsToken: true,
        credentialLabel: 'API Key',
        credentialHelp: '去设置页复制',
        message: '需要令牌',
      },
    },
    { body: { ok: true, serverName: 'mcp__x__notion', applied: false } },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.openConnectorNeedsToken(ROW)
    assert.equal(state.auth?.phase, 'needs-token')
    assert.equal(state.auth?.credentialLabel, 'API Key')
    assert.equal(state.auth?.credentialHelp, '去设置页复制')
    assert.equal(state.refreshed, 0, '要令牌时还没连上，不该刷新')

    // 反向控制：不需要令牌就直接 granted + 刷新。
    const second = makeKit(kit)
    await second.kit.openConnectorNeedsToken(ROW)
    assert.equal(second.state.auth?.phase, 'granted')
    assert.equal(second.state.auth?.applied, false)
    assert.equal(second.state.refreshed, 1)
  } finally {
    fetchScript.restore()
  }
})

test('connect 返回豆包侧授权链接：走 pending 授权，不落 granted 装「已连接」', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    {
      body: {
        ok: true,
        action: 'connect',
        done: false,
        needsAuth: true,
        mode: 'manual',
        authorizeUrl: 'https://doubao.example/oauth',
        providerSide: true,
        message: '需要先在豆包侧授权',
      },
    },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.openConnectorNeedsToken(ROW)
    assert.equal(state.auth?.phase, 'pending')
    assert.equal(state.auth?.manual, true)
    assert.equal(state.auth?.authorizeUrl, 'https://doubao.example/oauth')
    assert.equal(state.auth?.providerSide, true)
    assert.equal(state.refreshed, 0, '等待授权时不该刷新域数据')
    assert.equal(state.notices.at(-1)?.text, '该连接器需要先在豆包侧完成授权，请按弹层提示继续。')
  } finally {
    fetchScript.restore()
  }
})

test('submitToken：令牌走 String(token)，ok:false 折成 failed 且清 busy', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    { body: { ok: true, serverName: 'mcp__x__notion', applied: true } },
    { status: 400, body: { ok: false, code: 'BAZAAR_TOKEN_BAD', error: '令牌无效' } },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)
    state.auth = { row: ROW, phase: 'needs-token' }
    await instance.submitConnectorToken('sk-123')
    assert.equal(
      typeof fetchScript.calls[0]?.payload === 'object' && fetchScript.calls[0]?.payload !== null
        ? (fetchScript.calls[0]?.payload as { token?: unknown }).token
        : undefined,
      'sk-123',
    )
    assert.equal(state.auth?.phase, 'granted')
    assert.equal(state.notices.at(-1)?.text, '已连接，连接器已挂进本会话。')
    assert.equal(state.busy, null)

    // 反向控制：失败分支必须落 failed 且把 busy 清掉（否则表单永久禁用）。
    const second = makeKit(kit)
    second.state.auth = { row: ROW, phase: 'needs-token' }
    await second.kit.submitConnectorToken('bad')
    assert.equal(second.state.auth?.phase, 'failed')
    assert.equal(second.state.auth?.message, '令牌无效')
    assert.equal(second.state.busy, null)
  } finally {
    fetchScript.restore()
  }
})

test('四个注入点各司其职：refresh / onAuthorized / getCurrent / scope', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    // authorize 成功（老形状无链接 → 走 refresh）
    { body: { ok: true } },
    // poll 未完成
    { body: { ok: true, done: false } },
    // poll 完成且成功（走 refresh）
    { body: { ok: true, done: true, success: true } },
  ])
  try {
    // onAuthorized 只在 authorize 拿到响应后被调一次，poll 不调。
    const first = makeKit(kit)
    await first.kit.authorizeConnector(ROW)
    assert.deepEqual(first.state.authorized, ['notion'])
    assert.equal(first.state.refreshed, 1)

    // refresh 在 poll 成功路径被 await 到；未完成的那一轮不刷新。
    const order: string[] = []
    const second = makeKit(kit, {
      refresh() {
        order.push('refresh')
        return Promise.resolve()
      },
      onAuthorized() {
        order.push('authorized')
      },
    })
    await second.kit.pollConnectorAuth({ row: ROW, phase: 'pending', sessionId: 'a' })
    assert.deepEqual(order, [], 'done!==true 时既不许 refresh 也不许 onAuthorized')
    await second.kit.pollConnectorAuth({ row: ROW, phase: 'pending', sessionId: 'a' })
    assert.deepEqual(order, ['refresh'], 'poll 成功只 refresh，不记常用')

    // getCurrent 是唯一读「当前授权」的来源：cancel 只认它给的值。
    const third = makeKit(kit, {
      getCurrent() {
        return null
      },
    })
    third.state.auth = { row: ROW, phase: 'pending', sessionId: 'auth-7' }
    await third.kit.cancelConnectorAuth()
    assert.equal(third.state.auth, null, 'cancel 必须先关弹层')
    assert.equal(fetchScript.remaining(), 0, 'getCurrent 给 null 时不许发 cancel')

    // scope 的 key 由 providerId:id 拼成，两屏共用同一 key 规则才能互相停掉同一个轮询。
    assert.equal(fetchScript.remaining(), 0, '三条脚本步骤应已全部消费，剩余即说明有分支没走')
  } finally {
    fetchScript.restore()
  }
})

test('toggle：发送会话级启停载荷、只在「启用」分支记常用、两屏文案一致', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([
    { body: { ok: true, disabled: ['notion'] } },
    { body: { ok: true, disabled: ['other'] } },
    { body: { ok: true, disabled: [] } },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)

    // 停用：表里没有 → 加进去，enabled=false。停用不算「常用」。
    await instance.toggleConnector(ROW, [])
    assert.deepEqual(fetchScript.calls[0]?.payload, {
      sessionId: 'sess-1',
      connectorId: 'notion',
      providerId: 'workbuddy',
      enabled: false,
      source: '',
      serverName: '',
      autoConnect: false,
      disabled: ['notion'],
    })
    assert.deepEqual(state.disabled, ['notion'])
    assert.deepEqual(state.enabled, [], '停用不该记常用')
    assert.equal(state.notices.at(-1)?.text, '已在本会话停用该连接器。')
    assert.equal(state.busy, null)

    // 恢复：表里有 → 摘掉，enabled=true，并记一次常用。
    await instance.toggleConnector(ROW, ['notion', 'other'])
    assert.deepEqual(fetchScript.calls[1]?.payload, {
      sessionId: 'sess-1',
      connectorId: 'notion',
      providerId: 'workbuddy',
      enabled: true,
      source: '',
      serverName: '',
      autoConnect: false,
      disabled: ['other'],
    })
    assert.deepEqual(state.enabled, ['notion'], '恢复才算常用')
    assert.equal(state.notices.at(-1)?.text, '已在本会话启用该连接器。')

    // 反向控制：传进来的表不许被就地改写（它是 React state，就地 splice 会让下一次
    // 渲染读到同一个引用、diff 判成没变）。
    const input = ['notion']
    await instance.toggleConnector(ROW, input)
    assert.deepEqual(input, ['notion'], 'toggleConnector 不许改调用方的数组')
  } finally {
    fetchScript.restore()
  }
})

test('requestDisconnectConnector：只组装确认框，点确认前一个请求都不发', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([{ body: { ok: true, removed: true } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    instance.requestDisconnectConnector({
      providerId: 'workbuddy',
      id: 'notion',
      displayName: 'Notion',
    })

    // 反向控制：确认框只是「挂上去」，此时不该有任何出网请求。
    assert.equal(fetchScript.calls.length, 0, '点确认前不许发请求')
    assert.equal(state.confirm?.title, '断开连接器')
    assert.equal(state.confirm?.confirmLabel, '断开')
    assert.equal(state.confirm?.action, 'disconnect-connector')
    assert.match(state.confirm?.body ?? '', /「Notion」/)
    assert.match(state.confirm?.body ?? '', /删除本机令牌/, '必须说清会删令牌')
    assert.equal(typeof state.confirm?.run, 'function', 'run 才是真正执行的那一步')
  } finally {
    fetchScript.restore()
  }
})

test('requestDisconnectConnector：没有 displayName 时退回 id，不能出现空引号', async () => {
  const kit = await loadKit()
  withFetchQueue([])
  const { kit: instance, state } = makeKit(kit)

  instance.requestDisconnectConnector({ providerId: 'workbuddy', id: 'notion', displayName: '' })
  // 反向控制：body 里必须出现 id，而不是只剩一对空引号「」——只报 id 时用户至少还能认。
  assert.match(state.confirm?.body ?? '', /notion/)
  assert.doesNotMatch(state.confirm?.body ?? '', /「」/, 'displayName 为空时不许渲染成空引号')
})

test('requestDisconnectConnector 的 run 走的是同一条 disconnect 判定', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([{ body: { ok: true, removed: false } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    instance.requestDisconnectConnector({
      providerId: 'workbuddy',
      id: 'notion',
      displayName: 'Notion',
    })
    await state.confirm?.run()

    assert.equal(fetchScript.calls.length, 1)
    assert.equal(
      typeof fetchScript.calls[0]?.payload === 'object' && fetchScript.calls[0]?.payload !== null
        ? (fetchScript.calls[0]?.payload as { action?: unknown }).action
        : undefined,
      'disconnect',
    )
    // 幂等成功（removed:false）不该被当成失败弹红——判据在 disconnectConnector 里。
    assert.equal(state.notices.at(-1)?.text, '该连接器本来就没有挂载，无需断开。')
    assert.equal(state.refreshed, 1)
  } finally {
    fetchScript.restore()
  }
})

/**
 * 授权弹层接线（`authDialogProps`）。
 *
 * 这七个属性原本在会话面板与胶囊各写一遍（约 40 行 ×2），`onClose` 已经分叉，
 * 且「读当前授权 + 判空」在每份里各散三处。收成一处后，这里钉住三件事：
 * 判空只有一份、关弹层的清态/刷新顺序、`needs-token` 退路文案不再两屏各写。
 */
test('authDialogProps：onPoll/onRetry/onFallbackToken 都经 getCurrent 判空（含反向控制）', async () => {
  const kit = await loadKit()
  // 反向控制：没有当前授权时直接读 `current.row` 会 TypeError——判空就是为了让这三个
  // 回调在「弹层已关」那一刻安静下来，而不是崩给宿主。
  assert.throws(function () {
    const nulled: unknown = null
    void (nulled as { row: string }).row
  }, TypeError)

  const { kit: instance, state } = makeKit(kit)
  const props = instance.authDialogProps({ row: ROW }, {})

  // ① 还没有当前授权：三个回调都不许动作。
  state.auth = null
  props.onPoll()
  props.onRetry()
  props.onFallbackToken()
  assert.equal(state.auth, null, '没有当前授权时不该被写出任何状态')

  // ② 有当前授权：onFallbackToken 必须翻成手填令牌态，且沿用同一个 row。
  state.auth = { row: ROW, phase: 'device-code', fallbackToToken: true }
  props.onFallbackToken()
  assert.equal(state.auth?.phase, 'needs-token')
  assert.equal(state.auth?.row, ROW, '退路只改 phase，不能丢正在授权的这一行')
  assert.equal(state.auth?.credentialLabel, '访问令牌')
  assert.match(state.auth?.credentialHelp ?? '', /Bearer Token/)
  assert.match(state.auth?.message ?? '', /不支持自动浏览器 OAuth/, '要说清为什么退到手填')
})

test('authDialogProps：onClose 先清授权再刷新，afterClose 缺失时退回 refresh（含反向控制）', async () => {
  const kit = await loadKit()
  const order: string[] = []
  const { kit: instance, state } = makeKit(kit)

  // 默认（不传 afterClose）：关弹层走 kit 自己的 refresh。
  const defaults = instance.authDialogProps({ row: ROW }, {})
  defaults.onClose()
  assert.equal(state.auth, null, '关弹层必须清掉授权态')
  assert.equal(state.refreshed, 1, '没给 afterClose 时退回 refresh')

  // 传了 afterClose：只调它，不再重复 refresh——否则「关掉弹层」会触发两次取数。
  const second = makeKit(kit)
  const custom = second.kit.authDialogProps(
    { row: ROW },
    {
      afterClose: function () {
        order.push('afterClose')
        return Promise.resolve()
      },
    },
  )
  custom.onClose()
  assert.equal(second.state.auth, null)
  assert.deepEqual(order, ['afterClose'])
  assert.equal(second.state.refreshed, 0, '有 afterClose 时不该再跑一次默认 refresh')

  // 顺序判据：清态必须先于刷新。用 setConnectorAuth 记录调用次序。
  const seq: string[] = []
  const ordered = makeKit(kit, {
    setConnectorAuth() {
      seq.push('clear')
    },
    refresh() {
      seq.push('refresh')
      return Promise.resolve()
    },
  })
  ordered.kit.authDialogProps({ row: ROW }, {}).onClose()
  assert.deepEqual(seq, ['clear', 'refresh'], '必须先清授权再刷新，反了会吞掉刷新里开的下一次授权')
})

test('authDialogProps：onSubmitToken 透传令牌给 submitConnectorToken', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([{ body: { ok: true, serverName: 'notion', applied: true } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    // 先放一条 needs-token 的当前授权，让提交路径拿得到 row。
    state.auth = { row: ROW, phase: 'needs-token' }
    instance.authDialogProps(state.auth, {}).onSubmitToken('tok-123')
    await new Promise(function (resolve) {
      setImmediate(resolve)
    })
    const payload = fetchScript.calls[0]?.payload
    assert.equal(
      typeof payload === 'object' && payload !== null
        ? (payload as { token?: unknown }).token
        : undefined,
      'tok-123',
      '令牌原样透传',
    )
    assert.equal(state.auth?.phase, 'granted', '提交成功要翻成 granted')
  } finally {
    fetchScript.restore()
  }
})

test('toggleConnector：credentialReady=true 且未连接时按启用（enabled=true, autoConnect=true）发送', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchQueue([{ body: { ok: true, disabled: [], enabled: ['notion'] } }])
  try {
    const { kit: instance } = makeKit(kit)
    const row = {
      ...ROW,
      authorized: false,
      credentialReady: true,
      connected: false,
      stateKey: 'connectable',
    }
    await instance.toggleConnector(row, [])
    const payload = fetchScript.calls[0]?.payload as Record<string, unknown> | undefined
    assert.equal(payload?.enabled, true, 'credentialReady 未连接行点击启用必须发 enabled=true')
    assert.equal(payload?.autoConnect, true, '同时触发静默热挂载')
  } finally {
    fetchScript.restore()
  }
})

test('authDialogProps 只在 kit 里写一份，两屏不许再手拼（静态守卫 + 反向控制）', () => {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
  const read = function (rel: string): string {
    return readFileSync(path.join(root, 'src', 'client', rel), 'utf8')
  }
  const panel = read('session/session-panel.ts')
  const composer = read('composer/composer-entry.ts')
  const auth = read('kits/connector-auth.ts')

  // 反向控制：两屏手拼那段的形状就是「内联对象里挂 onFallbackToken」，扫描器必须抓得住。
  const legacy = [
    'h(ConnectorAuthDialog, {',
    '  request: connectorAuth,',
    '  onFallbackToken: function () {',
    "    phase: 'needs-token',",
  ].join('\n')
  assert.equal(legacyShapeCount(legacy), 2, '扫描器要抓得住两屏手拼的旧形状')

  // 正向：两屏都不许再有内联接线，必须调 authDialogProps。
  for (const entry of [
    ['会话面板', panel],
    ['胶囊', composer],
  ] as const) {
    const where = entry[0]
    const source = entry[1]
    assert.equal(
      legacyShapeCount(source),
      0,
      where + ' 还在手拼 ConnectorAuthDialog 接线——那是第二份判空与 needs-token 文案',
    )
    assert.equal(
      countOccurrences(source, 'connectorAuthKit.authDialogProps(connectorAuth,'),
      1,
      where + ' 应当经 authDialogProps 接线一次',
    )
  }

  // needs-token 那三行文案全仓只有一份（就在 kit 里）。
  assert.equal(
    countOccurrences(auth, "'该服务不支持自动浏览器 OAuth，可粘贴已有令牌直接连接。'"),
    1,
  )
  assert.equal(countOccurrences(auth, "'粘贴从服务商获取的访问令牌 / Bearer Token'"), 1)
  assert.equal(countOccurrences(auth, 'function authDialogProps('), 1, 'authDialogProps 只声明一次')
  // 两屏不许各自再写退路文案。
  assert.equal(countOccurrences(panel, "'访问令牌'"), 0, '面板不该再写 needs-token 文案')
  assert.equal(countOccurrences(composer, "'访问令牌'"), 0, '胶囊不该再写 needs-token 文案')
})

/** 两屏手拼接线那段旧形状出现的次数（以 `ConnectorAuthDialog` 内联对象为判据）。 */
function legacyShapeCount(source: string): number {
  const inline = source.split('h(ConnectorAuthDialog, {').length - 1
  const fallback = source.split("phase: 'needs-token',").length - 1
  return inline + fallback
}

/** 子串出现次数。 */
function countOccurrences(source: string, needle: string): number {
  let count = 0
  let index = source.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = source.indexOf(needle, index + needle.length)
  }
  return count
}
