import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * `connectorActionPlan()` 给的是**描述**（`{tag, actions:[{key,kind,label,busyLabel,data,disabled}]}`），
 * 把它摆成 `button` 节点的那段组装曾经写在两个渲染器里，而这两份已经分叉：
 *
 *   - 设置页 `ConnectorBlock` 只认三个 `data`（connect-connector / authorize-connector / revoke），
 *     会话面板 `RowActions` 认五个（多 toggle-connector / disconnect-connector）。
 *   - `aria-pressed` 只有会话面板挂。
 *   - `busyLabel` 只有会话面板用，设置页永远显示 `label`。
 *   - `onClick` 包一层传实参只在设置页有。
 *
 * 后果不是「现在按钮少一个」（scope 恰好让两边都不缺），而是「以后加一个 data，另一边
 * 会 `continue` 静默丢按钮、一个字都不说」。所以判据收敛到 `connectorActionButtons()`
 * （`src/client/components/primitives.ts`），并让缺 handler **不静默**：返回 `{nodes, missing}`。
 */

interface PlanAction {
  key: string
  kind: string
  label: string
  busyLabel?: string
  data: string
  disabled: boolean
}

interface PlanTag {
  kind: string
  text: string
  title: string
}

interface ActionPlan {
  tag: PlanTag
  actions: PlanAction[]
  reason: string | null
}

interface PlanTarget {
  id: string
  providerId?: string
}

interface ButtonsOptions {
  target: PlanTarget
  rowId: string
  keyOf: (target: PlanTarget) => string
  handlers: Record<string, ((target: PlanTarget) => void) | undefined>
  busy?: boolean
  sessionDisabled?: boolean
}

interface BuiltNode {
  props: Record<string, unknown>
}

interface ButtonsResult {
  nodes: BuiltNode[]
  missing: string[]
}

interface StateTagElement {
  props: Record<string, unknown>
}

interface ActionKitInternals {
  connectorActionButtons: (
    plan: Pick<ActionPlan, 'actions'>,
    options?: ButtonsOptions | null,
  ) => ButtonsResult
  connectorStateTag: (plan: Pick<ActionPlan, 'tag'>) => StateTagElement
  connectorActionPlan: unknown
}

async function loadKit(): Promise<ActionKitInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const internals = loaded.exports.__internals as unknown as ActionKitInternals
  assert.equal(
    typeof internals.connectorActionButtons,
    'function',
    'connectorActionButtons 应该被导出',
  )
  assert.equal(typeof internals.connectorStateTag, 'function', 'connectorStateTag 应该被导出')
  assert.equal(typeof internals.connectorActionPlan, 'function', 'connectorActionPlan 应该被导出')
  return internals
}

/** 一份只有按钮、不碰 DOM 的最小 plan 形状（真实 plan 由 connectorActionPlan 产出）。 */
function planOf(actions: PlanAction[], tag?: PlanTag): ActionPlan {
  return {
    tag: tag === undefined ? { kind: 'ok', text: '已连接', title: '' } : tag,
    actions: actions,
    reason: null,
  }
}

function actionOf(data: string, extra?: Partial<PlanAction>): PlanAction {
  return Object.assign(
    {
      key: data,
      kind: 'primary',
      label: '连接',
      busyLabel: '连接中…',
      data: data,
      disabled: false,
    },
    extra === undefined ? {} : extra,
  )
}

test('每个 data 都拼出对应的 data-* 属性，键值分「裸 id」与「providerId:id」两种', async () => {
  const kit = await loadKit()
  const plan = planOf([actionOf('toggle-connector'), actionOf('disconnect-connector')])
  const built = kit.connectorActionButtons(plan, {
    target: { id: 'notion', providerId: 'workbuddy' },
    rowId: 'notion',
    keyOf: function (row) {
      return (row.providerId ?? '') + ':' + row.id
    },
    handlers: { 'toggle-connector': function () {}, 'disconnect-connector': function () {} },
  })
  assert.equal(built.nodes.length, 2)
  assert.equal(built.missing.length, 0)
  // 停用开关是「一行一个开关」，两屏的 e2e 用同一个选择器驱动，所以用裸 id。
  assert.equal(built.nodes[0]?.props['data-toggle-connector'], 'notion')
  // 其余动作按 providerId:id 定位，与设置页保持同一套键值。
  assert.equal(built.nodes[1]?.props['data-disconnect-connector'], 'workbuddy:notion')
})

test('缺 handler 不静默：跳过并把 data 报进 missing，已有的照常渲染', async () => {
  const kit = await loadKit()
  const plan = planOf([
    actionOf('connect-connector'),
    actionOf('toggle-connector'),
    actionOf('revoke'),
  ])
  // 反向控制：先证明这套判据抓得住——只给一个 handler 时必须报出另外两个。
  const built = kit.connectorActionButtons(plan, {
    target: { id: 'notion', providerId: 'workbuddy' },
    rowId: 'notion',
    keyOf: function () {
      return 'workbuddy:notion'
    },
    handlers: { 'connect-connector': function () {} },
  })
  assert.equal(built.nodes.length, 1, '只有给了 handler 的那个能渲染')
  assert.deepEqual(built.missing, ['toggle-connector', 'revoke'], '缺的两个必须逐个报出来')
  // handler 传了但不是函数（两屏的 props 都可能漏传成 undefined）也算缺，不能当回调挂上去。
  const sloppy = kit.connectorActionButtons(planOf([actionOf('revoke')]), {
    target: { id: 'notion', providerId: 'workbuddy' },
    rowId: 'notion',
    keyOf: function () {
      return 'workbuddy:notion'
    },
    handlers: { revoke: undefined },
  })
  assert.equal(sloppy.nodes.length, 0)
  assert.deepEqual(sloppy.missing, ['revoke'])
})

test('onClick 一律包一层并把 target 传进去 —— 两屏两种 handler 签名都能用', async () => {
  const kit = await loadKit()
  const seen: Array<[string, string]> = []
  // 设置页形态：handler 需要实参（它要 item）。
  const needsArg = kit.connectorActionButtons(planOf([actionOf('connect-connector')]), {
    target: { id: 'notion' },
    rowId: 'notion',
    keyOf: function () {
      return 'workbuddy:notion'
    },
    handlers: {
      'connect-connector': function (row) {
        seen.push(['needsArg', row.id])
      },
    },
  })
  const needsArgClick = needsArg.nodes[0]?.props.onClick
  assert.equal(typeof needsArgClick, 'function', '按钮必须挂上 onClick')
  if (typeof needsArgClick === 'function') needsArgClick()
  // 会话面板形态：handler 已经闭包住 row，收到实参也照样能用。
  const ignoresArg = kit.connectorActionButtons(planOf([actionOf('connect-connector')]), {
    target: { id: 'figma' },
    rowId: 'figma',
    keyOf: function () {
      return 'workbuddy:figma'
    },
    handlers: {
      'connect-connector': function (row) {
        seen.push(['ignoresArg', row.id])
      },
    },
  })
  const ignoresArgClick = ignoresArg.nodes[0]?.props.onClick
  assert.equal(typeof ignoresArgClick, 'function', '按钮必须挂上 onClick')
  if (typeof ignoresArgClick === 'function') ignoresArgClick()
  assert.deepEqual(seen, [
    ['needsArg', 'notion'],
    ['ignoresArg', 'figma'],
  ])
})

test('busy 时显示 busyLabel，不 busy 时显示 label —— 此前只有一屏用 busyLabel', async () => {
  const kit = await loadKit()
  const plan = planOf([actionOf('authorize-connector', { label: '授权', busyLabel: '授权中…' })])
  const idle = kit.connectorActionButtons(plan, {
    target: { id: 'notion' },
    rowId: 'notion',
    keyOf: function () {
      return 'workbuddy:notion'
    },
    busy: false,
    handlers: { 'authorize-connector': function () {} },
  })
  const busy = kit.connectorActionButtons(plan, {
    target: { id: 'notion' },
    rowId: 'notion',
    keyOf: function () {
      return 'workbuddy:notion'
    },
    busy: true,
    handlers: { 'authorize-connector': function () {} },
  })
  assert.equal(idle.nodes[0]?.props.children, '授权')
  assert.equal(busy.nodes[0]?.props.children, '授权中…')
})

test('aria-pressed 只挂在停用开关上，方向是「按下 = 已启用」', async () => {
  const kit = await loadKit()
  const plan = planOf([actionOf('toggle-connector'), actionOf('revoke')])
  const handler = function () {}
  const on = kit.connectorActionButtons(plan, {
    target: { id: 'notion', providerId: 'workbuddy' },
    rowId: 'notion',
    keyOf: function () {
      return 'workbuddy:notion'
    },
    sessionDisabled: false,
    handlers: { 'toggle-connector': handler, revoke: handler },
  })
  assert.equal(on.nodes[0]?.props['aria-pressed'], 'true', '已启用 = 按下')
  assert.equal(
    on.nodes[1]?.props['aria-pressed'],
    undefined,
    '其它动作不是开关，不该有 aria-pressed',
  )

  const off = kit.connectorActionButtons(plan, {
    target: { id: 'notion', providerId: 'workbuddy' },
    rowId: 'notion',
    keyOf: function () {
      return 'workbuddy:notion'
    },
    sessionDisabled: true,
    handlers: { 'toggle-connector': handler, revoke: handler },
  })
  assert.equal(off.nodes[0]?.props['aria-pressed'], 'false', '本会话停用 = 未按下')
})

test('disabled 透到 disabled 与 aria-disabled 两处，kind 决定按钮配色', async () => {
  const kit = await loadKit()
  const plan = planOf([
    actionOf('connect-connector', { disabled: true }),
    actionOf('revoke', { kind: 'danger' }),
    actionOf('authorize-connector', { kind: 'ghost' }),
  ])
  const handler = function () {}
  const built = kit.connectorActionButtons(plan, {
    target: { id: 'notion', providerId: 'workbuddy' },
    rowId: 'notion',
    keyOf: function () {
      return 'workbuddy:notion'
    },
    handlers: {
      'connect-connector': handler,
      revoke: handler,
      'authorize-connector': handler,
    },
  })
  assert.equal(built.nodes[0]?.props.disabled, true)
  assert.equal(built.nodes[0]?.props['aria-disabled'], 'true')
  assert.equal(built.nodes[1]?.props.disabled, false)
  assert.equal(built.nodes[1]?.props['aria-disabled'], 'false')
  assert.equal(built.nodes[0]?.props.className, 'bz-btn bz-btn--sm bz-btn--primary')
  assert.equal(built.nodes[1]?.props.className, 'bz-btn bz-btn--sm bz-btn--danger')
  assert.equal(built.nodes[2]?.props.className, 'bz-btn bz-btn--sm', 'ghost 不带修饰类')
})

test('状态标签：kind 与 title 原样透传，只有 loading 才让 Tag 挂 aria-busy', async () => {
  const kit = await loadKit()
  // connectorStateTag 返回的是 `Tag` 元素的描述（h(Tag, {...})），属性要经 Tag 才落到 span 上。
  // 这里断言「交给 Tag 的东西」——Tag 自己的 aria-busy/role 由 test/a11y-semantics 守。
  const loading = kit.connectorStateTag({
    tag: { kind: 'loading', text: '授权中', title: '等待上游回调' },
  })
  assert.equal(loading.props.kind, 'loading')
  assert.equal(loading.props.busy, true, 'loading 态要让 Tag 挂 aria-busy')
  assert.equal(loading.props.title, '等待上游回调', 'title 曾经被 Tag 静默丢掉，鼠标悬停看不到原因')
  assert.equal(loading.props.children, '授权中')

  const ok = kit.connectorStateTag({ tag: { kind: 'ok', text: '已连接', title: '' } })
  assert.equal(ok.props.busy, false, '非 loading 态不许挂 aria-busy')
  assert.equal(ok.props.title, '', '空 title 交给 Tag 自己判空，不在这里二次处理')
})

test('两个渲染器都只走这一处组装，没有第二份 data → handler 表（含反向控制）', async () => {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
  const blocks = readFileSync(
    path.join(root, 'src', 'client', 'settings', 'provider-blocks.ts'),
    'utf8',
  )
  const market = readFileSync(
    path.join(root, 'src', 'client', 'components', 'market-row.ts'),
    'utf8',
  )
  // 反向控制：抽之前那两份的判据就是「逐个 data 比字符串」，拿旧形态反证扫描器抓得住。
  const OLD = "if (action.data === 'connect-connector') handler = props.onConnect"
  assert.equal(OLD.split("action.data === '").length - 1, 1)
  // 新源码里调用可能带泛型实参（`connectorActionButtons<MarketRowItem>(plan, {`），按正则计数。
  const callPattern = /connectorActionButtons(?:<[^>]*>)?\(plan, \{/g
  for (const entry of [
    ['settings/provider-blocks.ts', blocks],
    ['components/market-row.ts', market],
  ] as const) {
    const name = entry[0]
    const source = entry[1]
    assert.equal(
      (source.match(callPattern) ?? []).length,
      1,
      name + ' 应当只调用一次 connectorActionButtons',
    )
    assert.equal(
      source.split("action.data === '").length - 1,
      0,
      name + ' 不该再逐 data 比字符串 —— 那是第二份 handler 表',
    )
    assert.equal(source.split('actions.push(h(').length - 1, 0, name + ' 不该再自己拼 button')
  }
})
