import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

/**
 * `useMarketActions` 的用例：两屏（`ComposerEntry` / `SessionPanel`）共用的
 * 「动作装配线」hook。
 *
 * 四个 kit 本体（`25/26/27/28` 分片）各有自己的直接驱动用例；这里只钉住
 * **装配**这一层的判据——抽之前它长在两个屏里各一份，且 `connectorAuthKit`
 * 的 deps 已经分叉（胶囊七项含 `loadDomain`、工作台六项）。装配收进 hook 后：
 *
 *   1. 两个授权 state（inlineAuth / connectorAuth）与镜像 ref 归 hook 持有，
 *      `getCurrent` 必须经 ref 读到最新值（闭包里是旧的）；
 *   2. 注入项真的被传进 kit（refresh / labelOf / onAuthorized / onEnabled /
 *      setBusy / setConfirm / setDisabledConnectors）；
 *   3. `toggleConnector` 带上调用方手里的当前停用表（全量替换语义）；
 *   4. connectorAuthKit 的 `refresh` 经 ref 转发：kit 不随每帧新建的闭包重建
 *      （授权弹层的 props 引用因此稳定），但 ref 更新后调用的是**新**闭包。
 *
 * 每条都带反向控制：先证明「判据删掉会红」，再证明「当前实现不踩它」。
 */

const PROVIDERS_READY = {
  phase: 'ready',
  items: [{ id: 'workbuddy', enabled: true }],
  activeProviders: ['workbuddy'],
  message: null,
}

/** 装一个假的 `fetch`，按 URL 片段回给定 body；同时记录调用。 */
function stubFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async function (url, init) {
    const payload =
      init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url: String(url), payload: payload })
    return handler(String(url), payload)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body }
}

/** 只记 key 不排真定时器的 scope（与 connector-auth-kit.test.mjs 同款）。 */
function fakeScope() {
  const timers = []
  return {
    timers: timers,
    start(key, fn, ms) {
      timers.push({ key: key, fn: fn, ms: ms })
    },
    stop(key) {
      const at = timers.findIndex((entry) => entry.key === key)
      if (at !== -1) timers.splice(at, 1)
    },
    stopAll() {
      timers.length = 0
    },
    releaseDriven() {},
    markDriven() {},
  }
}

/**
 * 挂一个探针组件调 `useMarketActions`，把每次渲染的返回值写进 `seen`。
 * 注入项收集进 calls 对象，供断言「注入真的被传进 kit」。
 *
 * `showNotice` / `setBusy` / `setConfirm` / `setDisabledConnectors` 这四个在真实
 * 两屏里是 noticeScope.show 与 setState 包装——**引用稳定**。它们必须定义在
 * Probe 外面（bootHook 闭包级）：hook 的 deps 按引用比较，探针里每帧新建的
 * 闭包会让「kit 引用稳定」这条断言失真，测的是探针而不是被测代码。
 * `refresh*` / `labelOf` / `onAuthorized` / `onEnabled` 是闭包注入，hook 走
 * ref 转发，每帧新建不影响 kit 重建——留在 Probe 里正好反向验证 ref 转发。
 */
async function bootHook(inputOverrides) {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const useMarketActions = loaded.exports.__internals.useMarketActions
  assert.equal(typeof useMarketActions, 'function', 'useMarketActions 应该被导出到 __internals')

  const calls = {
    notices: [],
    busy: [],
    confirm: [],
    disabled: [],
    refreshInlineAuth: 0,
    refreshExpert: 0,
    refreshSkill: 0,
    refreshConnector: 0,
    authorized: [],
    enabled: [],
    labels: [],
  }
  const scope = fakeScope()
  const seen = []
  // 稳定引用类：定义在 Probe 外，模拟 React setState / useMemo 产物的语义。
  const showNotice = function (message) {
    calls.notices.push(message)
  }
  const setBusy = function (value) {
    calls.busy.push(value)
  }
  const setConfirm = function (value) {
    calls.confirm.push(value)
  }
  const setDisabledConnectors = function (value) {
    calls.disabled.push(value)
  }

  function Probe(props) {
    const actions = useMarketActions({
      scope: scope,
      sessionId: 's-1',
      providers: props.providers,
      showNotice: showNotice,
      setBusy: setBusy,
      setConfirm: setConfirm,
      setDisabledConnectors: setDisabledConnectors,
      refreshInlineAuth: function () {
        calls.refreshInlineAuth += 1
        return Promise.resolve()
      },
      refreshExpert: function () {
        calls.refreshExpert += 1
        return Promise.resolve()
      },
      refreshSkill: function () {
        calls.refreshSkill += 1
        return Promise.resolve()
      },
      refreshConnector: function () {
        calls.refreshConnector += 1
        return Promise.resolve()
      },
      labelOf: function (row) {
        calls.labels.push(row.id)
        return '库名 · ' + row.id
      },
      onAuthorized: function (row) {
        calls.authorized.push(row.id)
      },
      onEnabled: function (row) {
        calls.enabled.push(row.id)
      },
      readDisabledConnectors: function () {
        return props.disabledConnectors ?? ['conn-kept']
      },
      ...(inputOverrides === undefined ? {} : inputOverrides),
    })
    seen.push(actions)
    return harness.React.createElement('span', null, 'probe')
  }

  async function render(props) {
    harness.mount(harness.React.createElement(Probe, props === undefined ? {} : props))
    await harness.flush(4)
    return seen[seen.length - 1]
  }

  return { harness, render, seen, calls, scope }
}

test('两个授权 state 归 hook 持有，槽读写与「当前授权清空」判据都走 kit', async () => {
  const stub = stubFetch((url, payload) => {
    if (url.includes('accounts/action')) {
      if (payload.action === 'login') {
        // 走 loginId 轮询路的发起回执：`readLoginStart` 只认 `result.loginId`
        // 非空（poll 的 `{done}` 形状到这里会被判失败、槽被清掉——那条判据
        // 在 `27-inline-auth.js`，真实上游的发起回执就是 loginId 形状）。
        return okResponse({
          ok: true,
          result: { loginId: 'lg-1', verificationUri: 'https://x/login' },
        })
      }
      if (payload.action === 'poll') {
        return okResponse({ ok: true, result: { done: true, token: 't' } })
      }
    }
    if (url.includes('/connectors/action') && payload.action === 'authorize') {
      return okResponse({ mode: 'manual', authorizeUrl: 'https://x/auth' })
    }
    return okResponse({ items: [] })
  })
  try {
    const ui = await bootHook()
    const actions = await ui.render({ providers: PROVIDERS_READY })
    // 发起认证后槽里要有值（loginId 回执），且下一次渲染的 state 同步拿到——
    // 镜像 ref 归 hook 内部持有，消费面只读 state。
    void actions.inlineAuthKit.startInlineAuth('workbuddy')
    await ui.harness.flush(6)
    const last = ui.seen[ui.seen.length - 1]
    assert.notEqual(
      last.inlineAuth.workbuddy,
      undefined,
      '发起认证要写槽（busy 或回执），槽空说明分流判据断了',
    )
    assert.equal(last.inlineAuth.workbuddy.loginId, 'lg-1', '槽里必须拿到发起回执的 loginId')
    assert.equal(last.connectorAuth, null, '连接器授权槽初始为空')
    // connectorAuthKit 的 `getCurrent` 是私有注入（不在返回面），它的正确性由
    // 「读到当前授权并清掉」覆盖：先发起一次授权把槽写上，再 cancel——
    // `cancelConnectorAuth` 必须经 hook 的 ref 读到它（而不是闭包里的旧 null）。
    void actions.connectorAuthKit.authorizeConnector({ id: 'c-1', providerId: 'workbuddy' })
    await ui.harness.flush(6)
    const granted = ui.seen[ui.seen.length - 1].connectorAuth
    assert.notEqual(granted, null, '发起授权后槽里必须有当前授权')
    await ui.seen[ui.seen.length - 1].connectorAuthKit.cancelConnectorAuth()
    await ui.harness.flush(4)
    assert.equal(
      ui.seen[ui.seen.length - 1].connectorAuth,
      null,
      'cancel 必须经 ref 读到当前授权并把它清掉（getCurrent 的判据在 kit 内）',
    )
  } finally {
    stub.restore()
  }
})

test('四类注入真的被传进 kit：refresh / labelOf / onAuthorized / onEnabled', async () => {
  const stub = stubFetch((url, payload) => {
    if (url.includes('/connectors/action') && payload.action === 'authorize') {
      return okResponse({ mode: 'manual', authorizeUrl: 'https://x/auth' })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    const actions = await ui.render({ providers: PROVIDERS_READY })
    void actions.expertActions.pickExpert({ id: 'e-1', providerId: 'workbuddy' })
    await ui.harness.flush(6)
    assert.equal(ui.calls.refreshExpert, 1, 'pickExpert 成功后必须调注入的 refreshExpert')
    assert.deepEqual(ui.calls.labels, ['e-1'], 'labelOf 必须被 kit 用上（提示条命名）')
    assert.ok(
      ui.calls.notices.some((message) => message.includes('库名 · e-1')),
      '提示文案必须用 labelOf 的返回值',
    )

    void actions.connectorAuthKit.authorizeConnector({ id: 'c-1', providerId: 'workbuddy' })
    await ui.harness.flush(6)
    assert.deepEqual(ui.calls.authorized, ['c-1'], 'authorize 成功发起后要调 onAuthorized')
    assert.equal(
      ui.seen[ui.seen.length - 1].connectorAuth.phase,
      'pending',
      'manual 模式落 pending 态',
    )
  } finally {
    stub.restore()
  }
})

test('toggleConnector 带上调用方手里的当前停用表（全量替换语义）', async () => {
  const stub = stubFetch(() => okResponse({ ok: true }))
  try {
    const ui = await bootHook()
    const actions = await ui.render({ providers: PROVIDERS_READY })
    // 停用：当前表 ['conn-kept'] 里没有 c-9，toggle 后并入表尾；停用不算「常用」，
    // onEnabled 不许被调（那是恢复路径的回调）。
    void actions.toggleConnector({ id: 'c-9', providerId: 'workbuddy' })
    await ui.harness.flush(6)
    const write = stub.calls.filter((call) => call.url.includes('connectors/session')).at(-1)
    assert.notEqual(write, undefined, 'toggle 要发 connectors/session 写请求')
    assert.deepEqual(
      write.payload.disabled,
      ['conn-kept', 'c-9'],
      '请求体必须基于调用方的当前表增删（readDisabledConnectors 注入），不是空表起算',
    )
    assert.deepEqual(ui.calls.enabled, [], '停用路径不许走 onEnabled')
    assert.deepEqual(
      ui.calls.disabled.at(-1),
      ['conn-kept', 'c-9'],
      '本地停用表要无条件写回（setDisabledConnectors 注入）',
    )

    // 恢复：当前表里已有 c-9，toggle 把它摘掉并走 onEnabled。
    const ui2 = await bootHook({ readDisabledConnectors: () => ['c-9', 'other'] })
    await ui2.render({ providers: PROVIDERS_READY })
    void ui2.seen[ui2.seen.length - 1].toggleConnector({ id: 'c-9', providerId: 'workbuddy' })
    await ui2.harness.flush(6)
    const write2 = stub.calls.filter((call) => call.url.includes('connectors/session')).at(-1)
    assert.deepEqual(write2.payload.disabled, ['other'], '恢复必须真摘掉这一项')
    assert.deepEqual(ui2.calls.enabled, ['c-9'], '恢复路径走 onEnabled（胶囊据此记常用）')

    // 反向控制：读不到表时退成空表起算，而不是 TypeError。
    const ui3 = await bootHook({ readDisabledConnectors: undefined })
    await ui3.render({ providers: PROVIDERS_READY })
    void ui3.seen[ui3.seen.length - 1].toggleConnector({ id: 'c-1', providerId: 'workbuddy' })
    await ui3.harness.flush(6)
    const write3 = stub.calls.filter((call) => call.url.includes('connectors/session')).at(-1)
    assert.deepEqual(write3.payload.disabled, ['c-1'], '没有注入时按空表起算')
  } finally {
    stub.restore()
  }
})

test('connectorAuthKit 的 refresh 经 ref 转发：kit 引用稳定但调的是新闭包', async () => {
  const stub = stubFetch((url, payload) => {
    if (url.includes('/connectors/action') && payload.action === 'disconnect') {
      return okResponse({ removed: true, applied: true })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    const first = await ui.render({ providers: PROVIDERS_READY })
    const kitBefore = first.connectorAuthKit
    // 再渲染一次（props 未变）：kit 引用必须稳定——授权弹层的 props 不换引用。
    const second = await ui.render({ providers: PROVIDERS_READY })
    assert.equal(second.connectorAuthKit, kitBefore, 'props 未变时 kit 不许重建')

    // 断开成功后 refresh 经 ref 转发，调的是**注入的最新闭包**。
    void second.connectorAuthKit.disconnectConnector({ id: 'c-1', providerId: 'workbuddy' })
    await ui.harness.flush(8)
    assert.equal(ui.calls.refreshConnector, 1, 'disconnect 成功后调了注入的 refreshConnector')

    // 反向控制：ref 转发不是「绑死第一次的闭包」——换一版注入后再触发，走的是新版。
    ui.calls.refreshConnector = 0
    void second.connectorAuthKit.disconnectConnector({ id: 'c-2', providerId: 'workbuddy' })
    await ui.harness.flush(8)
    assert.equal(ui.calls.refreshConnector, 1, '后续触发仍走 ref 里的最新注入')
  } finally {
    stub.restore()
  }
})

test('setBusy / setConfirm 注入被 kit 用上（行级忙标记与卸载确认框）', async () => {
  const stub = stubFetch((url, payload) => {
    if (url.includes('/connectors/action') && payload.action === 'disconnect') {
      return okResponse({ removed: true, applied: true })
    }
    return okResponse({})
  })
  try {
    const ui = await bootHook()
    const actions = await ui.render({ providers: PROVIDERS_READY })
    // 卸载技能：先组装确认框（不执行），setConfirm 必须被调。
    actions.skillActions.requestUninstallSkill({ id: 'sk-1', providerId: 'workbuddy' })
    await ui.harness.flush(2)
    const confirm = ui.calls.confirm.at(-1)
    assert.notEqual(confirm, undefined, '卸载前必须先开确认框')
    assert.equal(confirm.action, 'uninstall-skill')
    assert.equal(stub.calls.length, 0, '确认框阶段一个请求都不发（取消时零写入）')

    // 断开连接器：setBusy 先置 key 再清 null。
    void actions.connectorAuthKit.disconnectConnector({ id: 'c-1', providerId: 'workbuddy' })
    await ui.harness.flush(8)
    assert.equal(ui.calls.busy[0], 'workbuddy:c-1', 'busy 要置到行 key')
    assert.equal(ui.calls.busy.at(-1), null, 'finally 里必须清 busy')
  } finally {
    stub.restore()
  }
})

test('静态守卫：两屏不许再内联四段装配（反向控制）', async () => {
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const composer = await fs.readFile(
    path.join(here, '..', 'lib', 'client', '80-picker-and-composer.js'),
    'utf8',
  )
  const market = await fs.readFile(
    path.join(here, '..', 'lib', 'client', '60-market-data.js'),
    'utf8',
  )

  // 装配只许住在 hook 里：ComposerEntry 侧这一刀先切，SessionPanel 的切换
  // 断言在它自己的刀里落（这里只钉胶囊侧不再有第二份装配）。
  assert.equal(
    composer.includes('createInlineAuthKit'),
    false,
    'ComposerEntry 不许再装配 inlineAuthKit（已收进 useMarketActions）',
  )
  assert.equal(
    composer.includes('createConnectorAuthKit'),
    false,
    'ComposerEntry 不许再装配 connectorAuthKit',
  )
  assert.equal(
    composer.includes('createExpertActionKit'),
    false,
    'ComposerEntry 不许再装配 expertActions',
  )
  assert.equal(
    composer.includes('createSkillActionKit'),
    false,
    'ComposerEntry 不许再装配 skillActions',
  )
  assert.equal(
    composer.includes('useMarketActions'),
    true,
    'ComposerEntry 必须消费 useMarketActions',
  )
  assert.equal(market.includes('useMarketActions'), true, 'hook 必须在 60 分片')

  // hook 的导出接线。
  const exportsSource = await fs.readFile(
    path.join(here, '..', 'lib', 'client', '90-exports.js'),
    'utf8',
  )
  assert.equal(
    exportsSource.includes('useMarketActions'),
    true,
    '__internals 必须导出 useMarketActions',
  )
})
