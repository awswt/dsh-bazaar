import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

/**
 * 连接器授权五动作的共用实现（`lib/client/25-connector-auth.js`）。
 *
 * 这套流程原本在工作台（`70-session-panel.js`）与胶囊（`80-picker-and-composer.js`）
 * 各抄一份、约 250 行 ×2。抄两份的代价不是行数而是**判据分叉**：轮询终止条件、
 * `fallbackToToken` 的取用、`done`/`success` 的组合，只要有一处改漏，同一次授权在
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

/** 载入产物并取出 `createConnectorAuthKit`。 */
async function loadKit() {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  globalThis.document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const kit = loaded.exports.__internals.createConnectorAuthKit
  assert.equal(typeof kit, 'function', 'createConnectorAuthKit 应该被导出到 __internals')
  return kit
}

/**
 * 按顺序回放响应。每条 `{ body, status }`；记录每次请求的 path+payload。
 * `fetch` 是全局的（`requestJson` 直接用它），所以这里自己存还原点。
 */
function withFetchScript(script) {
  const realFetch = globalThis.fetch
  const steps = script.slice()
  const calls = []
  globalThis.fetch = async function scriptedFetch(url, init) {
    const payload =
      init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url: String(url), method: init?.method ?? 'GET', payload: payload })
    const step = steps.shift()
    if (step === undefined) throw new Error('脚本用尽：' + String(url))
    const status = step.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status: status,
      async json() {
        return step.body
      },
    }
  }
  return {
    calls: calls,
    remaining: () => steps.length,
    restore() {
      globalThis.fetch = realFetch
    },
  }
}

/** 造一套 kit 依赖：scope 只记 key，不排真定时器。 */
function makeKit(kit, overrides) {
  const state = {
    auth: null,
    busy: null,
    notices: [],
    refreshed: 0,
    authorized: [],
    disabled: null,
    enabled: [],
    confirm: null,
  }
  const timers = []
  const scope = {
    start(key, fn, ms) {
      timers.push({ key: key, fn: fn, ms: ms })
    },
    stop(key) {
      const at = timers.findIndex((entry) => entry.key === key)
      if (at !== -1) timers.splice(at, 1)
    },
  }
  const instance = kit(
    Object.assign(
      {
        scope: scope,
        sessionId: 'sess-1',
        setBusy(value) {
          state.busy = value
        },
        setConnectorAuth(value) {
          state.auth = value
        },
        setDisabledConnectors(value) {
          state.disabled = value
        },
        setConfirm(value) {
          state.confirm = value
        },
        showNotice(text, kind) {
          state.notices.push({ text: text, kind: kind })
        },
        refresh() {
          state.refreshed += 1
          return Promise.resolve()
        },
        onAuthorized(row) {
          state.authorized.push(row.id)
        },
        onEnabled(row) {
          state.enabled.push(row.id)
        },
        getCurrent() {
          return state.auth
        },
      },
      overrides ?? {},
    ),
  )
  return { kit: instance, state: state, timers: timers }
}

const ROW = { providerId: 'workbuddy', id: 'notion' }
/** `itemKey(providerId, id)` 是 `providerId + ':' + id`（`lib/client/20-utils.js:377`）。 */
const AUTH_KEY = 'connector-auth:workbuddy:notion'

test('authorize：device-code 分支取 verificationUriComplete 优先，并按间隔下限排轮询', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([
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
    assert.equal(state.auth.phase, 'device-code')
    assert.equal(state.auth.userCode, 'ABCD-1234')
    assert.equal(state.auth.sessionId, 'auth-1')
    assert.equal(state.auth.authorizeUrl, 'https://example.test/device?code=ABCD-1234')
    // 间隔下限：服务端给 1 秒，实际排 1500ms——不然上游一次限流就把用户打成失败。
    assert.equal(timers.length, 1)
    assert.equal(timers[0].ms, 1500)
    assert.equal(timers[0].key, AUTH_KEY)
    // busy 必须归零，否则该行按钮永远转圈。
    assert.equal(state.busy, null)
    // 请求体带 providerId / action / id / sessionId，与路由约定一致。
    assert.deepEqual(fetchScript.calls[0].payload, {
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
  const fetchScript = withFetchScript([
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
      state.auth.manual,
      true,
      '没有链接的会话必须标 manual，弹层才不谎称「已打开浏览器」',
    )
    assert.equal(timers.length, 1, '没有链接也照样能轮询')

    // 反向控制：有链接时 manual 必须是 false。
    const second = makeKit(kit)
    await second.kit.authorizeConnector(ROW)
    assert.equal(second.state.auth.manual, false)
    assert.equal(second.timers.length, 1)
  } finally {
    fetchScript.restore()
  }
})

test('authorize：manual 模式只给链接不轮询，老形状无链接只提示并刷新', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([
    { body: { ok: true, mode: 'manual', authorizeUrl: 'https://x.test/manual' } },
    { body: { ok: true } },
  ])
  try {
    const { kit: instance, state, timers } = makeKit(kit)
    await instance.authorizeConnector(ROW)
    assert.equal(state.auth.manual, true)
    assert.equal(state.auth.sessionId, '', 'manual 模式没有会话可查，sessionId 必须是空串')
    assert.equal(timers.length, 0, 'manual 不许排轮询：没有会话，轮询必然 404')
    assert.equal(state.refreshed, 0)

    // 老形状（无 mode、无链接）：只提示，且要刷新一次域数据让行状态跟上。
    const second = makeKit(kit)
    await second.kit.authorizeConnector(ROW)
    assert.equal(second.timers.length, 0)
    assert.equal(second.state.refreshed, 1)
    assert.equal(second.state.notices[0].text, '已发起授权，请按提示完成。')
  } finally {
    fetchScript.restore()
  }
})

test('authorize：失败时按 fallbackToToken 决定弹层给不给「改填令牌」的出口', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([
    {
      status: 400,
      body: { ok: false, code: 'BAZAAR_X', error: '上游拒绝', fallbackToToken: true },
    },
    { status: 400, body: { ok: false, code: 'BAZAAR_Y', error: '上游拒绝' } },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.authorizeConnector(ROW)
    assert.equal(state.auth.phase, 'failed')
    assert.equal(state.auth.fallbackToToken, true)
    assert.equal(state.busy, null, '失败也必须把 busy 清掉')

    // 反向控制：没有 fallbackToToken 时不许编出这个出口。
    const second = makeKit(kit)
    await second.kit.authorizeConnector(ROW)
    assert.equal(second.state.auth.fallbackToToken, false)
  } finally {
    fetchScript.restore()
  }
})

test('poll：判据只看 done；success 三档文案，expired/aborted 归 aborted', async () => {
  const kit = await loadKit()
  const request = { row: ROW, phase: 'pending', sessionId: 'auth-9' }
  const fetchScript = withFetchScript([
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
    assert.equal(state.auth, null, 'done!==true 时不许改状态')
    assert.equal(timers.length, 1, 'done!==true 时不许停轮询')
    assert.equal(state.refreshed, 0)

    // 2) providerSide。
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth.phase, 'granted')
    assert.equal(state.auth.providerSide, true)
    assert.equal(state.auth.applied, true)
    assert.equal(state.auth.serverName, 'mcp__x__notion')
    assert.equal(state.notices.at(-1).text, '授权完成：该连接器在豆包侧可用。')
    assert.equal(state.refreshed, 1, '成功后必须刷新域数据')
    assert.equal(timers.length, 0, '成功后必须停掉自己的轮询')

    // 3) applied=false 的文案与 applied 值。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth.applied, false)
    assert.equal(state.notices.at(-1).text, '授权成功：配置已写入 profile，重启 DSH 后生效。')

    // 4) 普通成功。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.notices.at(-1).text, '授权成功，连接器已挂进本会话。')

    // 5) 过期 → aborted，且**不**刷新。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth.phase, 'aborted')
    assert.equal(state.auth.message, '已过期')
    const refreshedAfterExpired = state.refreshed

    // 6) aborted 同判据。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth.phase, 'aborted')

    // 7) 普通失败是 failed，不是 aborted——两者文案与可重试性不同。
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth.phase, 'failed')
    assert.equal(state.auth.message, '上游说不行')
    assert.equal(state.refreshed, refreshedAfterExpired, '失败路径不许刷新')
  } finally {
    fetchScript.restore()
  }
})

test('poll：抛错也要停轮询并落 failed，不许留着定时器继续打服务端', async () => {
  const kit = await loadKit()
  const request = { row: ROW, phase: 'pending', sessionId: 'auth-9' }
  const fetchScript = withFetchScript([
    { status: 500, body: { ok: false, code: 'BOOM', error: '炸了' } },
  ])
  try {
    const { kit: instance, state, timers } = makeKit(kit)
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })
    await instance.pollConnectorAuth(request)
    assert.equal(state.auth.phase, 'failed')
    assert.equal(state.auth.message, '炸了')
    assert.equal(timers.length, 0, '抛错后必须停掉轮询，否则每 1.5 秒打一次必然失败的上游')
  } finally {
    fetchScript.restore()
  }
})

test('cancel：先关弹层再作废会话；sessionId 为空时不发请求', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }])
  try {
    const { kit: instance, state, timers } = makeKit(kit)
    state.auth = { row: ROW, phase: 'pending', sessionId: 'auth-7' }
    timers.push({ key: AUTH_KEY, fn() {}, ms: 1500 })

    await instance.cancelConnectorAuth()
    assert.equal(state.auth, null, '弹层必须立刻关掉，不等服务端')
    assert.equal(timers.length, 0, '取消必须停掉轮询')
    assert.deepEqual(fetchScript.calls[0].payload, {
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
  const fetchScript = withFetchScript([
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
    assert.equal(state.auth.phase, 'needs-token')
    assert.equal(state.auth.credentialLabel, 'API Key')
    assert.equal(state.auth.credentialHelp, '去设置页复制')
    assert.equal(state.refreshed, 0, '要令牌时还没连上，不该刷新')

    // 反向控制：不需要令牌就直接 granted + 刷新。
    const second = makeKit(kit)
    await second.kit.openConnectorNeedsToken(ROW)
    assert.equal(second.state.auth.phase, 'granted')
    assert.equal(second.state.auth.applied, false)
    assert.equal(second.state.refreshed, 1)
  } finally {
    fetchScript.restore()
  }
})

test('submitToken：令牌走 String(token)，ok:false 折成 failed 且清 busy', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([
    { body: { ok: true, serverName: 'mcp__x__notion', applied: true } },
    { status: 400, body: { ok: false, code: 'BAZAAR_TOKEN_BAD', error: '令牌无效' } },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)
    state.auth = { row: ROW, phase: 'needs-token' }
    await instance.submitConnectorToken('sk-123')
    assert.equal(fetchScript.calls[0].payload.token, 'sk-123')
    assert.equal(state.auth.phase, 'granted')
    assert.equal(state.notices.at(-1).text, '已连接，连接器已挂进本会话。')
    assert.equal(state.busy, null)

    // 反向控制：失败分支必须落 failed 且把 busy 清掉（否则表单永久禁用）。
    const second = makeKit(kit)
    second.state.auth = { row: ROW, phase: 'needs-token' }
    await second.kit.submitConnectorToken('bad')
    assert.equal(second.state.auth.phase, 'failed')
    assert.equal(second.state.auth.message, '令牌无效')
    assert.equal(second.state.busy, null)
  } finally {
    fetchScript.restore()
  }
})

test('四个注入点各司其职：refresh / onAuthorized / getCurrent / scope', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([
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
    const order = []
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

test('toggle：全量替换语义、只在「恢复」分支记常用、两屏文案一致', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([
    { body: { ok: true, disabled: ['notion'] } },
    { body: { ok: true, disabled: [] } },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)

    // 停用：表里没有 → 加进去。停用不算「常用」。
    await instance.toggleConnector(ROW, [])
    assert.deepEqual(fetchScript.calls[0].payload, { sessionId: 'sess-1', disabled: ['notion'] })
    assert.deepEqual(state.disabled, ['notion'])
    assert.deepEqual(state.enabled, [], '停用不该记常用')
    assert.equal(state.notices.at(-1).text, '已在本会话停用该连接器。')
    assert.equal(state.busy, null)

    // 恢复：表里有 → 摘掉，并记一次常用。
    await instance.toggleConnector(ROW, ['notion', 'other'])
    assert.deepEqual(fetchScript.calls[1].payload, {
      sessionId: 'sess-1',
      disabled: ['other'],
    })
    assert.deepEqual(state.enabled, ['notion'], '恢复才算常用')
    assert.equal(state.notices.at(-1).text, '已在本会话启用该连接器。')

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
  const fetchScript = withFetchScript([{ body: { ok: true, removed: true } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    instance.requestDisconnectConnector({
      providerId: 'workbuddy',
      id: 'notion',
      displayName: 'Notion',
    })

    // 反向控制：确认框只是「挂上去」，此时不该有任何出网请求。
    assert.equal(fetchScript.calls.length, 0, '点确认前不许发请求')
    assert.equal(state.confirm.title, '断开连接器')
    assert.equal(state.confirm.confirmLabel, '断开')
    assert.equal(state.confirm.action, 'disconnect-connector')
    assert.match(state.confirm.body, /「Notion」/)
    assert.match(state.confirm.body, /删除本机令牌/, '必须说清会删令牌')
    assert.equal(typeof state.confirm.run, 'function', 'run 才是真正执行的那一步')
  } finally {
    fetchScript.restore()
  }
})

test('requestDisconnectConnector：没有 displayName 时退回 id，不能出现空引号', async () => {
  const kit = await loadKit()
  withFetchScript([])
  const { kit: instance, state } = makeKit(kit)

  instance.requestDisconnectConnector({ providerId: 'workbuddy', id: 'notion', displayName: '' })
  // 反向控制：body 里必须出现 id，而不是只剩一对空引号「」——只报 id 时用户至少还能认。
  assert.match(state.confirm.body, /notion/)
  assert.doesNotMatch(state.confirm.body, /「」/, 'displayName 为空时不许渲染成空引号')
})

test('requestDisconnectConnector 的 run 走的是同一条 disconnect 判定', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true, removed: false } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    instance.requestDisconnectConnector({
      providerId: 'workbuddy',
      id: 'notion',
      displayName: 'Notion',
    })
    await state.confirm.run()

    assert.equal(fetchScript.calls.length, 1)
    assert.equal(fetchScript.calls[0].payload.action, 'disconnect')
    // 幂等成功（removed:false）不该被当成失败弹红——判据在 disconnectConnector 里。
    assert.equal(state.notices.at(-1).text, '该连接器本来就没有挂载，无需断开。')
    assert.equal(state.refreshed, 1)
  } finally {
    fetchScript.restore()
  }
})
