import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 定时器作用域：卸载一个屏不许停掉另一个屏正在跑的轮询。
 *
 * 这是一个**真实缺陷**的守护用例。此前 `timers` 是模块级共享表，设置页的卸载
 * cleanup 遍历全表 `Object.keys(timers)` 逐个 `stopTimer`，于是用户扫完码、切到
 * 设置页再返回时，胶囊那边的登录/授权轮询已经被停掉——界面看不出任何异常，
 * 只是永远等不到结果。
 *
 * 判据分两层，缺一条就会空转：
 *   1. 反向控制：A 作用域 `stopAll()` 之后，B 作用域登记的定时器**必须还活着**。
 *   2. 正向：同一作用域 `stopAll()` 确实把自己的定时器全停掉，`stop(suffix)` 只停
 *      指名的那个。
 * 最后一条把两屏真实用到的三个前缀一起放进来，直接断言「设置页卸载」这个动作
 * 不波及另外两个。
 */

interface TimerScope {
  start: (suffix: string, fn: () => void, intervalMs: number) => void
  stop: (suffix: string) => void
  stopAll: () => void
  markDriven: (loginId: string, suffix: string) => void
  releaseDriven: (loginId: string) => void
  isDriven: (loginId: string) => boolean
}

type OpenTimerScopeFn = (prefix: string) => TimerScope

/** 从产物里取 `openTimerScope`：它住在 `src/client/core/scopes.ts`，由 `src/client/index.ts` 暴露。 */
async function loadScope(): Promise<OpenTimerScopeFn> {
  const harness = createHarness()
  const doc = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = doc
  const loaded = await loadClientModule(harness, { document: doc, window: {} })
  const openTimerScope = loaded.exports.__internals.openTimerScope
  assert.equal(typeof openTimerScope, 'function', 'openTimerScope 应该被导出到 __internals')
  return openTimerScope as OpenTimerScopeFn
}

interface FakeClock {
  alive: (fn: () => void) => boolean
}

interface FakeHandle {
  fn: () => void
  cleared: boolean
}

/**
 * 让定时器可观测：作用域内部用的是 `setInterval` / `clearInterval`。
 *
 * 按**回调身份**追踪而不是按 key：`openTimerScope.start()` 对外只回 key、不回句柄，
 * 用例拿不到 handle，但每个注册点都会传一个独立回调，用它当身份最直接。
 * 跑完立刻还原全局，用例自身不真的排定时器，不给测试进程留句柄。
 */
async function withFakeClock<T>(body: (clock: FakeClock) => T | Promise<T>): Promise<T> {
  const realInterval = globalThis.setInterval
  const realClear = globalThis.clearInterval
  const handles = new Map<() => void, FakeHandle>()
  globalThis.setInterval = ((fn: () => void) => {
    const handle: FakeHandle = { fn: fn, cleared: false }
    handles.set(fn, handle)
    return handle
  }) as unknown as typeof setInterval
  globalThis.clearInterval = ((handle: unknown) => {
    if (handle !== null && typeof handle === 'object' && 'cleared' in handle) {
      ;(handle as FakeHandle).cleared = true
    }
  }) as unknown as typeof clearInterval
  try {
    return await body({
      /** 这个回调此刻还挂着定时器吗。 */
      alive: (fn) => {
        const handle = handles.get(fn)
        return handle !== undefined && handle.cleared === false
      },
    })
  } finally {
    globalThis.setInterval = realInterval
    globalThis.clearInterval = realClear
  }
}

test('一个作用域的 stopAll 停不掉别的作用域：设置页卸载不该掐掉胶囊的轮询（反向控制）', async () => {
  const openTimerScope = await loadScope()
  await withFakeClock((clock) => {
    const settings = openTimerScope('login:')
    const composer = openTimerScope('inline-pop:')

    const settingsPoll = () => {}
    const composerLogin = () => {}
    const composerAuth = () => {}

    settings.start('workbuddy', settingsPoll, 1500)
    composer.start('inline-auth:workbuddy', composerLogin, 1500)
    composer.start('connector-auth:workbuddy/qq-mail', composerAuth, 5000)

    // 反向控制：设置页卸载（stopAll）之后，胶囊的两只定时器都必须还在。
    settings.stopAll()
    assert.equal(clock.alive(settingsPoll), false, '设置页自己的定时器应该被停掉')
    assert.equal(clock.alive(composerLogin), true, '胶囊的登录轮询不该被设置页的 stopAll 停掉')
    assert.equal(clock.alive(composerAuth), true, '胶囊的授权轮询不该被设置页的 stopAll 停掉')

    // 正向：胶囊自己的 stopAll 才停得掉它们。
    composer.stopAll()
    assert.equal(clock.alive(composerLogin), false)
    assert.equal(clock.alive(composerAuth), false)
  })
})

test('stop 只停指名的那个键，同作用域里别的键不受影响', async () => {
  const openTimerScope = await loadScope()
  await withFakeClock((clock) => {
    const panel = openTimerScope('inline-panel:')
    const workbuddyPoll = () => {}
    const doubaoPoll = () => {}
    panel.start('inline-auth:workbuddy', workbuddyPoll, 1500)
    panel.start('inline-auth:doubao', doubaoPoll, 1500)

    panel.stop('inline-auth:workbuddy')
    assert.equal(clock.alive(workbuddyPoll), false)
    assert.equal(clock.alive(doubaoPoll), true, '同作用域里另一个来源的轮询要留着')

    panel.stopAll()
    assert.equal(clock.alive(doubaoPoll), false)
  })
})

test('三个真实前缀互不干扰：设置页 / 面板 / 胶囊各停各的', async () => {
  const openTimerScope = await loadScope()
  await withFakeClock((clock) => {
    const settings = openTimerScope('login:')
    const panel = openTimerScope('inline-panel:')
    const composer = openTimerScope('inline-pop:')

    const settingsPoll = () => {}
    const panelPoll = () => {}
    const composerPoll = () => {}
    settings.start('workbuddy', settingsPoll, 1500)
    panel.start('inline-auth:workbuddy', panelPoll, 1500)
    composer.start('inline-auth:workbuddy', composerPoll, 1500)

    settings.stopAll()
    assert.equal(clock.alive(settingsPoll), false, '设置页自己的定时器要停掉')
    assert.equal(clock.alive(panelPoll), true, '面板的轮询不该被波及')
    assert.equal(clock.alive(composerPoll), true, '胶囊的轮询不该被波及')

    panel.stopAll()
    assert.equal(clock.alive(panelPoll), false)
    assert.equal(clock.alive(composerPoll), true, '面板卸载同样不该波及胶囊')

    composer.stopAll()
    assert.equal(clock.alive(composerPoll), false)
  })
})

test('markDriven / isDriven 用作用域下的真实键判断「有人在轮询」', async () => {
  const openTimerScope = await loadScope()
  await withFakeClock(() => {
    const panel = openTimerScope('inline-panel:')
    assert.equal(panel.isDriven('login-1'), false, '没登记过就是没人驱动')

    panel.start('inline-auth:workbuddy', () => {}, 1500)
    panel.markDriven('login-1', 'inline-auth:workbuddy')
    assert.equal(panel.isDriven('login-1'), true, '登记 + 定时器还活着才算被驱动')

    // 反向控制：定时器被停掉之后，登记本身不该让 isDriven 继续返回 true，
    // 否则重挂后的恢复 effect 会以为「已经有人在轮询」而不再续上，用户扫码
    // 成功却永远等不到结果。
    panel.stopAll()
    assert.equal(panel.isDriven('login-1'), false, '定时器停了，驱动标记也要失效')

    panel.releaseDriven('login-1')
    assert.equal(panel.isDriven('login-1'), false)
  })
})
