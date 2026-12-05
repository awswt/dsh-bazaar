import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 连接器一行「状态标签 + 动作按钮」的唯一判定：`connectorActionPlan()`。
 *
 * 这组用例守的是一个**已经发生过的不一致**：设置页的 `ConnectorBlock` 与会话面板的
 * `RowActions` 各写一套判定，两份都在注释里自称「唯一判定点」，于是同一个连接器在
 * 三屏各说各话——`external` 在设置页显示「已连接」+「清除授权」、在会话面板显示
 * 「已连接（外部管理）」且没有按钮；`unsupported` 在设置页根本没有分支；已连接行的
 * 危险动作一边是 `remove`（只删授权记录）一边是 `disconnect`（卸挂载 + 删令牌），
 * 而会话面板压根没有断开入口。
 *
 * 判据收敛到 `src/client/domain/connector-plan.ts` 之后，两个渲染器只负责布局。用例分四层：
 *   1. 逐态正向：七态各自的标签文案与动作集合。
 *   2. 反向控制：不该有动作的态必须一个都没有（`external` / `unsupported` /
 *      `needs-config` 不可挂载），`connectable` 不许冒出 `authorize`。
 *   3. scope 分流：已连接行在设置页出 `revoke`、在会话面板出 `disconnect-connector`，
 *      两者不能互换。
 *   4. 边界：`inactive` / `busy` 只影响 `disabled`，不改标签；`reason` 的两条来源。
 */

interface PlanItem {
  id: string
  providerId?: string
  stateKey?: string
  kind?: string
  catalogOnly?: boolean
  mountable?: boolean
  providerHosted?: boolean
  stateDetail?: { reason?: unknown }
  state?: { reason?: { message?: string } }
  raw?: Record<string, unknown>
  [key: string]: unknown
}

interface PlanOptions {
  scope?: 'settings' | 'session'
  sessionDisabled?: boolean
  inactive?: boolean
  busy?: boolean
  [key: string]: unknown
}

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
  title?: string | null
}

interface ActionPlan {
  tag: PlanTag
  actions: PlanAction[]
  reason: string | null
}

type ConnectorActionPlanFn = (item: PlanItem, options?: PlanOptions) => ActionPlan

/** 从产物里取 `connectorActionPlan`：它住在 `src/client/domain/connector-plan.ts`，由 index 暴露。 */
async function loadPlan(): Promise<ConnectorActionPlanFn> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const internals = loaded.exports.__internals
  const plan = internals.connectorActionPlan
  assert.equal(typeof plan, 'function', 'connectorActionPlan 应该被导出')
  return plan as ConnectorActionPlanFn
}

/** 取出动作的 `data` 语义名序列——渲染器就是靠它拼 `data-*` 属性名。 */
function dataOf(plan: ActionPlan): string[] {
  return plan.actions.map(function (action) {
    return action.data
  })
}

test('七态各自的标签文案：判定与 provider 侧 defaultView 的优先级一致', async () => {
  const plan = await loadPlan()

  // 1. 目录只读：老形状（没有 stateKey），没有动作。
  const catalog = plan({ id: 'legacy', catalogOnly: true })
  assert.equal(catalog.tag.text, '目录条目')
  assert.equal(catalog.tag.kind, 'muted')
  assert.deepEqual(dataOf(catalog), [], '目录条目不该有动作')

  // 2. 外部管理：由别的插件持有授权，本插件只看不动。
  const external = plan({ id: 'notion', stateKey: 'external' })
  assert.equal(external.tag.text, '已连接（外部管理）')
  assert.equal(external.tag.kind, 'info')
  assert.deepEqual(
    dataOf(external),
    [],
    '外部管理条目不能给按钮——provider 侧会回 CONNECTOR_EXTERNAL',
  )

  // 3. 非 MCP 套件：cli 与包内无端点两种说法。
  const cli = plan({ id: 'cli-tool', stateKey: 'unsupported', kind: 'cli' })
  assert.equal(cli.tag.text, 'CLI 套件')
  assert.equal(cli.tag.kind, 'muted')
  const noEndpoint = plan({ id: 'plain', stateKey: 'unsupported', kind: 'plugin' })
  assert.equal(noEndpoint.tag.text, '非 MCP')
  assert.deepEqual(dataOf(noEndpoint), [], '不支持的条目不该有动作')

  // 4. 可连接：给「连接」。
  const connectable = plan({ id: 'figma', stateKey: 'connectable' })
  assert.equal(connectable.tag.text, '可连接')
  assert.deepEqual(dataOf(connectable), ['connect-connector'])
  assert.equal(connectable.actions[0]?.label, '连接')

  // 5. 需填凭据：可挂载才给「填写」。
  const needsConfig = plan({ id: 'wecom', stateKey: 'needs-config', mountable: true })
  assert.equal(needsConfig.tag.text, '需填写凭据')
  assert.deepEqual(dataOf(needsConfig), ['authorize-connector'])
  assert.equal(needsConfig.actions[0]?.label, '填写')

  // 6. 已连接：标签随本会话停用切换。
  const connected = plan({ id: 'notion', stateKey: 'connected' }, { scope: 'settings' })
  assert.equal(connected.tag.text, '已连接')
  assert.equal(connected.tag.kind, 'ok')
  const sessionOff = plan(
    { id: 'notion', stateKey: 'connected' },
    { scope: 'settings', sessionDisabled: true },
  )
  assert.equal(sessionOff.tag.text, '本会话停用')
  assert.equal(sessionOff.tag.kind, 'muted')

  // 7. 授权中 / 需授权：最后两态。
  const authorizing = plan({ id: 'notion', stateKey: 'authorizing' })
  assert.equal(authorizing.tag.text, '授权中')
  assert.equal(authorizing.actions[0]?.label, '继续授权')
  const plain = plan({ id: 'notion' })
  assert.equal(plain.tag.text, '需授权')
  assert.equal(plain.actions[0]?.label, '授权')
})

test('豆包侧已授权但本机未挂载：显示「已授权（豆包侧）」，只留「连接本机」', async () => {
  const plan = await loadPlan()
  const granted = plan({
    id: 'baidu-pan',
    stateKey: 'connectable',
    mountable: true,
    providerSideAuthorized: true,
  })
  assert.equal(granted.tag.kind, 'ok')
  assert.equal(granted.tag.text, '已授权（豆包侧）')
  assert.deepEqual(dataOf(granted), ['connect-connector'])
  assert.equal(granted.actions[0]?.label, '连接本机')
})

test('反向控制：不该有动作的态必须一个都没有，可连接态不许冒出 authorize', async () => {
  const plan = await loadPlan()

  // 三种「只说明事实」的态：给了按钮只会换来一次报错，或让用户以为能做点什么。
  const silentStates: PlanItem[] = [
    { id: 'legacy', catalogOnly: true },
    { id: 'notion', stateKey: 'external' },
    { id: 'plain', stateKey: 'unsupported' },
    { id: 'wecom', stateKey: 'needs-config', mountable: false },
  ]
  for (const item of silentStates) {
    const result = plan(item, { scope: 'session' })
    assert.deepEqual(dataOf(result), [], item.id + ' 不该有动作')
  }

  // 不可挂载的 needs-config 连「填写」都不给：`connect` 会在 mountable 判定处直接报错。
  const unmountable = plan({ id: 'wecom', stateKey: 'needs-config', mountable: false })
  assert.equal(unmountable.tag.text, '只能在豆包内使用')

  // 豆包云端/客户端托管的条目不是「缺端点」，不能把产品边界说成配置故障。
  const hosted = plan({
    id: 'wecom-cli',
    stateKey: 'needs-config',
    mountable: false,
    providerHosted: true,
  })
  assert.equal(hosted.tag.text, '豆包云端托管')
  assert.deepEqual(dataOf(hosted), [], '托管条目不给任何会失败的动作')

  // 可连接态只能出 connect，不能出 authorize——两条通路完全不同（一条挂 MCP 端点，
  // 一条走 OAuth 拿令牌），串了会让用户在错误的弹层里粘贴凭据。
  const connectable = plan({ id: 'figma', stateKey: 'connectable' })
  assert.deepEqual(dataOf(connectable), ['connect-connector'])
  assert.equal(
    connectable.actions.some(function (action) {
      return action.data === 'authorize-connector'
    }),
    false,
    '可连接态不该出 authorize',
  )
})

test('scope 分流：设置页出 revoke，会话面板只留启用/停用（不出现危险断开按钮）', async () => {
  const plan = await loadPlan()
  const item: PlanItem = { id: 'notion', stateKey: 'connected' }

  const settings = plan(item, { scope: 'settings' })
  assert.deepEqual(dataOf(settings), ['toggle-connector', 'revoke'])
  assert.equal(settings.actions[1]?.label, '清除授权')
  assert.equal(settings.actions[1]?.kind, 'danger')

  const session = plan(item, { scope: 'session' })
  assert.deepEqual(dataOf(session), ['toggle-connector'])
  assert.equal(session.actions[0]?.label, '停用')

  // 反向控制：会话面板不得出现任何破坏性全局动作（disconnect-connector / revoke）。
  assert.equal(
    session.actions.some(function (action) {
      return action.data === 'disconnect-connector' || action.data === 'revoke'
    }),
    false,
    '会话面板不该出全局破坏性动作',
  )
  assert.equal(
    settings.actions.some(function (action) {
      return action.data === 'disconnect-connector'
    }),
    false,
    '设置页不该出 disconnect',
  )

  // 已保存本机凭据（即使是 localOAuth）默认已授权：展示启用开关，绝不反复要求授权并连接。
  const savedCred = plan(
    {
      id: 'baidu-pan',
      stateKey: 'session-disabled',
      localOAuth: true,
      authorized: true,
      credentialReady: true,
      connected: false,
    },
    { scope: 'session' },
  )
  assert.equal(savedCred.tag.text, '已授权 · 未启用')
  assert.deepEqual(dataOf(savedCred), ['toggle-connector'])
  assert.equal(savedCred.actions[0]?.label, '启用')

  // 不传 scope 时两个危险动作都不出。
  const unscoped = plan(item)
  assert.deepEqual(dataOf(unscoped), ['toggle-connector'])
})

test('边界：inactive / busy 只压 disabled，reason 有两条来源', async () => {
  const plan = await loadPlan()

  const idle = plan({ id: 'figma', stateKey: 'connectable' })
  assert.equal(idle.actions[0]?.disabled, false)

  const inactive = plan({ id: 'figma', stateKey: 'connectable' }, { inactive: true })
  assert.equal(inactive.actions[0]?.disabled, true, 'Provider 被全局禁用时按钮要置灰')
  assert.equal(inactive.tag.text, '可连接', '置灰不该改标签——用户还要看得懂这行是什么')

  const busy = plan({ id: 'figma', stateKey: 'connectable' }, { busy: true })
  assert.equal(busy.actions[0]?.disabled, true)
  assert.equal(busy.actions[0]?.busyLabel, '连接中…', '忙碌时用 busyLabel，渲染器负责替换')

  // reason 的第一条来源：provider 归一化后的 stateDetail.reason（unsupported 用它说明原因）。
  const fromDetail = plan({
    id: 'plain',
    stateKey: 'unsupported',
    stateDetail: { reason: '该插件包不含 MCP 端点' },
  })
  assert.equal(fromDetail.reason, '该插件包不含 MCP 端点')
  assert.equal(fromDetail.tag.title, '该插件包不含 MCP 端点', 'Tag 要能把它显示出来')

  // 第二条来源：老形状的 state.reason.message。
  const fromState = plan({
    id: 'notion',
    stateKey: 'connected',
    state: { reason: { message: '令牌还有 3 天过期' } },
  })
  assert.equal(fromState.reason, '令牌还有 3 天过期')

  // 第三条来源：豆包 stateDetail.reason 是 `{code, message}` 对象（真机 39 个
  // 「只能在豆包内使用」条目）。必须取 message，不能渲染成 `[object Object]`。
  const objectReason = plan({
    id: 'wecom-cli',
    stateKey: 'needs-config',
    mountable: false,
    stateDetail: {
      reason: {
        code: 'needs-config',
        message: '该连接器的 mcp_config 没有下发到本机，请在豆包客户端内使用。',
      },
    },
  })
  assert.equal(objectReason.reason, '该连接器的 mcp_config 没有下发到本机，请在豆包客户端内使用。')
  assert.notEqual(objectReason.reason, '[object Object]')
  assert.equal(objectReason.tag.title, objectReason.reason)

  // 两条都没有时是 null，不是空串——渲染器用 `plan.reason === null` 判断「要不要渲染那行」。
  const noReason = plan({ id: 'notion', stateKey: 'connected' })
  assert.equal(noReason.reason, null)

  // 归一化行（带 raw）也要能判：`rowsOf` 产出的行把原始条目放在 raw 里。
  const normalized = plan({
    id: 'plain',
    providerId: 'workbuddy',
    stateKey: 'unsupported',
    raw: {
      id: 'plain',
      stateKey: 'unsupported',
      kind: 'cli',
      stateDetail: { reason: '需通过命令行安装' },
    },
  })
  assert.equal(normalized.tag.text, 'CLI 套件')
  assert.equal(normalized.reason, '需通过命令行安装')
})
