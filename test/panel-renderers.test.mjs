import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

/**
 * 工作台三块渲染（`lib/client/70-session-panel.js` 的 `createPanelRenderers`）。
 *
 * 切它的理由是**可测性**：`SessionPanel` 原本是单函数一千多行，切之前任何一条交互
 * 都验不了——`test/hook-order.test.mjs` 只能保住「hook 不许写在条件 return 之后」
 * 这条底线，`test/two-screen-e2e.test.mjs` 只能验到「四块 / 页签在不在」。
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

/** 载入产物并取出渲染器工厂。 */
async function loadInternals() {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  globalThis.document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(
    typeof internals.createPanelRenderers,
    'function',
    'createPanelRenderers 应该被导出到 __internals',
  )
  return internals
}

/** 十三个「点了就记一笔」的动作桩。 */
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
  'pollInlineAuth',
  'cancelInlineAuth',
  'retryGroup',
  'applyActive',
]

function makeActions(calls) {
  const actions = {}
  for (const name of ACTION_NAMES) {
    actions[name] = function () {
      calls.push([name].concat(Array.prototype.slice.call(arguments)))
    }
  }
  return actions
}

/**
 * 把渲染结果摊平成节点数组。
 *
 * `h(...)` 返回的是普通对象（`{__vnode:true, type, props, children}`），不是 DOM
 * 节点，所以按 `props.children` 递归即可——不需要跑 harness 的渲染管线。
 */
function flatten(node, out) {
  if (node === null || node === undefined || node === true || node === false) return out
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
    return out
  }
  out.push(node)
  if (node.props !== undefined && node.props.children !== undefined) {
    flatten(node.props.children, out)
  }
  return out
}

/** 所有可见文本（拼成一串），断言文案时用。 */
function textOfTree(node) {
  const parts = []
  for (const child of flatten(node, [])) {
    if (typeof child === 'string' || typeof child === 'number') parts.push(String(child))
  }
  return parts.join(' ')
}

/**
 * 按**函数名**找组件节点。
 *
 * 不按 `internals.RowActions` 之类的引用比对：那三个组件没进 `__internals`，而为了让
 * 用例好写就往导出面加三个只被测试读的符号，正好是 `test/dead-exports.test.mjs` 想
 * 拦住的那类「看起来能用」的假接口。`h()` 的 `type` 就是组件函数本身，`name` 足够定位。
 */
function findAllByName(node, name) {
  return flatten(node, []).filter(function (child) {
    return child !== null && typeof child === 'object' && typeof child.type === 'function'
      ? child.type.name === name
      : false
  })
}

/** 树上所有 `Tag` 的文字（卡头的「已启用 / 本会话未启用」用它判）。 */
function tagsOf(node) {
  return findAllByName(node, 'Tag').map(function (child) {
    return textOfTree(child)
  })
}

/** 树上所有 `StateBlock` 的标题（空态 / 加载 / 出错三态都用它承载文案）。 */
function stateTitles(node) {
  return findAllByName(node, 'StateBlock').map(function (child) {
    return child.props.title
  })
}

function makeRenderers(internals, deps) {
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
  assert.equal(details[0].props.slug, 'pdf-tools', '冲突详情要按 slug 查')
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
  const groupOf = (skillMarket) => ({ status: 'ok', sources: { skillMarket: skillMarket } })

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
  assert.equal(selectedActions[0].props.selected, true, '当前选中的专家要标出来')
  assert.equal(selectedActions[0].props.providerActive, true, '启用状态来自 activeIdsNow')
  assert.equal(selectedActions[0].props.sessionDisabled, true, '停用状态来自 disabledConnectors')

  // 反向控制：换一组入参，三个标志必须跟着变——否则它们可能被写死成常量。
  const bare = makeRenderers(internals, {
    tab: 'expert',
    currentExpert: null,
    disabledConnectors: [],
  }).renderWorkbenchItem(row, provider, [])
  const bareActions = findAllByName(bare, 'RowActions')[0]
  assert.equal(bareActions.props.selected, false, '没选中就是 false')
  assert.equal(bareActions.props.providerActive, false, '未启用就是 false')
  assert.equal(bareActions.props.sessionDisabled, false, '没停用就是 false')
})

test('needs-config 走「先连一次」，ready 走授权流，onConnect 恒走先连一次', async () => {
  const internals = await loadInternals()
  const calls = []
  const base = {
    providerId: 'workbuddy',
    id: 'c1',
    displayName: '连接器',
    description: '',
    transport: 'stdio',
    tools: 3,
  }
  const renderers = makeRenderers(internals, { tab: 'connector', calls: calls })
  const needsConfig = Object.assign({}, base, { stateKey: 'needs-config' })
  const ready = Object.assign({}, base, { stateKey: 'ready' })

  findAllByName(
    renderers.renderWorkbenchItem(needsConfig, provider, ['workbuddy']),
    'RowActions',
  )[0].props.onAuthorize()
  assert.deepEqual(calls, [['openConnectorNeedsToken', needsConfig]], '需要配置时先连一次')

  // 反向控制：`ready` 走授权流，不是再连一次。
  calls.length = 0
  findAllByName(
    renderers.renderWorkbenchItem(ready, provider, ['workbuddy']),
    'RowActions',
  )[0].props.onAuthorize()
  assert.deepEqual(calls, [['authorizeConnector', ready]], '已就绪时走授权流')

  // `onConnect` 恒走 openConnectorNeedsToken（把端点挂进宿主 MCP），与 stateKey 无关。
  calls.length = 0
  findAllByName(
    renderers.renderWorkbenchItem(ready, provider, ['workbuddy']),
    'RowActions',
  )[0].props.onConnect()
  assert.deepEqual(calls, [['openConnectorNeedsToken', ready]])
})

test('内联认证框的 onPoll 读 ref 里的最新 loginId，没有就不发（含反向控制）', async () => {
  const internals = await loadInternals()
  const calls = []
  const inlineAuthRef = { current: {} }
  const renderers = makeRenderers(internals, {
    tab: 'skill',
    calls: calls,
    inlineAuthRef: inlineAuthRef,
  })

  // ① 还没有 loginId：一个请求都不发（发出去就是空轮询）。
  const box = renderers.renderInlineAuthFor(provider, null)
  const node = findAllByName(box, 'InlineAuthBox')[0]
  assert.equal(node.props.providerId, 'workbuddy', '认证框要知道是哪一家库')
  node.props.onPoll()
  assert.deepEqual(calls, [], '没有 loginId 时不该发轮询')

  // ② 反向控制：把 loginId 写进 ref 之后，**同一个节点**的回调就必须发——证明它读的是
  // `ref.current` 而不是创建时捕获的旧值。
  inlineAuthRef.current = { workbuddy: { loginId: 'login-1' } }
  node.props.onPoll()
  assert.deepEqual(calls, [['pollInlineAuth', 'workbuddy', 'login-1']])

  // ③ 空白 loginId（`'   '`）也按「没有」处理：`textOf` 会 trim。
  calls.length = 0
  inlineAuthRef.current = { workbuddy: { loginId: '   ' } }
  node.props.onPoll()
  assert.deepEqual(calls, [], '空白 loginId 不该发轮询')
})

test('来源开关组：开关态按 activeIds 现算，点击翻一位交给 applyActive（含反向控制）', async () => {
  const internals = await loadInternals()
  const calls = []
  const workbuddy = { id: 'workbuddy', displayName: 'WorkBuddy', enabled: true }
  const doubao = { id: 'doubao', displayName: '豆包', enabled: true }
  const renderers = makeRenderers(internals, { calls: calls })

  // ① 两个来源、只启用一个：成对的 `data-on` / `aria-checked` 必须跟着 activeIds 走。
  const switches = renderers.renderProviderSwitches([workbuddy, doubao], ['workbuddy'])
  assert.equal(switches.length, 2, '一家库一颗开关')
  assert.equal(switches[0].props['data-on'], 'true', '已启用的要亮')
  assert.equal(switches[0].props['aria-checked'], 'true', '可访问状态要同源')
  assert.equal(switches[1].props['data-on'], 'false', '未启用的要灭')
  assert.equal(switches[1].props['aria-checked'], 'false', '可访问状态要同源')
  assert.equal(switches[0].props.role, 'switch', '开关语义不能退化成按钮')

  // ② 点击翻这一位，整组交给 applyActive —— 不是就地改本地 state。
  // 注意 `toggleInList` 是**切换**：已启用时点一下会把它摘掉，这正是「关掉这一家」，
  // 所以期望值是去掉自己而不是只剩自己。
  switches[0].props.onClick()
  assert.deepEqual(calls, [['applyActive', []]], '点已启用的要把它摘掉')

  // ③ 反向控制：换一组 activeIds，同一个库的开关态必须跟着变。
  calls.length = 0
  const flipped = renderers.renderProviderSwitches([workbuddy, doubao], ['doubao'])
  assert.equal(flipped[0].props['data-on'], 'false', '换入参后要灭')
  assert.equal(flipped[1].props['data-on'], 'true', '换入参后要亮')
  flipped[0].props.onClick()
  assert.deepEqual(calls, [['applyActive', ['doubao', 'workbuddy']]], '从灭的一侧点要把这一位补上')
})

test('库卡：域的分支顺序与六种收场各说各的话（含反向控制）', async () => {
  const internals = await loadInternals()
  const calls = []
  const renderers = makeRenderers(internals, { tab: 'expert', calls: calls })
  const row = {
    providerId: 'workbuddy',
    id: 'expert-1',
    displayName: '数据工程师',
    description: '处理数据',
  }
  const domainOf = (groups) => ({ groups: groups })
  const groupOf = (patch) =>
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
    (node) => node.props !== undefined && node.props['data-retry-group'] !== undefined,
  )
  assert.equal(retry.props['data-retry-group'], 'workbuddy', '重试要带上是哪一家')
  retry.props.onClick()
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

test('三块渲染不在 SessionPanel 里再写一遍（静态守卫 + 反向控制）', () => {
  const source = readFileSync(new URL('../lib/client/70-session-panel.js', import.meta.url), 'utf8')

  // 反向控制：先证明扫描器抓得住——把「渲染器定义在 SessionPanel 内部」这种旧形状摆进来。
  const legacy = [
    'function SessionPanel(props) {',
    '  function renderWorkbenchItem(row, provider, activeIdsNow) {',
    '  function renderInlineAuthFor(provider, message) {',
    '  function renderSkillSections(provider, group, groupRows, activeIdsNow) {',
    '  function renderProviderSwitches(items, activeIdsNow) {',
    '  function renderProviderCard(provider, domainNow, rowsNow, activeIdsNow) {',
    '  function renderProviderCards(items, domainNow, rowsNow, activeIdsNow) {',
  ].join('\n')
  assert.equal(countLegacyShapes(legacy), 6, '扫描器要抓得住旧形状')

  assert.equal(countLegacyShapes(source), 0, '渲染器不许再定义回 SessionPanel 里')
  // 工厂自己只声明一次（多于一次 = 又抄了一份）。
  assert.equal(countOccurrences(source, 'function createPanelRenderers('), 1)
  // 面板体只取它自己真要调的两个（`renderProviderCard` 与另外三个渲染器是工厂内部互相
  // 引用的，面板外再取一次就是死变量——eslint 的 no-unused-vars 也会红）。
  for (const name of ['renderProviderSwitches', 'renderProviderCards']) {
    assert.equal(
      countOccurrences(source, 'var ' + name + ' = renderers.' + name),
      1,
      name + ' 应该只从 renderers 取一次',
    )
  }
  // 反向控制：那三个只能由工厂内部调用，面板体里出现 `var X = renderers.X` 就是死别名。
  for (const name of ['renderWorkbenchItem', 'renderInlineAuthFor', 'renderSkillSections']) {
    assert.equal(
      countOccurrences(source, 'var ' + name + ' = renderers.' + name),
      0,
      name + ' 不该在面板体里另取一份（工厂内部直接用）',
    )
  }
})

function countOccurrences(source, needle) {
  let count = 0
  let index = source.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = source.indexOf(needle, index + needle.length)
  }
  return count
}

/** `SessionPanel` 体内再定义这些渲染器的次数（切之前那份的形状）。 */
function countLegacyShapes(source) {
  const start = source.indexOf('function SessionPanel(props) {')
  if (start === -1) return 0
  const body = source.slice(start)
  const names = [
    'renderWorkbenchItem',
    'renderInlineAuthFor',
    'renderSkillSections',
    'renderProviderSwitches',
    'renderProviderCard',
    'renderProviderCards',
  ]
  let count = 0
  for (const name of names) {
    const pattern = new RegExp('function\\s+' + name + '\\s*\\(', 'g')
    const hits = body.match(pattern)
    if (hits !== null) count += hits.length
  }
  return count
}
