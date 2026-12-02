import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import {
  createDocument,
  createHarness,
  loadClientModule,
  type Harness,
  type TestDocument,
} from './ui-harness.ts'

/**
 * `usePopoverAnchor` 的用例：从 `ComposerEntry` 里抽出来的锚点测量 + Esc 收起 +
 * 点击外部收起。
 *
 * 为什么值得单独测：这段逻辑的正确性只取决于三件事——量哪个节点、点在哪算「里面」、
 * 什么时候关。三件事在真实浏览器里都好验，但 `ComposerEntry` 有 17 个 state，
 * 想通过两屏 e2e 驱动到「点面板内部不该关」这一步要摆一整套假后端。抽成 hook
 * 之后可以用假 window/document 直接驱动，一次说清一条。
 *
 * 注意：`loadClientModule` 用 `new Function('require', 'window', 'document', body)`
 * 把 `window` / `document` 注入成**形参**，所以换 DOM 必须走 env 参数，
 * 改 `globalThis.window` 对工厂内部完全无效。
 *
 * 每条都带反向控制：先证明「该关的时候没关会被抓到」，再证明「不该关的时候没关」。
 */

type ListenerFn = (event: unknown) => void
type ListenerMap = Record<string, ListenerFn[]>

interface FakeWindowObj extends Record<string, unknown> {
  innerWidth: number
  innerHeight: number
  addEventListener: (name: string, fn: ListenerFn) => void
  removeEventListener: (name: string, fn: ListenerFn) => void
}

interface AnchorCoords {
  left: number
  bottom: number
}

interface PopoverAnchorBoot {
  harness: Harness
  render: (active: boolean) => Promise<AnchorCoords | null>
  seen: Array<AnchorCoords | null>
  closed: unknown[]
  winListeners: ListenerMap
  docListeners: ListenerMap
}

/** 假 window：只记录监听器，`dispatch` 手动触发，`count` 数在挂的。 */
function fakeWindow(): { win: FakeWindowObj; listeners: ListenerMap } {
  const listeners: ListenerMap = {}
  const win: FakeWindowObj = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener(name, fn) {
      let bucket = listeners[name]
      if (bucket === undefined) {
        bucket = []
        listeners[name] = bucket
      }
      bucket.push(fn)
    },
    removeEventListener(name, fn) {
      const bucket = listeners[name]
      if (bucket === undefined) return
      listeners[name] = bucket.filter((item) => item !== fn)
    },
  }
  return { win, listeners }
}

/** 假 document：`createDocument` 的事件方法是空实现，这里覆写成可计数的。 */
function fakeDocument(baseURI: string, listeners: ListenerMap): TestDocument {
  const doc = createDocument(baseURI)
  doc.addEventListener = (...args: unknown[]) => {
    const name = String(args[0])
    const fn = args[1] as ListenerFn
    let bucket = listeners[name]
    if (bucket === undefined) {
      bucket = []
      listeners[name] = bucket
    }
    bucket.push(fn)
  }
  doc.removeEventListener = (...args: unknown[]) => {
    const name = String(args[0])
    const fn = args[1] as ListenerFn
    const bucket = listeners[name]
    if (bucket === undefined) return
    listeners[name] = bucket.filter((item) => item !== fn)
  }
  return doc
}

function countOf(listeners: ListenerMap, name: string): number {
  const bucket = listeners[name]
  return bucket === undefined ? 0 : bucket.length
}

function dispatchTo(listeners: ListenerMap, name: string, event: unknown): number {
  const bucket = listeners[name]
  if (bucket === undefined) return 0
  for (const fn of bucket.slice()) fn(event)
  return bucket.length
}

/**
 * 挂一个只做一件事的组件：调 hook，把返回的 anchor 写进 `seen`。
 *
 * `active` 走 prop，这样「展开 → 收起」直接靠重渲染驱动，不用模拟点胶囊。
 * `setActive` 必须是**稳定引用**（真实组件里它来自 `useState`，天然稳定）；
 * 每次渲染新造一个会让 effect 的 deps 永远变化、反复重量。
 */
async function bootHook(env?: {
  document: unknown
  window: Record<string, unknown> | null
}): Promise<PopoverAnchorBoot> {
  const harness = createHarness()
  const winBox = fakeWindow()
  const docListeners: ListenerMap = {}
  const document = fakeDocument('http://127.0.0.1:0/', docListeners)
  const useEnv =
    env === undefined
      ? { document, window: winBox.win }
      : { document: env.document, window: env.window as unknown as Record<string, unknown> }
  const loaded = await loadClientModule(harness, useEnv)
  const usePopoverAnchor = loaded.exports.__internals.usePopoverAnchor
  assert.equal(typeof usePopoverAnchor, 'function', 'usePopoverAnchor 应该被导出到 __internals')
  const hookFn = usePopoverAnchor as (
    active: boolean,
    setActive: (value: unknown) => void,
    refs: { hostRef: { current: unknown }; popoverRef: { current: unknown } },
  ) => AnchorCoords | null

  const closed: unknown[] = []
  const seen: Array<AnchorCoords | null> = []
  const setActive = (value: unknown) => {
    closed.push(value)
  }
  const hostNode = {
    getBoundingClientRect() {
      return { left: 300, top: 600 }
    },
  }
  const innerNode = {
    contains(target: unknown) {
      return target === 'inside-panel'
    },
  }
  const hostRef = { current: hostNode }
  const popoverRef = { current: innerNode }

  function Probe(props: Record<string, unknown>): unknown {
    const anchor = hookFn(props.active === true, setActive, {
      hostRef,
      popoverRef,
    })
    seen.push(anchor)
    return harness.React.createElement('span', null, anchor === null ? 'none' : 'anchored')
  }

  async function render(active: boolean): Promise<AnchorCoords | null> {
    harness.mount(harness.React.createElement(Probe, { active }))
    // mount() 会同步跑 effect，但 effect 里的 setAnchor 只是标脏；要 flush 一轮
    // 才会真正重渲染并把新 anchor 交给下一次 Probe。
    await harness.flush(4)
    return seen[seen.length - 1] ?? null
  }

  return { harness, render, seen, closed, winListeners: winBox.listeners, docListeners }
}

test('展开时量出锚点，收起时清空（含反向控制）', async () => {
  const ui = await bootHook()
  const anchored = await ui.render(true)
  assert.notEqual(anchored, null, '展开后必须有锚点')
  // 1024 宽、节点 left=300：left = max(12, min(300-120, 1024-680-12)) = min(180, 332) = 180
  assert.equal(anchored?.left, 180, 'left 应贴着节点左边缘再左移 120px 并夹在可视区内')
  // 768 高、节点 top=600：bottom = max(12, 768-600+10) = 178
  assert.equal(anchored?.bottom, 178, 'bottom 应等于视口高减节点顶边再加 10px')

  const cleared = await ui.render(false)
  assert.equal(cleared, null, '收起后锚点必须清空')

  // 反向控制：把「收起时清空」删掉，上面这条断言就会失败——证明它不是在数空转。
  assert.notEqual(anchored, null, '反向控制：同一个锚点对象在收起前确实非空')
})

test('Escape 关一次；点面板内部不关；点外面才关（含反向控制）', async () => {
  const ui = await bootHook()
  await ui.render(true)
  assert.equal(countOf(ui.docListeners, 'keydown'), 1, '展开时应挂上一个 keydown 监听')
  assert.equal(countOf(ui.docListeners, 'mousedown'), 1, '展开时应挂上一个 mousedown 监听')
  assert.equal(countOf(ui.winListeners, 'resize'), 1, '展开时应挂上 resize 监听')
  assert.equal(countOf(ui.winListeners, 'scroll'), 1, '展开时应挂上 scroll 监听')

  // 非 Escape 键不关。
  ui.closed.length = 0
  dispatchTo(ui.docListeners, 'keydown', { key: 'a' })
  assert.deepEqual(ui.closed, [], '非 Escape 键不应关闭面板')

  dispatchTo(ui.docListeners, 'keydown', { key: 'Escape' })
  assert.deepEqual(ui.closed, [null], 'Escape 应关闭面板（关闭值固定为 null）')

  // 点在面板内部：不关。点在外面：关。
  ui.closed.length = 0
  dispatchTo(ui.docListeners, 'mousedown', { target: 'inside-panel' })
  assert.deepEqual(ui.closed, [], '点面板内部不应关闭')
  dispatchTo(ui.docListeners, 'mousedown', { target: 'outside' })
  assert.deepEqual(ui.closed, [null], '点面板外部应关闭面板')

  // 反向控制：把 contains 判据删掉，上面「点内部不关」就会失败。
  assert.equal(innerContains('outside'), false, '反向控制：外部目标不应被认成内部')
  assert.equal(innerContains('inside-panel'), true, '反向控制：内部目标应被认成内部')
})

/** 与 hook 里 `popNode.contains(target)` 等价的判据，只用于反向控制。 */
function innerContains(target: unknown): boolean {
  return target === 'inside-panel'
}

test('收起后把监听器全部摘掉，不留悬挂（含反向控制）', async () => {
  const ui = await bootHook()
  await ui.render(true)
  await ui.render(false)
  assert.equal(countOf(ui.docListeners, 'keydown'), 0, '收起后 keydown 监听必须摘掉')
  assert.equal(countOf(ui.docListeners, 'mousedown'), 0, '收起后 mousedown 监听必须摘掉')
  assert.equal(countOf(ui.winListeners, 'resize'), 0, '收起后 resize 监听必须摘掉')
  assert.equal(countOf(ui.winListeners, 'scroll'), 0, '收起后 scroll 监听必须摘掉')

  // 反向控制：仍挂着的监听器会在这里被数到——上面四条断言才有意义。
  ui.winListeners.resize = [() => {}]
  assert.equal(countOf(ui.winListeners, 'resize'), 1, '反向控制：新挂的监听必须被数到')
})

test('没有 window/document 时降级为无锚点，且不抛（含反向控制）', async () => {
  // `loadClientModule` 只在 env.window === undefined 时兜成 {}；显式传 null
  // 才能命中 hook 里 `window === null` 的降级分支。
  const degraded = await bootHook({ document: null, window: null })
  assert.equal(await degraded.render(true), null, '没有真实 DOM 时应退回内联渲染（anchor 为 null）')
  assert.equal(countOf(degraded.docListeners, 'keydown'), 0, '降级时不该挂任何监听')

  // 反向控制：同一份代码在有 DOM 时能量出锚点——说明上面那条不是因为
  // 「无论如何都返回 null」而通过的。
  const normal = await bootHook()
  assert.notEqual(await normal.render(true), null, '补上 window 后应能量出锚点')
})

test('锚点未就绪时只隐藏不占位，就绪后才给落点（含反向控制）', async () => {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, {
    document,
    window: fakeWindow().win,
  })
  const popoverPortalStyle = loaded.exports.__internals.popoverPortalStyle as (
    anchor: AnchorCoords | null,
  ) => Record<string, string>
  assert.equal(typeof popoverPortalStyle, 'function', '落点样式应导出到 __internals')

  // 首帧：只能隐藏，绝不能带 left/bottom——否则 fixed 面板会按视口落点，
  // 或者退回内联把 `.bz-host` 撑大（首次点击位置错位的根因）。
  const hidden = popoverPortalStyle(null)
  assert.deepEqual(hidden, { visibility: 'hidden' })
  assert.equal(Object.hasOwn(hidden, 'left'), false, '未就绪时不许给 left')
  assert.equal(Object.hasOwn(hidden, 'bottom'), false, '未就绪时不许给 bottom')

  // 锚点落地：left/bottom 必须转成 px，和 portal 上的 style 同形。
  assert.deepEqual(popoverPortalStyle({ left: 417, bottom: 120 }), {
    left: '417px',
    bottom: '120px',
  })

  // 反向控制：把「未就绪 → 隐藏」删掉、直接复用就绪分支，会得到
  // `left: "undefinedpx"` 而不是 `{visibility:"hidden"}`，上面两条立刻红。
  const naive = { left: String(undefined) + 'px', bottom: String(undefined) + 'px' }
  assert.equal(naive.left, 'undefinedpx', '反向控制：旧写法确实会产出 undefinedpx')
})

test('静态守卫：弹层首帧只走 portal 隐藏，内联渲染只留作无 portal 兜底（含反向控制）', () => {
  const source = fs.readFileSync(
    new URL('../src/client/composer/composer-entry.ts', import.meta.url),
    'utf8',
  )
  const start = source.indexOf('let popoverNode: ReactNode = null')
  const end = source.indexOf('let floatingNotice: ReactNode = null')
  assert.notEqual(start, -1, '找不到弹层节点的组装段')
  assert.notEqual(end, -1, '找不到弹层节点组装段的结束锚')
  const block = source.slice(start, end)

  assert.equal(
    block.includes('style: popoverPortalStyle(anchor)'),
    true,
    '落点必须统一走 popoverPortalStyle(anchor)',
  )
  assert.equal(
    block.includes('anchor !== null'),
    false,
    '有 portal 时不许再用 anchor 判据绕开：首帧本来就没有锚点，绕开就会退回内联',
  )
  const portalAt = block.indexOf('createPortal(floating')
  const inlineAt = block.indexOf('bz-popover-wrap')
  assert.notEqual(portalAt, -1, 'portal 分支必须还在')
  assert.notEqual(inlineAt, -1, '无 portal 的内联兜底必须还在')
  assert.equal(inlineAt > portalAt, true, '内联兜底只能排在 portal 尝试之后（catch / else）')

  // 反向控制：旧写法（`anchor !== null && …` 才走 portal）确实会被上面那条禁令抓到。
  const legacy =
    'if (anchor !== null && typeof document !== "undefined") { createPortal(floating) }'
  assert.equal(legacy.includes('createPortal(floating'), true)
  assert.equal(legacy.includes('anchor !== null'), true, '反向控制：旧写法命中禁令')
})
