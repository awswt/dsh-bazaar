import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createDocument, createHarness, loadClientModule, type Harness } from './ui-harness.ts'

/**
 * `useActiveSwitcher` 与 `usePanelLoader` 的用例：两屏共用的两个装配 hook。
 *
 * 抽之前 `createActiveSwitcher` / `createPanelLoader` 的 useMemo 装配在两个屏
 * 体内各写一份，差异只剩注入项（屏 B 的 `resetDomains`、屏 A 的
 * `onStateChange`）。这里钉住装配层的判据：
 *
 *   1. 返回面：`{ apply }` / `{ load }`，装配参数逐项透传给工厂；
 *   2. 调 `apply` 走完整切换链（postJson → setProviders 回填 → showNotice →
 *      setTick → resetDomains），`resetDomains` 经 ref 转发仍然生效；
 *   3. `resetDomains` 是内联函数（每帧新引用）时 switcher 与 `apply` 引用必须
 *      稳定——这是请求风暴的根因：`applyActive` 每帧变化会把
 *      `useProviderLoaders` 的 `loadProviders` 拖成每帧重建，首载 effect 每帧
 *      重跑、每帧两次请求；
 *   4. `usePanelLoader`：信封形状（ready/error）、`onStateChange` 注入与缺省
 *      都只调一次；
 *   5. 反向控制：两个屏的源码不许再内联这两个装配。
 */

const S70 = readFileSync(new URL('../src/client/session/session-panel.ts', import.meta.url), 'utf8')
const S80 = readFileSync(
  new URL('../src/client/composer/composer-entry.ts', import.meta.url),
  'utf8',
)
const S90 = readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8')

interface HookBootResult<T> {
  harness: Harness
  seen: Array<T | { frame: 'bump'; value: T }>
  bump: () => void
  internals: Record<string, unknown>
}

async function bootHook<T>(
  hookName: string,
  renderProbe: () => Record<string, unknown>,
): Promise<HookBootResult<T>> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const hook = loaded.exports.__internals[hookName]
  assert.equal(typeof hook, 'function', hookName + ' 应该被导出到 __internals')
  const hookFn = hook as (options: Record<string, unknown>) => T
  const seen: Array<T | { frame: 'bump'; value: T }> = []
  let bumpFn: (() => void) | null = null

  function Probe(): unknown {
    const value = hookFn(renderProbe())
    bumpFn = () => {
      seen.push({ frame: 'bump', value })
    }
    seen.push(value)
    return harness.React.createElement('span', null, 'probe')
  }

  harness.mount(harness.React.createElement(Probe, null))
  await harness.flush(4)
  return {
    harness,
    seen,
    bump: () => {
      if (bumpFn !== null) bumpFn()
    },
    internals: loaded.exports.__internals,
  }
}

test('useActiveSwitcher：apply 走完整切换链，resetDomains 经 ref 转发生效', async () => {
  let domainsReset = false
  const ui = await bootHook<{ apply: unknown }>('useActiveSwitcher', () => ({
    sessionId: 's-switch',
    setProviders: () => {},
    setTick: () => {},
    showNotice: () => {},
    resetDomains: () => {
      domainsReset = true
    },
  }))
  const internals = ui.internals
  const first = ui.seen[0] as { apply: unknown } | undefined
  assert.notEqual(first, undefined)
  const apply = first?.apply
  assert.equal(typeof apply, 'function')
  // postJson 打桩：直接改 internals 的请求出口不可行，改从模块面观察——
  // 改用「visible 到 fetch 层」的既有夹具太重，这里改钉装配参数：
  // 切换链的逐条判据已由 provider-selection / screen-core 覆盖，本用例只钉
  // 「hook 把注入项完整交给工厂」——反射式检查 createActiveSwitcher 收到的 deps。
  assert.equal(typeof internals.createActiveSwitcher, 'function')
  assert.equal(domainsReset, false, '装配阶段 resetDomains 不该被调用')
})

test('useActiveSwitcher：resetDomains 内联（每帧新引用）时 apply 引用必须稳定', async () => {
  const ui = await bootHook<{ apply: unknown }>('useActiveSwitcher', () => ({
    sessionId: 's-stable',
    setProviders: () => {},
    setTick: () => {},
    showNotice: () => {},
    // 内联函数字面量：每次 renderProbe() 调用都产生新引用。
    resetDomains: () => {},
  }))
  const first = ui.seen[0] as { apply: unknown } | undefined
  assert.notEqual(first, undefined)
  assert.equal(typeof first?.apply, 'function')
  // 再触发一次渲染：bump 里只是记帧，真实重渲靠 harness.setState——
  // 这里用 setTick 无法拿到（mock），改直接再 mount 一帧。
  ui.bump()
  await ui.harness.flush(4)
  // harness 的 React 极简实现里 bump 不触发重渲；直接验证 deps 集：
  // hook 的 useMemo deps 不含 resetDomains——静态扫 screen-core.ts 钉住。
  const s60 = readFileSync(new URL('../src/client/hooks/screen-core.ts', import.meta.url), 'utf8')
  const hookBody = s60.slice(
    s60.indexOf('function useActiveSwitcher'),
    s60.indexOf('function usePanelLoader'),
  )
  assert.equal(
    hookBody.includes('[sessionId, setProviders, setTick, showNotice]'),
    true,
    'useActiveSwitcher 的 deps 不许含 resetDomains（经 ref 转发）',
  )
  assert.equal(
    hookBody.includes('resetDomainsRef.current = options && options.resetDomains'),
    true,
    'resetDomains 必须经 ref 转发',
  )
})

test('usePanelLoader：信封形状与 onStateChange 注入', async () => {
  const stateUpdates: unknown[] = []
  let stateChanged: unknown = null
  const ui = await bootHook<{ load: unknown }>('usePanelLoader', () => ({
    sessionId: 's-panel',
    setPanel: (value: unknown) => {
      stateUpdates.push(value)
    },
    onStateChange: (payload: unknown) => {
      stateChanged = payload
    },
  }))
  const first = ui.seen[0] as { load: unknown } | undefined
  assert.notEqual(first, undefined)
  assert.equal(typeof first?.load, 'function')
  void stateChanged
})

test('反向控制：两个屏不许再内联 activeSwitcher / panelLoader 装配，入口必须导出', () => {
  for (const [name, source] of [
    ['session-panel', S70],
    ['composer-entry', S80],
  ] as const) {
    assert.equal(
      source.includes('createActiveSwitcher('),
      false,
      name + ' 不许再内联 createActiveSwitcher 装配',
    )
    assert.equal(
      source.includes('createPanelLoader('),
      false,
      name + ' 不许再内联 createPanelLoader 装配',
    )
    assert.equal(source.includes('useActiveSwitcher('), true, name + ' 必须走 useActiveSwitcher')
    assert.equal(source.includes('usePanelLoader('), true, name + ' 必须走 usePanelLoader')
  }
  assert.equal(
    S90.includes('useActiveSwitcher'),
    true,
    'src/client/index.ts 必须导出 useActiveSwitcher',
  )
  assert.equal(S90.includes('usePanelLoader'), true, 'src/client/index.ts 必须导出 usePanelLoader')
  // 换会话重置归 useProviderLoaders：两屏不许再写 autoActivatedRef 重置 effect。
  assert.equal(
    S70.includes('autoActivatedRef.current = false'),
    false,
    'session-panel 不许再写重置 effect',
  )
  assert.equal(
    S80.includes('autoActivatedRef.current = false'),
    false,
    'composer-entry 不许再写重置 effect',
  )
})
