import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'
import {
  findAllByName,
  findAllByType,
  flatten,
  stateTitles,
  tagsOf,
  textOfTree,
  type VNodeLike,
} from './kit-fixtures.ts'

/**
 * 工作台三块渲染（`src/client/session/panel-renderers.ts` 的 `createPanelRenderers`）。
 *
 * 切它的理由是**可测性**：`SessionPanel` 原本是单函数一千多行，切之前任何一条交互
 * 都验不了——`test/hook-order.test.ts` 只能保住「hook 不许写在条件 return 之后」
 * 这条底线，`test/two-screen-e2e.test.ts` 只能验到「四块 / 页签在不在」。
 *
 * 这里直接驱动三个渲染器本体（它们没有 hook、没有状态），钉住四条**已经分过叉或
 * 极易分叉**的判据：
 *
 *   1. 连接器行必须带传输方式与工具数（漏了「45 工具」用户在界面上分不清能不能用）；
 *   2. 技能行必须带冲突详情（同名技能被别的库占用时，不说就等于让用户点一个会失败的行）；
 *   3. 市场「要再认证」必须退到内联认证框，而不是一片空白（`isAuthRequiredCode` 的判定
 *      只在这一处消费，退化成「status 不是 ok 就报错」就把可恢复的未认证做成死路）；
 *   4. 行上三个状态标志（`selected` / `providerActive` / `sessionDisabled`）来自入参，
 *      任何一处改成闭包捕获旧值，按钮就会摆在一个已经过时的状态上。
 *
 * 每条都带反向控制：先断言「换个输入结果就该变」，再断言「当前实现确实如此」。
 */

interface PanelRenderersHandle {
  renderWorkbenchItem: (
    row: Record<string, unknown>,
    provider: Record<string, unknown>,
    activeIdsNow: string[],
  ) => VNodeLike
  renderInlineAuthFor: (provider: Record<string, unknown>, message: unknown) => VNodeLike
  renderSkillSections: (
    provider: Record<string, unknown>,
    group: Record<string, unknown>,
    groupRows: Array<Record<string, unknown>>,
    activeIdsNow: string[],
  ) => VNodeLike
  renderProviderSwitches: (
    items: Array<Record<string, unknown>>,
    activeIdsNow: string[],
  ) => VNodeLike[]
  renderProviderCard: (
    provider: Record<string, unknown>,
    domainNow: Record<string, unknown>,
    rowsNow: Array<Record<string, unknown>>,
    activeIdsNow: string[],
  ) => VNodeLike
  renderProviderCards: (
    items: Array<Record<string, unknown>>,
    domainNow: Record<string, unknown>,
    rowsNow: Array<Record<string, unknown>>,
    activeIdsNow: string[],
  ) => VNodeLike[]
  renderTabs: (tabNow: string) => VNodeLike
  renderProviderGate: (
    providersNow: Record<string, unknown>,
    enabledNow: Array<Record<string, unknown>>,
    noticeNow: unknown,
  ) => VNodeLike
  renderPanelErrorBanner: (panelNow: Record<string, unknown>) => VNodeLike | null
  renderPanelBody: (body: Record<string, unknown>) => VNodeLike
  renderLoadMore: (body: Record<string, unknown>) => VNodeLike | null
}

interface PanelRenderersInternals {
  createPanelRenderers: (deps: Record<string, unknown>) => PanelRenderersHandle
}

/** 载入产物并取出渲染器工厂。 */
async function loadInternals(): Promise<PanelRenderersInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(
    typeof internals.createPanelRenderers,
    'function',
    'createPanelRenderers 应该被导出到 __internals',
  )
  return internals as unknown as PanelRenderersInternals
}

/** 二十个「点了就记一笔」的动作桩。 */
const ACTION_NAMES = [
  'pickExpert',
  'clearExpert',
  'installSkill',
  'requestUninstallSkill',
  'toggleConnector',
  'authorizeConnector',
  'openConnectorNeedsToken',
  'requestDisconnectConnector',
  'startInlineAuth',
  'cancelInlineAuth',
  'retryGroup',
  'applyActive',
  'setTab',
  'loadProviders',
  'loadPanel',
  'loadMore',
  'showNotice',
  'gotoSettings',
  'bumpTick',
  // 手动补轮询：判空与「读最新槽」在 kit 的 `pollCurrentInlineAuth` 一处，
  // 工厂只委派 providerId（原先 `pollInlineAuth` 桩配着两屏各写的判空，已收进 kit）。
  'pollCurrentInlineAuth',
]

function makeActions(
  calls: unknown[][],
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  const actions: Record<string, unknown> = {}
  for (const name of ACTION_NAMES) {
    actions[name] = (...args: unknown[]) => {
      calls.push([name, ...args])
    }
  }
  if (overrides !== undefined) Object.assign(actions, overrides)
  // `canGotoSettings` 不是动作而是能力标志，缺省给 false（宿主没给跳转回调那一侧）。
  if (actions.canGotoSettings === undefined) actions.canGotoSettings = false
  return actions
}

function makeRenderers(
  internals: PanelRenderersInternals,
  deps: Record<string, unknown> & { calls?: unknown[][] },
): PanelRenderersHandle {
  const calls = deps.calls === undefined ? [] : deps.calls
  return internals.createPanelRenderers(
    Object.assign(
      {
        tab: 'expert',
        busy: null,
        currentExpert: null,
        disabledConnectors: [],
        enabledProviders: [provider],
        allProviders: [provider],
        inlineAuth: {},
        inlineAuthRef: { current: {} },
        actions: makeActions(calls),
      },
      deps,
    ),
  )
}

const provider = { id: 'workbuddy', displayName: 'WorkBuddy', enabled: true }

test('连接器行必须带传输方式与工具数，专家行不许带（含反向控制）', async () => {
  const internals = await loadInternals()
  const row = {
    providerId: 'workbuddy',
    id: 'wu-connector',
    displayName: '测试连接器',
    description: '一个用于验证渲染的连接器',
    transport: 'stdio',
    tools: 45,
    stateKey: 'ready',
  }

  const connectorText = textOfTree(
    makeRenderers(internals, { tab: 'connector' }).renderWorkbenchItem(row, provider, [
      'workbuddy',
    ]),
  )
  assert.match(connectorText, /stdio/, '连接器行必须写出传输方式')
  assert.match(connectorText, /45 工具/, '连接器行必须写出工具数')

  // 反向控制：同一行数据放到专家页签下，这两条就不该出现——否则上面两条断言可能只是
  // 「随便渲染了什么」，而不是「按页签分流」。
  const expertText = textOfTree(
    makeRenderers(internals, { tab: 'expert' }).renderWorkbenchItem(row, provider, ['workbuddy']),
  )
  assert.doesNotMatch(expertText, /45 工具/, '专家页签下不该出现工具数')
  assert.doesNotMatch(expertText, /stdio/, '专家页签下不该出现传输方式')
})

test('技能行必须带冲突详情并按 slug 查，专家行不挂（含反向控制）', async () => {
  const internals = await loadInternals()
  const row = {
    providerId: 'workbuddy',
    id: 'pdf-tools',
    displayName: 'PDF 工具',
    description: '处理 PDF',
  }

  const skillTree = makeRenderers(internals, { tab: 'skill' }).renderWorkbenchItem(row, provider, [
    'workbuddy',
  ])
  const details = findAllByName(skillTree, 'ConflictDetails')
  assert.equal(details.length, 1, '技能行必须挂 ConflictDetails')
  assert.equal(details[0]?.props?.slug, 'pdf-tools', '冲突详情要按 slug 查')
  assert.match(textOfTree(skillTree), /pdf-tools/, '技能 id 要写出来')

  // 反向控制：专家页签下同一行不挂冲突详情。
  const expertTree = makeRenderers(internals, { tab: 'expert' }).renderWorkbenchItem(
    row,
    provider,
    ['workbuddy'],
  )
  assert.equal(findAllByName(expertTree, 'ConflictDetails').length, 0, '专家页签下不该挂冲突详情')
})

test('市场四态各说各的话，只有「要再认证」才退到内联认证框（含反向控制）', async () => {
  const internals = await loadInternals()
  const renderers = makeRenderers(internals, { tab: 'skill' })
  const groupOf = (skillMarket: Record<string, unknown>) => ({
    status: 'ok',
    sources: { skillMarket },
  })

  // ① 要再认证：`isAuthRequiredCode` 的判定必须在这里生效。
  // 注意码是带前缀的 `BAZAAR_*`：前端这份只认三个全码（服务端另有一套），写裸
  // `PORTAL_AUTH_REQUIRED` 会被判成「非认证类失败」，认证框自然不出现。
  const needsAuth = renderers.renderSkillSections(
    provider,
    groupOf({ status: 'unavailable', code: 'BAZAAR_PORTAL_AUTH_REQUIRED' }),
    [],
    ['workbuddy'],
  )
  assert.equal(
    findAllByName(needsAuth, 'InlineAuthBox').length,
    1,
    '未认证必须摆出内联认证框，而不是空白',
  )
  assert.match(textOfTree(needsAuth), /未认证/, '状态标签要写明未认证')

  // ② 反向控制：同样是 `unavailable`，但码不是「要再认证」的三种之一 → 走读失败分支，
  // 不许再摆认证框（认证解决不了别的故障，摆出来只会让用户点了又失败）。
  const otherFailure = renderers.renderSkillSections(
    provider,
    groupOf({ status: 'unavailable', code: 'MARKET_NETWORK' }),
    [],
    ['workbuddy'],
  )
  assert.equal(
    findAllByName(otherFailure, 'InlineAuthBox').length,
    0,
    '非认证类的 unavailable 不该摆认证框',
  )
  assert.match(textOfTree(otherFailure), /读取失败/, '要写明读取失败')

  // ③ 未声明：说清楚「没声明这个能力」，不是「读取失败」。
  const undeclared = renderers.renderSkillSections(
    provider,
    groupOf({ status: 'undeclared' }),
    [],
    ['workbuddy'],
  )
  assert.match(textOfTree(undeclared), /未声明/, '未声明要说未声明')
  assert.doesNotMatch(textOfTree(undeclared), /读取失败/, '未声明不是读取失败')
  assert.deepEqual(stateTitles(undeclared), ['未声明技能市场'], '未声明的空态标题要写准')

  // ④ 正常：空列表给空态文案，不摆认证框也不报错。
  // 空态用 `StateBlock` 的 `title` 承载（它是 props 不是子节点），所以按组件找再读 title。
  const empty = renderers.renderSkillSections(
    provider,
    groupOf({ status: 'ok' }),
    [],
    ['workbuddy'],
  )
  assert.deepEqual(stateTitles(empty), ['无匹配技能'], '空列表要有空态文案')
  assert.equal(findAllByName(empty, 'InlineAuthBox').length, 0, '正常态不该摆认证框')
})

test('行上三个状态标志来自入参，不是闭包里的旧值（含反向控制）', async () => {
  const internals = await loadInternals()
  const row = {
    providerId: 'workbuddy',
    id: 'expert-1',
    displayName: '数据工程师',
    description: '处理数据',
  }

  const selected = makeRenderers(internals, {
    tab: 'expert',
    currentExpert: { providerId: 'workbuddy', id: 'expert-1' },
    disabledConnectors: ['expert-1'],
  }).renderWorkbenchItem(row, provider, ['workbuddy'])
  const selectedActions = findAllByName(selected, 'RowActions')
  assert.equal(selectedActions.length, 1, '行上必须有 RowActions')
  assert.equal(selectedActions[0]?.props?.selected, true, '当前选中的专家要标出来')
  assert.equal(selectedActions[0]?.props?.providerActive, true, '启用状态来自 activeIdsNow')
  assert.equal(selectedActions[0]?.props?.sessionDisabled, true, '停用状态来自 disabledConnectors')

  // 反向控制：换一组入参，三个标志必须跟着变——否则它们可能被写死成常量。
  const bare = makeRenderers(internals, {
    tab: 'expert',
    currentExpert: null,
    disabledConnectors: [],
  }).renderWorkbenchItem(row, provider, [])
  const bareActions = findAllByName(bare, 'RowActions')[0]
  assert.equal(bareActions?.props?.selected, false, '没选中就是 false')
  assert.equal(bareActions?.props?.providerActive, false, '未启用就是 false')
  assert.equal(bareActions?.props?.sessionDisabled, false, '没停用就是 false')
})

test('needs-config 走「先连一次」，ready 走授权流，onConnect 恒走先连一次', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  const base = {
    providerId: 'workbuddy',
    id: 'c1',
    displayName: '连接器',
    description: '',
    transport: 'stdio',
    tools: 3,
  }
  const renderers = makeRenderers(internals, { tab: 'connector', calls })
  const needsConfig = Object.assign({}, base, { stateKey: 'needs-config' })
  const ready = Object.assign({}, base, { stateKey: 'ready' })

  const needsConfigRow = findAllByName(
    renderers.renderWorkbenchItem(needsConfig, provider, ['workbuddy']),
    'RowActions',
  )[0]
  ;(needsConfigRow?.props?.onAuthorize as () => void)()
  assert.deepEqual(calls, [['openConnectorNeedsToken', needsConfig]], '需要配置时先连一次')

  // 反向控制：`ready` 走授权流，不是再连一次。
  calls.length = 0
  const readyRow = findAllByName(
    renderers.renderWorkbenchItem(ready, provider, ['workbuddy']),
    'RowActions',
  )[0]
  ;(readyRow?.props?.onAuthorize as () => void)()
  assert.deepEqual(calls, [['authorizeConnector', ready]], '已就绪时走授权流')

  // `onConnect` 恒走 openConnectorNeedsToken（把端点挂进宿主 MCP），与 stateKey 无关。
  calls.length = 0
  const readyConnectRow = findAllByName(
    renderers.renderWorkbenchItem(ready, provider, ['workbuddy']),
    'RowActions',
  )[0]
  ;(readyConnectRow?.props?.onConnect as () => void)()
  assert.deepEqual(calls, [['openConnectorNeedsToken', ready]])
})

test('内联认证框的 onPoll 委派给 kit 的 pollCurrentInlineAuth（判空在 kit 一处）', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  const renderers = makeRenderers(internals, { tab: 'skill', calls })

  const box = renderers.renderInlineAuthFor(provider, null)
  const node = findAllByName(box, 'InlineAuthBox')[0]
  assert.equal(node?.props?.providerId, 'workbuddy', '认证框要知道是哪一家库')

  // 工厂不再自己读 ref / 判 loginId——那段判据与会话面板、与 `cancelInlineAuth` 共用
  // kit 的 `pollCurrentInlineAuth`（见 test/inline-auth-kit.test.ts）。这里只钉住
  // 「委派 + 传对 providerId」，两屏不许再各写一遍判空。
  ;(node?.props?.onPoll as () => void)()
  assert.deepEqual(
    calls,
    [['pollCurrentInlineAuth', 'workbuddy']],
    'onPoll 必须原样委派 providerId',
  )

  // 反向控制：工厂不接收 inlineAuthRef 这个 dep——传了也不该影响 onPoll 的委派目标。
  const renderersSource = readFileSync(
    new URL('../src/client/session/panel-renderers.ts', import.meta.url),
    'utf8',
  )
  assert.equal(
    renderersSource.includes('inlineAuthRef = deps.inlineAuthRef'),
    false,
    '工厂不该再解构 inlineAuthRef：判空已收进 kit，留着就是第二处「读最新槽」的入口',
  )
})

test('来源开关组：开关态按 activeIds 现算，点击翻一位交给 applyActive（含反向控制）', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  const workbuddy = { id: 'workbuddy', displayName: 'WorkBuddy', enabled: true }
  const doubao = { id: 'doubao', displayName: '豆包', enabled: true }
  const renderers = makeRenderers(internals, { calls })

  // ① 两个来源、只启用一个：成对的 `data-on` / `aria-checked` 必须跟着 activeIds 走。
  const switches = renderers.renderProviderSwitches([workbuddy, doubao], ['workbuddy'])
  assert.equal(switches.length, 2, '一家库一颗开关')
  assert.equal(switches[0]?.props?.['data-on'], 'true', '已启用的要亮')
  assert.equal(switches[0]?.props?.['aria-checked'], 'true', '可访问状态要同源')
  assert.equal(switches[1]?.props?.['data-on'], 'false', '未启用的要灭')
  assert.equal(switches[1]?.props?.['aria-checked'], 'false', '可访问状态要同源')
  assert.equal(switches[0]?.props?.role, 'switch', '开关语义不能退化成按钮')

  // ② 点击翻这一位，整组交给 applyActive —— 不是就地改本地 state。
  // 注意 `toggleInList` 是**切换**：已启用时点一下会把它摘掉，这正是「关掉这一家」，
  // 所以期望值是去掉自己而不是只剩自己。
  ;(switches[0]?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['applyActive', []]], '点已启用的要把它摘掉')

  // ③ 反向控制：换一组 activeIds，同一个库的开关态必须跟着变。
  calls.length = 0
  const flipped = renderers.renderProviderSwitches([workbuddy, doubao], ['doubao'])
  assert.equal(flipped[0]?.props?.['data-on'], 'false', '换入参后要灭')
  assert.equal(flipped[1]?.props?.['data-on'], 'true', '换入参后要亮')
  ;(flipped[0]?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['applyActive', ['doubao', 'workbuddy']]], '从灭的一侧点要把这一位补上')
})

test('库卡：域的分支顺序与六种收场各说各的话（含反向控制）', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  const renderers = makeRenderers(internals, { tab: 'expert', calls })
  const row = {
    providerId: 'workbuddy',
    id: 'expert-1',
    displayName: '数据工程师',
    description: '处理数据',
  }
  const domainOf = (groups: Array<Record<string, unknown>>) => ({ groups })
  const groupOf = (patch: Record<string, unknown>) =>
    Object.assign({ providerId: 'workbuddy', status: 'ok', sources: {} }, patch)

  // ① 域读失败 + 非认证码：给「只有本分区报错」+ 重试，重试按钮要真的带上 providerId。
  const failed = renderers.renderProviderCard(
    provider,
    domainOf([groupOf({ status: 'error', code: 'MARKET_NETWORK', message: '网络不通' })]),
    [],
    ['workbuddy'],
  )
  const failedText = textOfTree(failed)
  assert.match(failedText, /网络不通/, '要说出上游给的原因')
  assert.match(failedText, /只有本分区报错/, '要说清是局部故障、不是整屏坏')
  const retry = flatten(failed, []).find(
    (node): node is VNodeLike =>
      node !== null &&
      typeof node === 'object' &&
      (node as VNodeLike).props !== undefined &&
      (node as VNodeLike).props?.['data-retry-group'] !== undefined,
  )
  assert.notEqual(retry, undefined)
  assert.equal(retry?.props?.['data-retry-group'], 'workbuddy', '重试要带上是哪一家')
  ;(retry?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['retryGroup', 'workbuddy']])

  // ② 反向控制：同样是 error，认证类码就退到认证框，不再给「只有本分区报错」。
  calls.length = 0
  const unauth = renderers.renderProviderCard(
    provider,
    domainOf([groupOf({ status: 'error', code: 'BAZAAR_MARKET_AUTH_REQUIRED' })]),
    [],
    ['workbuddy'],
  )
  assert.equal(findAllByName(unauth, 'InlineAuthBox').length, 1, '认证类要退到认证框')
  assert.doesNotMatch(textOfTree(unauth), /只有本分区报错/, '认证类不该说成局部故障')

  // ③ 未声明：说「未声明该能力域」，不说读取失败、也不说没有条目。
  const undeclared = renderers.renderProviderCard(
    provider,
    domainOf([groupOf({ status: 'undeclared' })]),
    [],
    ['workbuddy'],
  )
  assert.deepEqual(stateTitles(undeclared), ['未声明该能力域'], '未声明要有自己的标题')
  assert.doesNotMatch(textOfTree(undeclared), /读取失败/, '未声明不是读取失败')

  // ④ 筛完没行：明确「筛选只在本分区内生效」，别让人以为别家也空了。
  const emptyGroup = renderers.renderProviderCard(
    provider,
    domainOf([groupOf({})]),
    [],
    ['workbuddy'],
  )
  assert.deepEqual(stateTitles(emptyGroup), ['本库无匹配条目'], '筛空要有自己的标题')
  assert.match(textOfTree(emptyGroup), /不影响其他库/, '要说清筛选范围')

  // ⑤ 有行：分组告警先摆，再摆行（告警是数据新鲜度的一部分，漏了等于静默降级）。
  const withRows = renderers.renderProviderCard(
    provider,
    domainOf([groupOf({ warning: '部分结果来自缓存' })]),
    [row],
    ['workbuddy'],
  )
  const withRowsText = textOfTree(withRows)
  assert.match(withRowsText, /部分结果来自缓存/, '分组告警要摆出来')
  assert.match(withRowsText, /数据工程师/, '行要摆出来')
  assert.ok(
    withRowsText.indexOf('部分结果来自缓存') < withRowsText.indexOf('数据工程师'),
    '告警必须排在行之前',
  )

  // ⑥ 还没有分区：启用中给加载态、未启用给「未启用不等于没有内容」，两句话必须不同。
  const loading = renderers.renderProviderCard(provider, domainOf([]), [], ['workbuddy'])
  assert.deepEqual(stateTitles(loading), ['正在读取…'], '启用中要有加载态标题')
  const notEnabled = renderers.renderProviderCard(provider, domainOf([]), [], [])
  assert.deepEqual(stateTitles(notEnabled), ['本会话未启用该来源'], '未启用要有自己的标题')
  assert.match(textOfTree(notEnabled), /未启用不等于没有内容/, '要说清未启用不是空')

  // 卡头两态也必须跟着 activeIds 走。
  assert.match(textOfTree(notEnabled), /本会话未启用/, '卡头要标未启用')
  assert.equal(tagsOf(loading).includes('已启用'), true, '卡头要标已启用')
})

test('库卡按 provider 过滤行，并把 domain 里对不上的分区当没有（含反向控制）', async () => {
  const internals = await loadInternals()
  const renderers = makeRenderers(internals, { tab: 'expert' })
  const doubao = { id: 'doubao', displayName: '豆包', enabled: true }
  const rows = [
    { providerId: 'workbuddy', id: 'a', displayName: 'A 家', description: '' },
    { providerId: 'doubao', id: 'b', displayName: 'B 家', description: '' },
  ]
  const domain = {
    groups: [{ providerId: 'workbuddy', status: 'ok', sources: {}, warning: '' }],
  }

  // 工作台这一家：只看到自己的行；另加一张豆包卡，因为它的分区缺位 → 走「正在读取…」。
  const cards = renderers.renderProviderCards([provider, doubao], domain, rows, [
    'workbuddy',
    'doubao',
  ])
  assert.equal(cards.length, 2, '一家库一张卡')
  const workbuddyText = textOfTree(cards[0])
  assert.match(workbuddyText, /A 家/, '自己的行要在')
  assert.doesNotMatch(workbuddyText, /B 家/, '别家的行不许串进来')

  // 反向控制：分区缺失不等于「没有条目」，而是「正在读取…」（域还没回来）。
  assert.deepEqual(stateTitles(cards[1]), ['正在读取…'], '缺分区要走加载态而不是空态')
  assert.doesNotMatch(textOfTree(cards[1]), /B 家/, '分区缺位时行也不该渲染')
})

test('三域页签：roving tabIndex + 方向键循环 + Home/End（含反向控制）', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  const renderers = makeRenderers(internals, { calls })

  const tabs = renderers.renderTabs('skill')
  assert.equal(tabs.props?.role, 'tablist', '页签组要有 tablist 语义')
  const buttons = findAllByType(tabs, 'button')
  assert.equal(buttons.length, 3, '正好三个页签')

  // 只有当前页签可以从 Tab 停靠点进入，其余是 -1——三个都是 0 会让键盘用户按三次
  // Tab 才越过一组页签。
  assert.equal(buttons[0]?.props?.tabIndex, -1, '非当前页签不该是停靠点')
  assert.equal(buttons[1]?.props?.tabIndex, 0, '当前页签要是停靠点')
  assert.equal(buttons[2]?.props?.tabIndex, -1, '非当前页签不该是停靠点')
  assert.equal(buttons[1]?.props?.['aria-selected'], 'true')
  assert.equal(buttons[0]?.props?.['aria-controls'], 'bz-tabpanel-expert', 'aria-controls 指向面板')

  // 方向键在页签组上处理，从最后一格往右要绕回第一格。
  const keyDown = tabs.props?.onKeyDown as (event: {
    key: string
    preventDefault: () => void
  }) => void
  const press = (key: string): boolean => {
    let prevented = false
    keyDown({
      key,
      preventDefault: () => {
        prevented = true
      },
    })
    return prevented
  }
  assert.equal(press('ArrowRight'), true, '方向键要吃掉默认行为')
  assert.deepEqual(calls, [['setTab', 'connector']], 'skill 的右边是 connector')

  // 反向控制：从 connector 再往右要绕回 expert，而不是走到 undefined。
  calls.length = 0
  ;(
    renderers.renderTabs('connector').props?.onKeyDown as (event: {
      key: string
      preventDefault: () => void
    }) => void
  )({ key: 'ArrowRight', preventDefault() {} })
  assert.deepEqual(calls, [['setTab', 'expert']], '末尾往右要循环回开头')

  calls.length = 0
  ;(
    renderers.renderTabs('skill').props?.onKeyDown as (event: {
      key: string
      preventDefault: () => void
    }) => void
  )({ key: 'Home', preventDefault() {} })
  assert.deepEqual(calls, [['setTab', 'expert']], 'Home 走到第一格')

  calls.length = 0
  ;(
    renderers.renderTabs('skill').props?.onKeyDown as (event: {
      key: string
      preventDefault: () => void
    }) => void
  )({ key: 'End', preventDefault() {} })
  assert.deepEqual(calls, [['setTab', 'connector']], 'End 走到最后一格')

  // 别的键不许动页签（否则在页签上打空格会莫名跳走）。
  calls.length = 0
  assert.equal(press('a'), false, '不认识的键不吃默认行为')
  assert.deepEqual(calls, [], '不认识的键不改页签')
})

test('Provider 前置三态各说各的话，跳设置页的回调缺失时退化成一句话', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  // ① 还没读到：加载态，不能报错。
  const loading = makeRenderers(internals, { calls }).renderProviderGate(
    { phase: 'loading', items: [], message: '' },
    [],
    null,
  )
  assert.deepEqual(stateTitles(loading), ['正在读取 Provider 集合…'], '加载态要说在读取')

  // ② 读失败：要带原因与重试，重试走的是「重读 Provider 集合」而不是刷新面板。
  const failed = makeRenderers(internals, { calls }).renderProviderGate(
    { phase: 'error', items: [], message: '网络断了' },
    [],
    null,
  )
  assert.deepEqual(stateTitles(failed), ['Provider 集合读取失败'])
  assert.match(textOfTree(failed), /网络断了/, '失败原因要说出来')
  ;(findAllByType(failed, 'button')[0]?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['loadProviders']], '重试要重读集合')

  // ③ 一家都没启用：这是「去改设置」不是「等一下」，所以按钮文案与动作都不同。
  calls.length = 0
  const allDisabled = makeRenderers(internals, { calls }).renderProviderGate(
    { phase: 'ready', items: [], message: '' },
    [],
    null,
  )
  const goto = findAllByType(allDisabled, 'button')[0]
  assert.equal(goto?.props?.['data-goto-settings'], 'true', '要留指路入口')
  assert.match(textOfTree(goto), /怎么启用/, '没有跳转回调时问「怎么启用」')
  ;(goto?.props?.onClick as () => void)()
  assert.equal(calls[0]?.[0], 'showNotice', '没有回调时给一句说明，不是静默无反应')

  // 反向控制：宿主给了跳转回调，文案与动作都要换成「前往设置页」+ 真跳。
  calls.length = 0
  const withCallback = makeRenderers(internals, {
    calls,
    actions: makeActions(calls, {
      canGotoSettings: true,
    }),
  }).renderProviderGate({ phase: 'ready', items: [], message: '' }, [], null)
  const goto2 = findAllByType(withCallback, 'button')[0]
  assert.match(textOfTree(goto2), /前往设置页/)
  ;(goto2?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['gotoSettings']], '有回调时直接跳，不再弹提示')
})

test('面板失败横幅：只在 error 时出现，空 message 有兜底文案', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  const renderers = makeRenderers(internals, { calls })

  // 正常态一个节点都不给——横幅常驻会把「读取中」也说成失败。
  assert.equal(renderers.renderPanelErrorBanner({ phase: 'ready', data: null }), null)
  assert.equal(renderers.renderPanelErrorBanner({ phase: 'loading', data: null }), null)

  const banner = renderers.renderPanelErrorBanner({ phase: 'error', message: '超时了' })
  assert.notEqual(banner, null)
  assert.equal(banner?.props?.role, 'alert', '失败横幅要是 alert')
  assert.match(textOfTree(banner), /会话面板读取失败：超时了/, '要带原因')
  assert.match(textOfTree(banner), /分类已退回内置表/, '要说清退化的后果')
  ;(findAllByType(banner, 'button')[0]?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['loadPanel']], '重试要重读面板状态')

  // 反向控制：message 是空的（`undefined` / 空白）不能渲染成「读取失败：undefined」。
  const bare = renderers.renderPanelErrorBanner({ phase: 'error', message: '   ' })
  assert.match(textOfTree(bare), /会话面板读取失败。/, '空原因要有兜底文案')
  assert.doesNotMatch(textOfTree(bare), /undefined/, '不许把 undefined 印到界面上')
})

test('工作台正文三支：没选来源 / 域失败 / 正常（含反向控制）', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  const workbuddy = { id: 'workbuddy', displayName: 'WorkBuddy', enabled: true }
  const renderers = makeRenderers(internals, { calls })

  // ① 一个来源都没勾：给「勾开关」的入口，不是「读失败」。
  const noActive = renderers.renderPanelBody({
    tabNow: 'expert',
    domainNow: { phase: 'ready', hasMore: false },
    rowsNow: [],
    cards: [],
    activeIdsNow: [],
    enabledNow: [workbuddy],
    loadingMore: false,
    loadedCount: 0,
  })
  assert.deepEqual(stateTitles(noActive), [], '没选来源不该是 StateBlock 三态之一')
  const enableFirst = findAllByType(noActive, 'button')[0]
  assert.equal(enableFirst?.props?.['data-enable-first'], 'workbuddy', '要能一键启用第一家')
  ;(enableFirst?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['applyActive', ['workbuddy']]], '点一下就把这家加进本会话')

  // ② 域读取失败：标题带页签名，重试推进 tick。
  calls.length = 0
  const domainFailed = renderers.renderPanelBody({
    tabNow: 'connector',
    domainNow: { phase: 'error', message: '连接被重置', hasMore: false },
    rowsNow: [],
    cards: [],
    activeIdsNow: ['workbuddy'],
    enabledNow: [workbuddy],
    loadingMore: false,
    loadedCount: 0,
  })
  assert.deepEqual(stateTitles(domainFailed), ['连接器 读取失败'], '标题要说清是哪一域')
  assert.match(textOfTree(domainFailed), /连接被重置/)
  ;(findAllByType(domainFailed, 'button')[0]?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['bumpTick']], '域失败的重试是推进 tick 重取')

  // ③ 正常：卡片摆出来，且没有「加载更多」时不摆胶囊。
  calls.length = 0
  const ok = renderers.renderPanelBody({
    tabNow: 'expert',
    domainNow: { phase: 'ready', hasMore: false, total: 0 },
    rowsNow: [],
    cards: ['CARD-A', 'CARD-B'],
    activeIdsNow: ['workbuddy'],
    enabledNow: [workbuddy],
    loadingMore: false,
    loadedCount: 2,
  })
  assert.match(textOfTree(ok), /CARD-A/, '卡片要摆出来')
  assert.equal(findAllByType(ok, 'button').length, 0, '没有下一页就一个按钮都不给')

  // 反向控制：卡片还是空的时候不能渲染成空白，要给「正在读取…」。
  const emptyCards = renderers.renderPanelBody({
    tabNow: 'expert',
    domainNow: { phase: 'ready', hasMore: false },
    rowsNow: [],
    cards: [],
    activeIdsNow: ['workbuddy'],
    enabledNow: [workbuddy],
    loadingMore: false,
    loadedCount: 0,
  })
  assert.deepEqual(stateTitles(emptyCards), ['正在读取…'], '还没卡就是加载态')
})

test('加载更多：只在 hasMore 时出现，计数用未过滤的已加载数', async () => {
  const internals = await loadInternals()
  const calls: unknown[][] = []
  const renderers = makeRenderers(internals, { calls })

  assert.equal(
    renderers.renderLoadMore({
      tabNow: 'expert',
      domainNow: { hasMore: false },
      loadingMore: false,
      loadedCount: 20,
    }),
    null,
    '没有下一页时整块不渲染',
  )

  // 已加载 20 条、总共 55 条：两个数都要说出来。
  const more = renderers.renderLoadMore({
    tabNow: 'skill',
    domainNow: { hasMore: true, total: 55 },
    loadingMore: false,
    loadedCount: 20,
  })
  assert.match(textOfTree(more), /已加载 20 \/ 55 项/, '要报已加载与总数')
  const btn = findAllByType(more, 'button')[0]
  assert.equal(btn?.props?.['data-load-more'], 'skill', '按钮要知道续哪一页')
  assert.equal(btn?.props?.disabled, false)
  ;(btn?.props?.onClick as () => void)()
  assert.deepEqual(calls, [['loadMore', 'skill']])

  // 反向控制：总数是 0（上游没给）时只印已加载数——「已加载 20 / 0 项」比不印更难懂。
  const unknownTotal = renderers.renderLoadMore({
    tabNow: 'skill',
    domainNow: { hasMore: true, total: 0 },
    loadingMore: false,
    loadedCount: 20,
  })
  assert.match(textOfTree(unknownTotal), /已加载 20 项/, '总数未知时只报已加载数')
  assert.doesNotMatch(textOfTree(unknownTotal), /\/\s*0/, '不许印出「/ 0」')

  // 反向控制：加载中要禁用按钮并换文案，且不能再触发第二次续页。
  calls.length = 0
  const busy = renderers.renderLoadMore({
    tabNow: 'skill',
    domainNow: { hasMore: true, total: 55 },
    loadingMore: true,
    loadedCount: 20,
  })
  const busyBtn = findAllByType(busy, 'button')[0]
  assert.equal(busyBtn?.props?.disabled, true, '加载中要禁用')
  assert.match(textOfTree(busyBtn), /加载中/, '加载中要有文字，不能只靠颜色')
})

test('十一个渲染器不在 SessionPanel 里再写一遍（静态守卫 + 反向控制）', () => {
  const panelSource = readFileSync(
    new URL('../src/client/session/session-panel.ts', import.meta.url),
    'utf8',
  )
  const renderersSource = readFileSync(
    new URL('../src/client/session/panel-renderers.ts', import.meta.url),
    'utf8',
  )

  // 反向控制：先证明扫描器抓得住——把「渲染器定义在 SessionPanel 内部」这种旧形状摆进来。
  const legacy = [
    'function SessionPanel(props) {',
    '  function renderWorkbenchItem(row, provider, activeIdsNow) {',
    '  function renderInlineAuthFor(provider, message) {',
    '  function renderSkillSections(provider, group, groupRows, activeIdsNow) {',
    '  function renderProviderSwitches(items, activeIdsNow) {',
    '  function renderProviderCard(provider, domainNow, rowsNow, activeIdsNow) {',
    '  function renderProviderCards(items, domainNow, rowsNow, activeIdsNow) {',
    '  function renderTabs(tabNow) {',
    '  function renderProviderGate(providersNow, enabledNow, noticeNow) {',
    '  function renderPanelErrorBanner(panelNow) {',
    '  function renderPanelBody(body) {',
    '  function renderLoadMore(body) {',
  ].join('\n')
  assert.equal(countLegacyShapes(legacy), 11, '扫描器要抓得住旧形状')

  assert.equal(countLegacyShapes(panelSource), 0, '渲染器不许再定义回 SessionPanel 里')
  // 工厂自己只声明一次（多于一次 = 又抄了一份）。
  assert.equal(countOccurrences(renderersSource, 'function createPanelRenderers('), 1)
  // 面板体只取它自己真要调的两个（`renderProviderCard` 与另外几个渲染器是工厂内部互相
  // 引用的，面板外再取一次就是死变量）。
  for (const name of ['renderProviderSwitches', 'renderProviderCards']) {
    assert.equal(
      countOccurrences(panelSource, 'const ' + name + ' = renderers.' + name),
      1,
      name + ' 应该只从 renderers 取一次',
    )
  }
  // 反向控制：这些只能由工厂内部调用（或面板体直接 `renderers.X(...)` 调一次），
  // 面板体里出现 `const/var X = renderers.X` 就是死别名。
  for (const name of [
    'renderWorkbenchItem',
    'renderInlineAuthFor',
    'renderSkillSections',
    'renderTabs',
    'renderProviderGate',
    'renderPanelErrorBanner',
    'renderPanelBody',
    'renderLoadMore',
  ]) {
    assert.equal(
      countOccurrences(panelSource, name + ' = renderers.' + name),
      0,
      name + ' 不该在面板体里另取一份（工厂内部直接用）',
    )
  }
  // 页签定义（含顺序）只能有一份：键盘漫游与渲染各读一份，改顺序就要改两处。
  assert.equal(countOccurrences(renderersSource, 'export const PANEL_TABS'), 1, '页签定义只写一处')
  assert.equal(
    countOccurrences(renderersSource + '\n' + panelSource, "{ id: 'connector', label: '连接器' }"),
    1,
    '页签字面量不许在体内再抄一份',
  )
})

function countOccurrences(source: string, needle: string): number {
  let count = 0
  let index = source.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = source.indexOf(needle, index + needle.length)
  }
  return count
}

/** `SessionPanel` 体内再定义这些渲染器的次数（切之前那份的形状）。 */
function countLegacyShapes(source: string): number {
  const start = source.indexOf('function SessionPanel(')
  if (start === -1) return 0
  const body = source.slice(start)
  const names = [
    'renderWorkbenchItem',
    'renderInlineAuthFor',
    'renderSkillSections',
    'renderProviderSwitches',
    'renderProviderCard',
    'renderProviderCards',
    'renderTabs',
    'renderProviderGate',
    'renderPanelErrorBanner',
    'renderPanelBody',
    'renderLoadMore',
  ]
  let count = 0
  for (const name of names) {
    const pattern = new RegExp('function\\s+' + name + '\\s*\\(', 'g')
    const hits = body.match(pattern)
    if (hits !== null) count += hits.length
  }
  return count
}
