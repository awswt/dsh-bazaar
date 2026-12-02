import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 登录回执的三条判据（`src/client/kits/inline-auth.ts`）。
 *
 * 抽之前这四条判据在四个函数里各写一遍、逐字相同：两个内联入口
 * （`pollInlineAuth` / `startInlineAuth`）与设置页（`pollLogin` / `startLogin`）。
 *
 *   1. `{ok, result}` 信封解开，`result` 缺失按空对象；
 *   2. `done !== true` 是**等待**而不是失败（上游对「还没扫码」回 `code:11217`）；
 *   3. `pendingLoginError()` 非空才是终态失败；
 *   4. 发起回执没有 `loginId` 就是失败，不许起一个空轮询。
 *
 * 第 2 条一旦有一处改漏，同一个库在设置页能登录、在工作台把「还没扫码」当失败——
 * 用户扫完码，那个入口的界面永远停在未认证，而服务端早已登录成功。这类分叉不会
 * 让任何既有用例变红，所以这里直接驱动判据本体，并静态钉住「没有第二份手写实现」。
 */

interface LoginErrorShape {
  code?: unknown
  message?: string
  detail?: Record<string, unknown>
}

interface LoginPollOutcome {
  state: 'pending' | 'failed' | 'ok'
  error?: LoginErrorShape
}

interface LoginStartOutcome {
  state: 'ok' | 'failed'
  loginId?: string
  url?: string | null
  region?: unknown
  error?: LoginErrorShape
}

interface LoginDirectOutcome {
  state: 'ok' | 'failed'
  message?: string
  error?: LoginErrorShape
}

interface LoginCoreInternals {
  readLoginPoll: (body: unknown) => LoginPollOutcome
  readLoginStart: (body: unknown, missingLoginId: string) => LoginStartOutcome
  readLoginDirect: (body: unknown) => LoginDirectOutcome
  pendingLoginError: (result: unknown) => Record<string, unknown> | null
}

/** 载入产物并取出三个判据 + `pendingLoginError`。 */
async function loadCore(): Promise<LoginCoreInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  for (const name of ['readLoginPoll', 'readLoginStart', 'readLoginDirect', 'pendingLoginError']) {
    assert.equal(typeof internals[name], 'function', name + ' 应该被导出到 __internals')
  }
  return internals as unknown as LoginCoreInternals
}

test('readLoginPoll：done 不为 true 一律是 pending，不判失败（含反向控制）', async () => {
  const core = await loadCore()

  // 反向控制：先证明「把 pending 当失败」的旧写法确实会给出不同结论——
  // 否则下面几条断言全绿也可能是因为判据根本没看 done。
  const naive = (result: { code?: unknown }) =>
    result.code === undefined ? { state: 'ok' } : { state: 'failed' }
  assert.equal(
    naive({ code: 11217 }).state,
    'failed',
    '旧写法会把「还没扫码」判成失败，正是这条判据要挡住的形状',
  )

  assert.deepEqual(core.readLoginPoll({ result: {} }), { state: 'pending' })
  assert.deepEqual(
    core.readLoginPoll({ result: { done: false, pending: true, code: 11217 } }),
    { state: 'pending' },
    'code 11217 在 done 为假时只是「还没扫码」',
  )
  assert.deepEqual(
    core.readLoginPoll({ result: { done: false, code: 'BAZAAR_LOGIN_EXPIRED', error: '过期' } }),
    { state: 'pending' },
    'done 为假时连真实错误码也不许提前下结论',
  )
  // 信封缺失 / 裸 body / null 都按「空结果」处理，不许抛。
  assert.deepEqual(core.readLoginPoll({}), { state: 'pending' })
  assert.deepEqual(core.readLoginPoll(null), { state: 'pending' })
  // 反向控制：`done: false` 与 `done` 缺失必须同解，不能靠 `!== false` 蒙对。
  assert.deepEqual(
    core.readLoginPoll({ result: {} }),
    core.readLoginPoll({ result: { done: false } }),
  )
})

test('readLoginPoll：done + code/error 才是终态失败，错误对象带上原码', async () => {
  const core = await loadCore()

  const byCode = core.readLoginPoll({
    result: { done: true, code: 'BAZAAR_LOGIN_EXPIRED', error: 'sign-in session not found' },
  })
  assert.equal(byCode.state, 'failed')
  assert.equal(byCode.error?.code, 'BAZAAR_LOGIN_EXPIRED')
  assert.equal(byCode.error?.message, 'sign-in session not found')
  assert.equal(
    byCode.error?.detail?.done,
    true,
    'detail 要保留整个回执，排障时才看得见上游说了什么',
  )

  const byError = core.readLoginPoll({ result: { done: true, error: '被拒绝' } })
  assert.equal(byError.state, 'failed')
  assert.equal(byError.error?.message, '被拒绝')
  assert.equal(
    byError.error?.code,
    'BAZAAR_LOGIN_FAILED',
    '只有 error 没有 code 时给稳定码，不许留下字面量 undefined',
  )
  assert.equal(String(byError.error?.code).includes('undefined'), false)

  assert.deepEqual(core.readLoginPoll({ result: { done: true, account: { uid: 'u1' } } }), {
    state: 'ok',
  })
  // 成功分支不再看 result.error：`pendingLoginError` 已把「done 且带 error」折成失败，
  // 能走到 ok 就说明 error 必然为空。这条断言钉住「没有第二套成功判据」。
  assert.deepEqual(core.readLoginPoll({ result: { done: true, error: '' } }), { state: 'ok' })
})

test('readLoginStart：没有 loginId 就是失败，文案由调用方注入（含反向控制）', async () => {
  const core = await loadCore()

  const ok = core.readLoginStart(
    { result: { loginId: 'login-9', verificationUri: 'https://example.test/v' } },
    '认证请求未返回 loginId：',
  )
  assert.equal(ok.state, 'ok')
  assert.equal(ok.loginId, 'login-9')
  assert.equal(ok.url, 'https://example.test/v')
  assert.equal('region' in ok, true, 'region 原样透传，哪怕是 undefined')

  // 没有 verificationUri：url 归一成 null（调用方靠 `!== null` 决定要不要开浏览器）。
  const noUrl = core.readLoginStart(
    { result: { loginId: 'login-9' } },
    '登录申请没有返回 loginId：',
  )
  assert.equal(noUrl.url, null)
  assert.equal(noUrl.region, undefined)

  // 三种「没有 loginId」形状都必须失败，且不许起空轮询：缺字段 / 空串 / 非字符串。
  for (const result of [{}, { loginId: '' }, { loginId: 42 }]) {
    const failed = core.readLoginStart({ result }, '认证请求未返回 loginId：')
    assert.equal(failed.state, 'failed', '没有 loginId 必须判失败：' + JSON.stringify(result))
    assert.equal(failed.error?.code, 'BAZAAR_LOGIN_UNEXPECTED')
    assert.match(failed.error?.message ?? '', /^认证请求未返回 loginId：/)
  }

  // 反向控制：文案是注入项而不是写死，换一种说法必须逐字生效。
  const settingsSide = core.readLoginStart({ result: {} }, '登录申请没有返回 loginId：')
  assert.match(settingsSide.error?.message ?? '', /^登录申请没有返回 loginId：/)
  assert.match(settingsSide.error?.message ?? '', /\{\}$/, 'JSON 回执要跟在文案后面，排障才有线索')

  // `code` 优先于 loginId 断言：回执带码就是失败，哪怕同时带了 loginId。
  const withCode = core.readLoginStart(
    { result: { code: 'BAZAAR_OAUTH_DENIED', error: '被拒绝', loginId: 'login-9' } },
    '认证请求未返回 loginId：',
  )
  assert.equal(withCode.state, 'failed')
  assert.equal(withCode.error?.code, 'BAZAAR_OAUTH_DENIED')
})

test('readLoginDirect：actions 路由两种形状都认，message 空串就是「用缺省文案」', async () => {
  const core = await loadCore()

  // 裸形状（provider 直接返回）。
  assert.deepEqual(core.readLoginDirect({ ok: true, message: '已保存 26 条 cookie。' }), {
    state: 'ok',
    message: '已保存 26 条 cookie。',
  })
  // 包裹形状（{result}）。
  assert.deepEqual(core.readLoginDirect({ ok: true, result: { message: '已保存' } }), {
    state: 'ok',
    message: '已保存',
  })
  // 反向控制：两种形状给同一份 message 时必须同解——否则「路由改包裹式」就会静默丢消息。
  assert.deepEqual(
    core.readLoginDirect({ ok: true, message: '已保存' }),
    core.readLoginDirect({ ok: true, result: { message: '已保存' } }),
  )

  // message 缺失 / 空白归一成空串，交给调用方的缺省文案；非字符串按 String() 转（
  // 上游偶尔回数字，转成 '42' 比静默吞掉更接近它想表达的意思）。
  for (const body of [{ ok: true }, { ok: true, message: '   ' }]) {
    const ok = core.readLoginDirect(body)
    assert.equal(ok.state, 'ok')
    assert.equal(ok.message, '', '空 message 必须归一成空串：' + JSON.stringify(body))
  }
  assert.equal(core.readLoginDirect({ ok: true, message: 42 }).message, '42')

  const failed = core.readLoginDirect({
    ok: true,
    code: 'BAZAAR_TOKEN_REJECTED',
    error: '令牌被拒',
  })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.error?.code, 'BAZAAR_TOKEN_REJECTED')
  assert.equal(failed.error?.message, '令牌被拒')

  // 非对象 body（服务端 204 之类）不能抛：按失败处理，且错误对象仍带稳定码。
  const empty = core.readLoginDirect(null)
  assert.equal(empty.state, 'failed')
  assert.equal(empty.error?.code, 'BAZAAR_LOGIN_FAILED')
})

test('三条判据只写一份：设置页与两个内联入口都不许再手写（含反向控制）', async () => {
  const read = (rel: string): string =>
    readFileSync(new URL('../src/client/' + rel, import.meta.url), 'utf8')
  const sources = {
    'kits/inline-auth.ts': read('kits/inline-auth.ts'),
    'settings/settings-screen.ts': read('settings/settings-screen.ts'),
    'hooks/settings-login.ts': read('hooks/settings-login.ts'),
    'session/session-panel.ts': read('session/session-panel.ts'),
    'composer/composer-entry.ts': read('composer/composer-entry.ts'),
  }

  // 反向控制：抽之前那四条手写判据就长这样，扫描器必须抓得住，否则下面全绿是空转。
  const LEGACY_SHAPES = [
    'body.result === undefined',
    'result.done !== true',
    'pendingLoginError(result)',
    'direct.result !== undefined && direct.result !== null ? direct.result : direct',
  ]
  // 判据本体（`kits/inline-auth.ts`）里对应的写法：只有那三个函数该有。
  const CORE_SHAPES = [
    'body.result === undefined',
    'result.done !== true',
    'pendingLoginError(result)',
  ]
  const scanner = (source: string, shape: string): number => source.split(shape).length - 1
  for (const shape of LEGACY_SHAPES) {
    assert.equal(scanner('x\n' + shape + '\n', shape), 1, '扫描器必须认得出旧形状：' + shape)
  }

  // 判据本体在 `kits/inline-auth.ts`：每种形状**恰好一次**（就是那一份实现）。
  // 多于一次说明有人在同一个文件里又抄了一份。
  for (const shape of CORE_SHAPES) {
    assert.equal(
      scanner(sources['kits/inline-auth.ts'], shape),
      1,
      'kits/inline-auth.ts 里该形状应当恰好出现一次（判据本体）：' + shape,
    )
  }
  // 三个消费方一处都不许有。
  for (const name of [
    'settings/settings-screen.ts',
    'session/session-panel.ts',
    'composer/composer-entry.ts',
  ] as const) {
    for (const shape of LEGACY_SHAPES) {
      assert.equal(
        scanner(sources[name], shape),
        0,
        name + ' 里还有手写的登录判据：' + shape + '——那是第二份「这次回执算不算失败」',
      )
    }
  }

  // 条数钉住：四个判据函数各只声明一次。
  const auth = sources['kits/inline-auth.ts']
  for (const name of ['readLoginPoll', 'readLoginStart', 'readLoginDirect', 'loginResultOf']) {
    assert.equal(
      auth.split('function ' + name + '(').length - 1,
      1,
      name + ' 只许在 kits/inline-auth.ts 里声明一次',
    )
  }
  // 两个消费方都必须真的走判据，而不是各自判完再调。
  assert.ok(sources['hooks/settings-login.ts'].includes('readLoginPoll(body)'))
  assert.ok(sources['hooks/settings-login.ts'].includes('readLoginStart(body,'))
  assert.ok(sources['hooks/settings-login.ts'].includes('readLoginDirect(direct)'))
  assert.ok(auth.includes('readLoginPoll(body)'))

  // 分流判据也只有一份：登录发起处必须用 providerById()，而不是自己 for 循环扫
  // 列表——两份扫描器迟早会对「id 相同但大小写不同」这类边界给出不同答案。
  assert.equal(
    (sources['settings/settings-screen.ts'] + '\n' + sources['hooks/settings-login.ts']).split(
      'scan < list.items.length',
    ).length - 1,
    0,
    '登录发起不该再自己扫 provider 列表：providerById() 已是唯一实现',
  )
  assert.ok(
    sources['hooks/settings-login.ts'].includes(
      "typeof props.readListItems === 'function' ? props.readListItems() : []",
    ),
  )
})
