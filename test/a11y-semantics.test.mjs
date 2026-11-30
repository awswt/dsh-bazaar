/**
 * 无障碍语义：状态与必填必须能被读屏念出来，而不是只靠颜色或按钮文案。
 *
 * 为什么单独守：DESIGN.md 的 `## Components` 表逐行写了「视觉承载 / 程序承载」两列，
 * 但表本身不会执行。`aria-required`、`aria-pressed`、`aria-controls` 这类属性漏掉
 * 时界面「看起来没问题」——视觉侧文字还在，读屏侧什么都没有。这条用例把表里的
 * 程序承载列变成可判定的条件。
 *
 * 口径：只断言语义属性与指向关系（id 对得上、aria-controls 指向的节点存在），
 * 不断言样式类名——样式是实现细节，语义才是契约。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

/** 装一次 `lib/client.js`，返回假 React 的 harness 与 `__internals`。 */
async function boot() {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  globalThis.document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  return { harness, internals: loaded.exports.__internals }
}

/**
 * 会话面板要先把 `/providers` 取回来才渲染页签组，取数没回来时它走 loading 早退分支。
 * 这里给一个最小假后端：任何 GET 都回同一份「一家库已启用」的信封。
 */
function stubBackend() {
  const body = {
    ok: true,
    items: [{ id: 'workbuddy', displayName: 'WorkBuddy', enabled: true }],
    activeProviders: ['workbuddy'],
    defaultProvider: 'workbuddy',
    initialized: true,
    groups: [],
    experts: [],
    skills: [],
    connectors: [],
    total: 0,
    page: 1,
    hasMore: false,
  }
  const previous = globalThis.fetch
  globalThis.fetch = function stubFetch() {
    return Promise.resolve({
      ok: true,
      status: 200,
      json: function () {
        return Promise.resolve(body)
      },
      text: function () {
        return Promise.resolve(JSON.stringify(body))
      },
    })
  }
  return function restore() {
    globalThis.fetch = previous
  }
}

test('令牌输入框：required + aria-required + aria-describedby 指向真实存在的说明', async () => {
  const { harness, internals } = await boot()
  const Dialog = internals.ConnectorAuthDialog
  assert.equal(typeof Dialog, 'function', 'ConnectorAuthDialog 应该被导出到 __internals')

  const renderWith = (request) =>
    harness.mount(
      harness.React.createElement(Dialog, {
        request: request,
        onClose: () => {},
        onCancel: () => {},
        onSubmitToken: () => {},
      }),
    )

  const tree = renderWith({
    phase: 'needs-token',
    row: { providerId: 'workbuddy', id: 'qq-mail', name: 'QQ邮箱' },
    credentialLabel: '访问令牌',
    credentialHelp: '粘贴 TDX 开放平台颁发的令牌',
  })
  // harness 的 host 节点 kind 恒为 'host'，标签名在 type 上。
  const input = tree.findAll((node) => node.type === 'input')[0]
  assert.notEqual(input, undefined, 'needs-token 阶段必须有输入框')
  assert.equal(input.props.required, true, '令牌是必填项：原生 required 必须为真')
  assert.equal(input.props['aria-required'], 'true', '读屏要能念出 required')
  const describedBy = input.props['aria-describedby']
  assert.equal(typeof describedBy, 'string', '必须有 aria-describedby')
  assert.notEqual(describedBy, '', 'aria-describedby 不能是空串')
  // 指向的节点必须真的存在：悬空引用比不写更糟，读屏会念一个不存在的元素。
  const target = tree.findAll((node) => node.props.id === describedBy)[0]
  assert.notEqual(target, undefined, 'aria-describedby 指向的节点不存在：' + describedBy)
  assert.equal(target.text.trim().length > 0, true, '说明节点必须有文字')
  assert.equal(target.text.includes('TDX'), true, '说明节点要显示 credentialHelp 原文')

  // 反向控制：没有 credentialHelp 时也要有兜底文案，而不是留空节点让引用悬空。
  const fallback = renderWith({
    phase: 'needs-token',
    row: { providerId: 'workbuddy', id: 'x' },
  })
  const input2 = fallback.findAll((node) => node.type === 'input')[0]
  const target2 = fallback.findAll((node) => node.props.id === input2.props['aria-describedby'])[0]
  assert.notEqual(target2, undefined, '没有 credentialHelp 时也必须给出兜底说明节点')
  assert.equal(target2.text.trim().length > 0, true, '兜底说明不能是空串')
  assert.equal(target2.text.includes('TDX'), false, '兜底说明不该复用上一条的文案')
})

test('连接器停用开关：两态文案翻转，aria-pressed 才有可对应的差异', async () => {
  const { internals } = await boot()
  const connectorActionPlan = internals.connectorActionPlan
  assert.equal(typeof connectorActionPlan, 'function', 'connectorActionPlan 必须已导出')

  const enabled = connectorActionPlan(
    { providerId: 'workbuddy', id: 'notion', stateKey: 'connected', connected: true },
    { scope: 'session', sessionDisabled: false },
  )
  const toggleEnabled = enabled.actions.find((action) => action.data === 'toggle-connector')
  assert.notEqual(toggleEnabled, undefined, '已连接行必须有停用/启用开关')
  assert.equal(toggleEnabled.label, '停用', '启用状态下按钮文案是「停用」')

  const disabled = connectorActionPlan(
    { providerId: 'workbuddy', id: 'notion', stateKey: 'session-disabled', connected: true },
    { scope: 'session', sessionDisabled: true },
  )
  const toggleDisabled = disabled.actions.find((action) => action.data === 'toggle-connector')
  assert.notEqual(toggleDisabled, undefined, '本会话停用的行仍要能点「启用」')
  assert.equal(toggleDisabled.label, '启用', '停用状态下按钮文案是「启用」')
  // 两态文案必须不同，否则 aria-pressed 没有可对应的视觉差异（只靠语义是半个修复）。
  assert.notEqual(toggleEnabled.label, toggleDisabled.label)
})

test('工作台页签：aria-controls 指向当前面板，且只有一个页签可 Tab 停靠', async () => {
  const { harness, internals } = await boot()
  const Panel = internals.SessionPanel
  assert.equal(typeof Panel, 'function', 'SessionPanel 必须已导出')

  const restore = stubBackend()
  try {
    harness.mount(
      harness.React.createElement(Panel, {
        sessionId: 'a11y-1',
        onClose: () => {},
      }),
    )
    // 取数链是异步的：先把 flush 跑到静下来，再断言页签组。
    for (let round = 0; round < 12; round += 1) await harness.flush()

    const tree = harness.tree
    const tabs = tree.findAll((node) => node.props.role === 'tab')
    assert.equal(tabs.length, 3, '三个域页签')
    const panels = tree.findAll((node) => node.props.role === 'tabpanel')
    assert.equal(panels.length, 1, '一次只渲染一个面板')
    const panel = panels[0]
    assert.equal(typeof panel.props.id, 'string', 'tabpanel 必须有 id 供 aria-controls 指向')

    // 每个页签各自指向自己的面板 id（不是三个页签都指同一个写死 id——那样读屏
    // 会把三个页签念成控制同一块内容），而当前渲染出来的面板必须是选中页签那块。
    const active = tabs.filter((node) => node.props['aria-selected'] === 'true')
    assert.equal(active.length, 1, '恰好一个页签 aria-selected=true')
    for (const tabNode of tabs) {
      const controls = tabNode.props['aria-controls']
      assert.equal(typeof controls, 'string', '页签必须有 aria-controls')
      assert.equal(
        controls,
        'bz-tabpanel-' + String(tabNode.props.id).replace(/^bz-tab-/, ''),
        'aria-controls 要按页签自己的 id 生成：' + controls,
      )
    }
    assert.equal(
      active[0].props['aria-controls'],
      panel.props.id,
      '选中页签的 aria-controls 必须是当前面板',
    )
    assert.equal(
      active[0].props.id,
      panel.props['aria-labelledby'],
      '面板的 aria-labelledby 要指回选中的页签',
    )

    // roving tabIndex：恰好一个 0，其余 -1。全部 0 会让键盘用户按三次 Tab 才越过页签组。
    const stops = tabs.filter((node) => node.props.tabIndex === 0)
    assert.equal(stops.length, 1, 'roving tabIndex 要求恰好一个页签 tabIndex=0')
    assert.equal(tabs.filter((node) => node.props.tabIndex === -1).length, 2)
  } finally {
    restore()
  }
})

test('页签组键盘：方向键在两端循环，Home/End 落到首尾，且停靠点跟着走', async () => {
  const { harness, internals } = await boot()
  const restore = stubBackend()
  try {
    harness.mount(harness.React.createElement(internals.SessionPanel, { sessionId: 'a11y-2' }))
    for (let round = 0; round < 12; round += 1) await harness.flush()

    const tablist = () => harness.tree.findAll((node) => node.props.role === 'tablist')[0]
    const selected = () => {
      const tabs = harness.tree.findAll((node) => node.props.role === 'tab')
      const active = tabs.filter((node) => node.props['aria-selected'] === 'true')
      assert.equal(active.length, 1, '恰好一个页签选中')
      // 停靠点必须跟着选中项走，否则方向键切完再按 Tab 会跳回旧位置。
      assert.equal(active[0].props.tabIndex, 0, '选中页签必须是唯一的 Tab 停靠点')
      return String(active[0].props.id).replace(/^bz-tab-/, '')
    }
    const press = async (key) => {
      let prevented = 0
      await harness.fire(tablist(), 'onKeyDown', {
        key: key,
        preventDefault: function () {
          prevented += 1
        },
      })
      return prevented
    }

    assert.equal(selected(), 'expert', '默认落在专家页签')
    assert.equal(
      await press('ArrowRight'),
      1,
      '处理了的方向键要 preventDefault，否则页面会横向滚动',
    )
    assert.equal(selected(), 'skill')
    await press('ArrowRight')
    assert.equal(selected(), 'connector')
    // 循环：最后一个再右移回到第一个。
    await press('ArrowRight')
    assert.equal(selected(), 'expert', 'ArrowRight 在末尾要绕回第一个')
    // 反向同理。
    await press('ArrowLeft')
    assert.equal(selected(), 'connector', 'ArrowLeft 在首个要绕到最后一个')
    await press('Home')
    assert.equal(selected(), 'expert', 'Home 落到第一个')
    await press('End')
    assert.equal(selected(), 'connector', 'End 落到最后一个')
    // 反向控制：不认识按键不许 preventDefault，也不许改页签——否则用户按空格翻页会被吞。
    const before = selected()
    assert.equal(await press('a'), 0, '无关按键不该被吞')
    assert.equal(selected(), before, '无关按键不该切页签')
  } finally {
    restore()
  }
})
