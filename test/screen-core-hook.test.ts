import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createDocument, createHarness, loadClientModule, type Harness } from './ui-harness.ts'

/**
 * `useScreenCore` 的用例：两屏（`SessionPanel` / `ComposerEntry`）共用的
 * 「骨架 state 段」hook。
 *
 * 抽之前四组样板 state（停用表 / 忙标志 / 提示条 / 重取计数）+ 二次确认框 +
 * 自动激活 ref + 提示条作用域在两个屏体内逐字重复（find-dups 报 12 行极大块）。
 * 这里钉住装配层的判据：
 *
 *   1. 四组 state 与确认框 / ref 归 hook 持有，返回面一次给全；
 *   2. `noticeScope` / `searchDebounce` 引用稳定（跨帧同一引用）——它们是
 *      `useMarketActions` 的注入项，每帧新建会让 kit 的 deps 断言失真；
 *   3. `showNotice` 写进去的提示能从 `notice` 读回来（noticeScope 链路通）；
 *   4. `loadingMore` 开关：true 才返回翻页 state 与搜索防抖，false 返回 null
 *      （胶囊的这两样来自 `useComposerMarket`，不能 second-wire）；
 *   5. 反向控制：三个屏的源码不许再内联这套样板。
 */

interface ScreenCoreValue {
  disabledConnectors: string[]
  setDisabledConnectors: unknown
  busy: string | null
  setBusy: unknown
  notice: unknown
  setNotice: unknown
  tick: number
  setTick: (updater: number | ((previous: number) => number)) => void
  loadingMore: boolean | null
  setLoadingMore: ((next: boolean) => void) | null
  searchDebounce: unknown
  confirmRequest: unknown
  setConfirm: unknown
  autoActivatedRef?: unknown
  noticeScope: { show: (text: string, kind?: string) => unknown }
  providers: Record<string, unknown>
  setProviders: unknown
  panel: Record<string, unknown>
  setPanel: unknown
}

async function bootCore(options?: Record<string, unknown>): Promise<{
  harness: Harness
  render: () => Promise<ScreenCoreValue>
  seen: ScreenCoreValue[]
  bump: () => void
}> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const useScreenCore = loaded.exports.__internals.useScreenCore
  assert.equal(typeof useScreenCore, 'function', 'useScreenCore 应该被导出到 __internals')
  const hookFn = useScreenCore as (opts?: Record<string, unknown>) => ScreenCoreValue
  const seen: ScreenCoreValue[] = []
  let bumpFn: (() => void) | null = null

  function Probe(): unknown {
    const core = hookFn(options)
    // bump 是求值快照（mount 前执行时是 null），包一层函数再返回。
    bumpFn = () => {
      core.setTick((previous) => previous + 1)
    }
    seen.push(core)
    return harness.React.createElement('span', null, 'probe')
  }

  async function render(): Promise<ScreenCoreValue> {
    harness.mount(harness.React.createElement(Probe, null))
    await harness.flush(4)
    const latest = seen[seen.length - 1]
    assert.notEqual(latest, undefined)
    return latest as ScreenCoreValue
  }

  return {
    harness,
    render,
    seen,
    bump: () => {
      if (bumpFn !== null) bumpFn()
    },
  }
}

test('骨架 state 归 hook 持有，返回面一次给全', async () => {
  const ui = await bootCore()
  const core = await ui.render()
  assert.equal(Array.isArray(core.disabledConnectors), true, '停用表初始空数组')
  assert.equal(typeof core.setDisabledConnectors, 'function')
  assert.equal(core.busy, null)
  assert.equal(typeof core.setBusy, 'function')
  assert.equal(core.notice, null)
  assert.equal(typeof core.setNotice, 'function')
  assert.equal(core.tick, 0)
  assert.equal(typeof core.setTick, 'function')
  assert.equal(core.confirmRequest, null)
  assert.equal(typeof core.setConfirm, 'function')
  // 第十八刀起 autoActivatedRef 不再在返回面：它归 useProviderLoaders 持有
  // （连同换会话重置 effect），骨架段不再需要它。
  assert.equal(core.autoActivatedRef, undefined)
  assert.equal(typeof core.noticeScope.show, 'function')
  // 第十九刀起 providers 集合与 panel 信封也归 hook：初始形状必须与两屏
  // 抽之前的内联字面量逐字一致（`phase: 'loading'` 区分「还没取 / 取到了 /
  // 取失败」，panel 的 `data` 只在 ready 时有值）。
  assert.deepEqual(core.providers, {
    phase: 'loading',
    items: [],
    activeProviders: [],
    message: null,
  })
  assert.equal(typeof core.setProviders, 'function')
  assert.deepEqual(core.panel, { phase: 'loading', data: null, message: null })
  assert.equal(typeof core.setPanel, 'function')
})

test('noticeScope 与 searchDebounce 跨帧引用稳定，showNotice 链路通', async () => {
  const ui = await bootCore({ loadingMore: true })
  const first = await ui.render()
  const scopeOne = first.noticeScope
  const debounceOne = first.searchDebounce
  ui.bump()
  await ui.harness.flush(4)
  const second = ui.seen[ui.seen.length - 1]
  assert.notEqual(second, undefined)
  assert.equal(
    second?.noticeScope,
    scopeOne,
    'noticeScope 必须 useMemo 引用稳定（useMarketActions 的注入项）',
  )
  assert.equal(second?.searchDebounce, debounceOne, 'searchDebounce 必须 useMemo 引用稳定')
  assert.equal(second?.tick, 1, 'setTick 之后的重渲染能读到新值')
  // showNotice → notice 读回（noticeScope 链路通）
  second?.noticeScope.show('一条提示')
  await ui.harness.flush(4)
  const third = ui.seen[ui.seen.length - 1]
  assert.notEqual(third?.notice, null, 'show 之后 notice 必须有值')
})

test('loadingMore 开关：false 返回 null 不二次接线，true 才给翻页 state', async () => {
  const off = await bootCore()
  const coreOff = await off.render()
  assert.equal(coreOff.loadingMore, null, '胶囊的翻页来自 useComposerMarket，hook 返回 null')
  assert.equal(coreOff.setLoadingMore, null)

  const on = await bootCore({ loadingMore: true })
  const coreOn = await on.render()
  assert.equal(coreOn.loadingMore, false, '屏 A 翻页初始 false')
  assert.equal(typeof coreOn.setLoadingMore, 'function')
  coreOn.setLoadingMore?.(true)
  await on.harness.flush(4)
  const coreOn2 = on.seen[on.seen.length - 1]
  assert.equal(coreOn2?.loadingMore, true, 'setLoadingMore 之后重渲染能读到 true')
})

test('反向控制：三个屏的源码不许再内联骨架样板', () => {
  const legacyShapes = [
    'disabledPair = React.useState',
    'busyPair = React.useState',
    'noticePair = React.useState',
    'tickPair = React.useState',
    'confirmPair = React.useState',
    'openNoticeScope(setNotice)',
    // 第十九刀：providers 集合与 panel 信封收进 useScreenCore，两屏不许再内联。
    'providersPair = React.useState',
    'panelPair = React.useState',
  ]
  // 第二十刀起设置页也走 useScreenCore（notice 三件套归 hook），
  // 所以骨架样板的禁令同样覆盖 settings-screen.ts。
  for (const file of [
    'src/client/settings/settings-screen.ts',
    'src/client/session/session-panel.ts',
    'src/client/composer/composer-entry.ts',
  ]) {
    const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    for (const shape of legacyShapes) {
      assert.equal(source.includes(shape), false, file + ' 不许再内联骨架样板：' + shape)
    }
    assert.equal(source.includes('useScreenCore('), true, file + ' 必须接线 useScreenCore')
  }
  // providers / panel 解构正向只对两屏（设置页没有这两个 state）。
  for (const file of [
    'src/client/session/session-panel.ts',
    'src/client/composer/composer-entry.ts',
  ]) {
    const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    // 两条正向：新形状必须从 core 解构（而不是只删了 state 没接线）。
    assert.equal(
      source.includes('const providers = core.providers'),
      true,
      file + ' 必须从 core 解构 providers',
    )
    assert.equal(
      source.includes('const setPanel = core.setPanel'),
      true,
      file + ' 必须从 core 解构 setPanel',
    )
  }
})
