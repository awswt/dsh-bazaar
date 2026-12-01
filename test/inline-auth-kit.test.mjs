import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

/**
 * 市场内联认证四动作的共用实现（`lib/client/27-inline-auth.js`）。
 *
 * 这套流程原本在工作台（`70-session-panel.js`）与胶囊（`80-picker-and-composer.js`）
 * 各抄一份、约 110 行 ×2，逐字相同，只有定时器作用域与成功后的刷新动作不同。
 * 抄两份的代价不是行数而是**分流判据分叉**：`hasProviderAction(..., 'login')` 这条
 * 分流（有 `login` 动作的库同步返回、没有的走 loginId 轮询）只要有一处改漏，同一个
 * 库在两个入口就会一个能登录、一个报「认证请求未返回 loginId」。
 *
 * 所以这里不测 UI，直接驱动 kit 本体，钉住五件事：
 *   1. 有 `login` 动作时走 `providerAction`，**不发** `accounts/action`；
 *   2. 没有 `login` 动作时走 `accounts/action` 拿 loginId，并按 1500ms 起轮询；
 *   3. `poll` 只看 `done !== true` 就返回（不是失败），`done + code` 才是终态；
 *   4. `cancel` 先停定时器再清槽，`loginId` 为空时不发请求；
 *   5. 四个注入点真的被用上（`refresh` 在成功路径被 await、`getCurrent` 是唯一读
 *      当前认证的来源、`scope` 的 markDriven/stop 被正确调用）。
 *
 * 每条都带反向控制：先断言「换掉判据就会变」，再断言「当前实现确实如此」。
 */

/** 载入产物并取出 `createInlineAuthKit`。 */
async function loadKit() {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  globalThis.document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const kit = loaded.exports.__internals.createInlineAuthKit
  assert.equal(typeof kit, 'function', 'createInlineAuthKit 应该被导出到 __internals')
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
    auth: {},
    notices: [],
    refreshed: 0,
    driven: [],
    released: [],
    stopped: [],
    started: [],
  }
  const scope = {
    start(suffix, fn, ms) {
      state.started.push({ suffix: suffix, fn: fn, ms: ms })
    },
    stop(suffix) {
      state.stopped.push(suffix)
    },
    markDriven(loginId, suffix) {
      state.driven.push({ loginId: loginId, suffix: suffix })
    },
    releaseDriven(loginId) {
      state.released.push(loginId)
    },
  }
  const instance = kit(
    Object.assign(
      {
        scope: scope,
        sessionId: 'sess-1',
        setInlineAuth(updater) {
          state.auth = updater(state.auth)
        },
        providers: { items: [], activeProviders: [] },
        showNotice(text, kind) {
          state.notices.push({ text: text, kind: kind })
        },
        refresh() {
          state.refreshed += 1
          return Promise.resolve()
        },
        getCurrent() {
          return state.auth
        },
      },
      overrides ?? {},
    ),
  )
  return { kit: instance, state: state }
}

/** 造一个「声明了某个动作」的 provider 条目，形状与 `hasProviderAction` 认的一致。 */
function providerWithActions(id, actions) {
  return { id: id, providerId: id, displayName: id, actions: actions }
}

test('startInlineAuth：有 login 动作时走 providerAction，不发 accounts/action', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true, result: { message: '已保存登录态' } } }])
  try {
    const made = makeKit(kit, {
      providers: { items: [providerWithActions('doubao', ['login'])], activeProviders: [] },
    })
    await made.kit.startInlineAuth('doubao')

    assert.equal(fetchScript.calls.length, 1, '只该发一次请求')
    assert.match(fetchScript.calls[0].url, /\/dsh-bazaar\/providers\/doubao\/actions\/login$/)
    assert.deepEqual(fetchScript.calls[0].payload, { providerId: 'doubao', sessionId: 'sess-1' })
    assert.equal(made.state.auth.doubao, undefined, '成功后槽应被清掉')
    assert.deepEqual(made.state.notices, [{ text: '已保存登录态', kind: undefined }])
    assert.equal(made.state.refreshed, 1, '成功后必须刷新')
    assert.deepEqual(made.state.started, [], '同步返回的库不该起轮询')

    // 反向控制：同一个库若没声明 login，必须改走 accounts/action（见下一条用例）。
  } finally {
    fetchScript.restore()
  }
})

test('startInlineAuth：没有 login 动作时走 accounts/action，拿 loginId 并起轮询', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([
    {
      body: {
        ok: true,
        result: { loginId: 'login-9', verificationUri: 'https://example.test/verify' },
      },
    },
  ])
  try {
    const made = makeKit(kit)
    await made.kit.startInlineAuth('workbuddy')

    assert.equal(fetchScript.calls.length, 1)
    assert.match(fetchScript.calls[0].url, /\/dsh-bazaar\/providers\/workbuddy\/accounts\/action$/)
    assert.deepEqual(fetchScript.calls[0].payload, {
      providerId: 'workbuddy',
      action: 'login',
      sessionId: 'sess-1',
    })
    assert.deepEqual(made.state.auth.workbuddy, {
      busy: false,
      loginId: 'login-9',
      url: 'https://example.test/verify',
    })
    assert.deepEqual(made.state.driven, [{ loginId: 'login-9', suffix: 'inline-auth:workbuddy' }])
    assert.equal(made.state.started.length, 1)
    assert.equal(made.state.started[0].suffix, 'inline-auth:workbuddy')
    assert.equal(made.state.started[0].ms, 1500, '轮询间隔下限 1500ms')
    assert.equal(made.state.refreshed, 0, '发起阶段不刷新')

    // 反向控制：返回里没有 loginId 时必须报错，而不是起一个空轮询。
    fetchScript.restore()
    const second = withFetchScript([{ body: { ok: true, result: {} } }])
    try {
      const broken = makeKit(kit)
      await broken.kit.startInlineAuth('workbuddy')
      assert.equal(broken.state.started.length, 0, '没有 loginId 不许起轮询')
      assert.match(broken.state.notices[0].text, /未返回 loginId/)
      assert.equal(broken.state.notices[0].kind, 'error')
    } finally {
      second.restore()
    }
  } finally {
    fetchScript.restore()
  }
})

test('pollInlineAuth：done 不为 true 时静默返回，done + code 才是终态', async () => {
  const kit = await loadKit()

  // 还没完成：done 缺失 → 什么都不做（既不清槽也不报错）。
  const pending = withFetchScript([{ body: { ok: true, result: {} } }])
  try {
    const made = makeKit(kit, { getCurrent: () => ({ workbuddy: { loginId: 'login-9' } }) })
    made.state.auth = { workbuddy: { loginId: 'login-9' } }
    await made.kit.pollInlineAuth('workbuddy', 'login-9')
    assert.deepEqual(made.state.notices, [], 'pending 不是失败，不许提示')
    assert.deepEqual(made.state.stopped, [], 'pending 不许停定时器')
    assert.deepEqual(made.state.released, [])
    assert.equal(made.state.refreshed, 0)
  } finally {
    pending.restore()
  }

  // 完成且带 code：按失败处理，停定时器、清槽、报错。
  const failed = withFetchScript([
    { body: { ok: true, result: { done: true, code: 'BAZAAR_OAUTH_DENIED', error: '被拒绝' } } },
  ])
  try {
    const made = makeKit(kit)
    made.state.auth = { workbuddy: { loginId: 'login-9' } }
    await made.kit.pollInlineAuth('workbuddy', 'login-9')
    assert.deepEqual(made.state.released, ['login-9'])
    assert.deepEqual(made.state.stopped, ['inline-auth:workbuddy'])
    assert.equal(made.state.auth.workbuddy, undefined, '终态必须清槽')
    assert.equal(made.state.notices[0].kind, 'error')
    assert.match(made.state.notices[0].text, /认证失败/)
    assert.equal(made.state.refreshed, 0, '失败不刷新')
  } finally {
    failed.restore()
  }

  // 完成且无 code：成功，刷新。
  const granted = withFetchScript([{ body: { ok: true, result: { done: true } } }])
  try {
    const made = makeKit(kit)
    made.state.auth = { workbuddy: { loginId: 'login-9' } }
    await made.kit.pollInlineAuth('workbuddy', 'login-9')
    assert.equal(made.state.auth.workbuddy, undefined)
    assert.equal(made.state.refreshed, 1, '成功必须刷新')
    assert.equal(made.state.notices[0].kind, undefined)
    assert.match(made.state.notices[0].text, /认证成功/)
  } finally {
    granted.restore()
  }
})

test('cancelInlineAuth：先停定时器再清槽，loginId 为空时不发请求', async () => {
  const kit = await loadKit()

  const withId = withFetchScript([{ body: { ok: true } }])
  try {
    const made = makeKit(kit)
    made.state.auth = { workbuddy: { loginId: 'login-9' } }
    await made.kit.cancelInlineAuth('workbuddy')

    assert.deepEqual(made.state.stopped, ['inline-auth:workbuddy'])
    assert.equal(made.state.auth.workbuddy, undefined, '取消必须清槽')
    assert.equal(withId.calls.length, 1)
    assert.deepEqual(withId.calls[0].payload, {
      providerId: 'workbuddy',
      action: 'cancel',
      loginId: 'login-9',
      sessionId: 'sess-1',
    })
  } finally {
    withId.restore()
  }

  // 反向控制：槽里没有 loginId 时只清本地、不发请求（否则服务端会收到一个空 cancel）。
  const noId = withFetchScript([])
  try {
    const made = makeKit(kit)
    made.state.auth = { workbuddy: { busy: true } }
    await made.kit.cancelInlineAuth('workbuddy')
    assert.equal(noId.calls.length, 0, '没有 loginId 不许发请求')
    assert.deepEqual(made.state.stopped, ['inline-auth:workbuddy'])
    assert.equal(made.state.auth.workbuddy, undefined)
  } finally {
    noId.restore()
  }
})

test('patchInlineAuth：null 删键、对象与旧值合并', async () => {
  const kit = await loadKit()
  const made = makeKit(kit)

  made.kit.patchInlineAuth('workbuddy', { busy: true })
  assert.deepEqual(made.state.auth.workbuddy, { busy: true })

  // 合并而不是替换：轮询要把 busy 换成 loginId，同时不能丢掉别处塞进来的字段。
  made.kit.patchInlineAuth('workbuddy', { loginId: 'login-9' })
  assert.deepEqual(made.state.auth.workbuddy, { busy: true, loginId: 'login-9' })

  // 反向控制：null 是删除语义，不是「设为 null」。
  made.kit.patchInlineAuth('workbuddy', null)
  assert.equal('workbuddy' in made.state.auth, false)
})

/**
 * 手动补一次轮询的判据（会话第四刀）。
 *
 * 这段「先经 getCurrent 读最新槽、再判 loginId 是否非空」原先在两屏的 onPoll 回调里
 * 各写一遍，且与 cancelInlineAuth 里的同一条判据是三份复制。收进 kit 之后，
 * `pollCurrentInlineAuth` 与 `cancelInlineAuth` 共用同一个 `currentLoginId`。
 *
 * 这里钉住两件事：判空（没 loginId 就不发，避免服务端收到 `loginId: undefined`）、
 * 以及「发给服务端的是原值不 trim」——那是收口时特意保住的既有语义（判据用 textOf，
 * 发送值必须仍是 startInlineAuth 存进去的那个）。
 */
test('pollCurrentInlineAuth：有 loginId 才发、发的是原值不 trim（含反向控制）', async () => {
  const kit = await loadKit()
  // 反向控制：没 loginId 时若照发，服务端会收到一个 `loginId: undefined` 的 poll——
  // 这正是判空要挡的静默请求。空脚本 + 断言零请求，证明判空生效。
  const empty = withFetchScript([])
  try {
    const made = makeKit(kit)
    made.state.auth = { workbuddy: { busy: true } } // 无 loginId
    const sent = made.kit.pollCurrentInlineAuth('workbuddy')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(sent, false, '没有 loginId 不该发出去')
    assert.equal(empty.calls.length, 0, '判空必须真的挡住请求')
  } finally {
    empty.restore()
  }

  // 有 loginId：发一条 poll，且 payload.loginId 是存进去的原值。
  const withId = withFetchScript([{ body: { ok: true, result: {} } }]) // pending → 单次请求即止
  try {
    const made = makeKit(kit)
    made.state.auth = { workbuddy: { loginId: 'login-9' } }
    const sent = made.kit.pollCurrentInlineAuth('workbuddy')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(sent, true, '有 loginId 必须发')
    assert.equal(withId.calls.length, 1)
    assert.equal(withId.calls[0].payload.action, 'poll')
    assert.equal(withId.calls[0].payload.loginId, 'login-9')
  } finally {
    withId.restore()
  }

  // 反向控制：空白 loginId（`'   '`）按「没有」处理——判据用 textOf 会 trim，
  // 但这是「发不发」的判据，不是「发什么」；两者刻意分开。
  const blank = withFetchScript([])
  try {
    const made = makeKit(kit)
    made.state.auth = { workbuddy: { loginId: '   ' } }
    const sent = made.kit.pollCurrentInlineAuth('workbuddy')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(sent, false, '空白 loginId 不该发')
    assert.equal(blank.calls.length, 0)
  } finally {
    blank.restore()
  }

  // 关键语义：发送值不 trim。若哪天有人把 currentLoginId 改成返回 textOf(...)，
  // 这条会红——因为带空格的 loginId 原样存进来就该原样发出去，trim 属于夹带改动。
  const spaced = withFetchScript([{ body: { ok: true, result: {} } }])
  try {
    const made = makeKit(kit)
    made.state.auth = { workbuddy: { loginId: ' login-9 ' } }
    made.kit.pollCurrentInlineAuth('workbuddy')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(spaced.calls[0].payload.loginId, ' login-9 ', '发送值必须保序不 trim')
  } finally {
    spaced.restore()
  }
})

test('cancelInlineAuth 与 pollCurrentInlineAuth 共用同一处读槽判据（静态守卫）', async () => {
  const source = readFileSync(new URL('../lib/client/27-inline-auth.js', import.meta.url), 'utf8')
  // 反向控制：旧写法是两处各读各的 `getCurrent()[providerId]` + 各判各的 loginId。
  const legacyTwoReads = [
    'var a = getCurrent()[providerId]',
    'var b = getCurrent()[providerId]',
  ].join('\n')
  assert.equal(countOccurrences(legacyTwoReads, 'getCurrent()[providerId]'), 2)

  // 正向：现在只有一个 `currentLoginId` 读点，poll 与 cancel 各调一次（`= ` 前缀把
  // 调用点与函数定义行分开——否则 `currentLoginId(providerId)` 这个子串在定义行里也有）。
  assert.equal(countOccurrences(source, 'function currentLoginId(providerId) {'), 1)
  assert.equal(countOccurrences(source, 'getCurrent()[providerId]'), 1, '读槽只此一处')
  assert.equal(
    countOccurrences(source, '= currentLoginId(providerId)'),
    2,
    'poll + cancel 各调一次 currentLoginId',
  )
  // cancel 不许再自己写 `textOf(current.loginId)`，否则判据又长出第二份。
  assert.equal(countOccurrences(source, 'textOf(current.loginId)'), 0)
})

/** 子串出现次数。 */
function countOccurrences(source, needle) {
  let count = 0
  let index = source.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = source.indexOf(needle, index + needle.length)
  }
  return count
}
