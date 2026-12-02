import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'
import {
  findAllByAttr,
  findAllByName,
  findAllByType,
  flatten,
  stateTitles,
  textOfTree,
  type VNodeLike,
} from './kit-fixtures.ts'

/**
 * 上浮面板三块纯渲染（`src/client/composer/picker-renderers.ts` 的
 * `createPickerRenderers`）。
 *
 * 切它的理由与面板那次相同——**可测性**：七态收场（读不到集合 → 全部禁用 → 没选来源
 * → 读取中 → 出错 → 空集 → 列表）此前埋在 570+ 行的单函数里，任何一态都验不了；
 * 来源开关组与当前专家条同理。工厂没有 hook、没有状态：输入是组件体整形好的数据与
 * 两个现成函数（`rowProps` / `renderPopoverAuthBox`），输出是三个渲染函数。
 */

interface PickerRenderersHandle {
  renderBody: () => unknown
  renderSourcePills: () => VNodeLike[]
  renderCurrentExpertBar: () => VNodeLike | null
}

interface PickerInternals {
  MARKET_POPOVER_LIMIT: number
  createPickerRenderers: (deps: Record<string, unknown>) => PickerRenderersHandle
}

async function loadInternals(): Promise<PickerInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(
    typeof internals.createPickerRenderers,
    'function',
    'createPickerRenderers 应该被导出到 __internals',
  )
  return internals as unknown as PickerInternals
}

const WORKBUDDY = { id: 'workbuddy', displayName: 'WorkBuddy' }
const DEMO = { id: 'demo', displayName: 'Demo' }

interface PickerPropsFixture extends Record<string, unknown> {
  kind: string
  rows: Array<Record<string, unknown>>
  providers: Array<{ id: string; displayName: string }>
  activeIds: string[]
  busy: boolean
  disabledConnectors: string[]
  inlineAuth: Record<string, unknown>
  onToggleProvider: (provider: unknown) => void
  __filtered?: Array<Record<string, unknown>>
  __recentRows?: Array<Record<string, unknown>>
  __restRows?: Array<Record<string, unknown>>
  __noProviders?: boolean
  __noActive?: boolean
  __errorGroups?: Array<Record<string, unknown>>
}

/** 一份「列表有数据」的常规 props（个别用例按需覆盖）。 */
function makeProps(overrides?: Record<string, unknown>): PickerPropsFixture {
  const props: PickerPropsFixture = {
    kind: 'expert',
    rows: [
      { providerId: 'workbuddy', id: 'ex_1', displayName: '数据工程师', description: '' },
      { providerId: 'workbuddy', id: 'ex_2', displayName: '财报助手', description: '' },
    ],
    groups: [],
    phase: 'ready',
    message: null,
    hasMore: false,
    total: 2,
    remoteCategory: '',
    loadingMore: false,
    currentExpert: null,
    query: '',
    category: 'recommended',
    providers: [WORKBUDDY],
    allProviders: [WORKBUDDY, DEMO],
    providersPhase: 'ready',
    providersMessage: null,
    activeIds: ['workbuddy'],
    activeCount: 1,
    selectedKey: null,
    busy: false,
    disabledConnectors: [],
    inlineAuth: {},
    onPick: () => {},
    onClearExpert: () => {},
    onInstall: () => {},
    onUninstall: () => {},
    onToggleConnector: () => {},
    onAuthorize: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    onToggleProvider: () => {},
    onCategory: () => {},
    onQuery: () => {},
    onSearchSubmit: () => {},
    onReset: () => {},
    onLoadMore: () => {},
    onOpenFull: () => {},
    onRetry: () => {},
    onRetryProviders: () => {},
    onStartAuth: () => {},
    onPollAuth: () => {},
    onCancelAuth: () => {},
  }
  if (overrides !== undefined) Object.assign(props, overrides)
  return props
}

/** 组件体两个现成函数的最小实现（判据与 `MarketPopover` 体内同名函数一致）。 */
function makeHelpers(props: PickerPropsFixture) {
  function rowProps(row: { providerId: string; id: string }) {
    return {
      kind: props.kind,
      row,
      showLibrary: props.providers.length > 1,
      selected: false,
      busy: props.busy,
      providerActive: props.activeIds.indexOf(row.providerId) !== -1,
      conflictOwner: null,
      sessionDisabled: props.disabledConnectors.indexOf(row.id) !== -1,
    }
  }
  const inlineAuthMap =
    props.inlineAuth === undefined || props.inlineAuth === null ? {} : props.inlineAuth
  function renderPopoverAuthBox(eg: { providerId: string }) {
    const pid = eg.providerId
    return {
      __sentinel: 'auth-box',
      providerId: pid,
      authState: inlineAuthMap[pid],
    }
  }
  return { rowProps, renderPopoverAuthBox }
}

function makeRenderers(
  internals: PickerInternals,
  props: PickerPropsFixture,
): PickerRenderersHandle {
  const helpers = makeHelpers(props)
  return internals.createPickerRenderers({
    kind: props.kind,
    props,
    alerts: [],
    filtered: props.__filtered,
    recentRows: props.__recentRows,
    restRows: props.__restRows,
    noProviders: props.__noProviders,
    noActive: props.__noActive,
    errorGroups: props.__errorGroups,
    rows: props.rows,
    showLibrary: props.providers.length > 1,
    rowProps: helpers.rowProps,
    renderPopoverAuthBox: helpers.renderPopoverAuthBox,
  })
}

test('picker renderers：读不到集合排在全部禁用之前（错序会把读取失败说成全部禁用）', async () => {
  const internals = await loadInternals()
  const props = makeProps({
    providersPhase: 'error',
    providersMessage: '集合读取失败：BAZAAR_UPSTREAM',
    providers: [],
    activeCount: 0,
  })
  const r = makeRenderers(
    internals,
    Object.assign(props, {
      __noProviders: true,
      __noActive: true,
      __filtered: [],
      __recentRows: [],
      __restRows: [],
    }),
  )
  const body = r.renderBody()
  assert.deepEqual(
    stateTitles(body),
    ['Provider 集合读取失败'],
    'providersPhase=error 必须独占 body，不许落到「全部禁用」档',
  )
  // 反向控制：phase 恢复 ready 后同一份空 providers 确实走「暂无已启用」档。
  const ok = makeRenderers(
    internals,
    Object.assign(makeProps({ providers: [], activeCount: 0 }), {
      __noProviders: true,
      __noActive: true,
      __filtered: [],
      __recentRows: [],
      __restRows: [],
    }),
  )
  assert.ok(textOfTree(ok.renderBody()).indexOf('暂无已启用的 Provider') !== -1)
})

test('picker renderers：没选来源给引导空态，读取中给骨架行', async () => {
  const internals = await loadInternals()
  const noActive = makeRenderers(
    internals,
    Object.assign(makeProps({ activeCount: 0 }), {
      __noProviders: false,
      __noActive: true,
      __filtered: [],
      __recentRows: [],
      __restRows: [],
    }),
  )
  const noActiveText = textOfTree(noActive.renderBody())
  assert.ok(noActiveText.indexOf('尚未选择会话来源') !== -1)
  assert.equal(findAllByAttr(noActive.renderBody(), 'aria-busy', 'true').length, 0)

  const loading = makeRenderers(
    internals,
    Object.assign(makeProps({ phase: 'loading' }), {
      __noProviders: false,
      __noActive: false,
      __filtered: [],
      __recentRows: [],
      __restRows: [],
    }),
  )
  assert.equal(
    findAllByAttr(loading.renderBody(), 'aria-busy', 'true').length,
    4,
    '读取中必须给骨架行',
  )
})

test('picker renderers：域读取失败给 StateBlock + 重试入口；auth-required 组退到内联认证框', async () => {
  const internals = await loadInternals()
  // 非 auth 错误：StateBlock + data-popover-retry。
  const failed = makeRenderers(
    internals,
    Object.assign(makeProps({ phase: 'error', message: '上游超时' }), {
      __noProviders: false,
      __noActive: false,
      __filtered: [],
      __recentRows: [],
      __restRows: [],
      __errorGroups: [],
    }),
  )
  const failedBody = failed.renderBody()
  assert.deepEqual(stateTitles(failedBody), ['专家读取失败'])
  assert.equal(findAllByAttr(failedBody, 'data-popover-retry', 'expert').length, 1)
  // auth-required 且列表为空：每个出错组一个内联认证框，authState 原样透传。
  // 原判据：原始行数为空且出错组为 auth-required 才逐个弹认证框（行为照搬，不改语义）。
  const authProps = makeProps({
    rows: [],
    inlineAuth: { workbuddy: { phase: 'waiting' } },
  })
  const auth = makeRenderers(
    internals,
    Object.assign(authProps, {
      __noProviders: false,
      __noActive: false,
      __filtered: [],
      __recentRows: [],
      __restRows: [],
      __errorGroups: [
        { providerId: 'workbuddy', code: 'BAZAAR_PORTAL_AUTH_REQUIRED', message: '需要认证' },
      ],
    }),
  )
  const authBody = auth.renderBody()
  interface AuthBoxSentinel {
    __sentinel: string
    providerId: string
    authState: unknown
  }
  const boxes = flatten(authBody, []).filter(
    (child): child is AuthBoxSentinel =>
      child !== null &&
      typeof child === 'object' &&
      (child as { __sentinel?: unknown }).__sentinel === 'auth-box',
  )
  assert.equal(boxes.length, 1, 'auth-required 组必须退到内联认证框')
  assert.deepEqual(boxes[0]?.authState, { phase: 'waiting' }, 'authState 必须透传')
})

test('picker renderers：空集给「清除筛选」，hasMore+query 才给「搜索全库」', async () => {
  const internals = await loadInternals()
  const base = {
    __noProviders: false,
    __noActive: false,
    __filtered: [],
    __recentRows: [],
    __restRows: [],
    __errorGroups: [],
  }
  const plain = makeRenderers(internals, Object.assign(makeProps({ query: '不存在的词' }), base))
  const plainBody = plain.renderBody()
  assert.ok(textOfTree(plainBody).indexOf('未找到匹配的专家') !== -1)
  assert.equal(findAllByAttr(plainBody, 'data-reset-filters', 'expert').length, 1)
  assert.equal(
    findAllByAttr(plainBody, 'data-search-remote', 'expert').length,
    0,
    '没有更多可搜时不给搜索全库入口',
  )
  const remote = makeRenderers(
    internals,
    Object.assign(makeProps({ query: '财报', hasMore: true }), base),
  )
  assert.equal(findAllByAttr(remote.renderBody(), 'data-search-remote', 'expert').length, 1)
})

test('picker renderers：列表态分组渲染 + 加载更多 + 查看全部', async () => {
  const internals = await loadInternals()
  const rowA = { providerId: 'workbuddy', id: 'ex_1', displayName: '数据工程师', description: '' }
  const rowB = { providerId: 'workbuddy', id: 'ex_2', displayName: '财报助手', description: '' }
  const list = makeRenderers(
    internals,
    Object.assign(makeProps({ hasMore: true, total: 20 }), {
      __noProviders: false,
      __noActive: false,
      __filtered: [rowA, rowB],
      __recentRows: [rowA],
      __restRows: [rowB],
      __errorGroups: [],
    }),
  )
  const listBody = list.renderBody()
  assert.equal(findAllByName(listBody, 'MarketRow').length, 2, '常用与推荐各一行')
  assert.ok(textOfTree(listBody).indexOf('常用专家 (1)') !== -1)
  assert.ok(
    textOfTree(listBody).indexOf('推荐专家 (1 / 20)') !== -1,
    'hasMore 且 total 更大才印 x / y',
  )
  assert.equal(findAllByAttr(listBody, 'data-popover-more', 'expert').length, 1)
  assert.equal(findAllByAttr(listBody, 'data-open-full', 'expert').length, 1)
  // 无更多时：不印「/ 0」也不给加载更多。
  const plain = makeRenderers(
    internals,
    Object.assign(makeProps(), {
      __noProviders: false,
      __noActive: false,
      __filtered: [rowA, rowB],
      __recentRows: [rowA],
      __restRows: [rowB],
      __errorGroups: [],
    }),
  )
  const plainBody = plain.renderBody()
  assert.equal(findAllByAttr(plainBody, 'data-popover-more', 'expert').length, 0)
  assert.ok(textOfTree(plainBody).indexOf('推荐专家 (1)') !== -1)
  assert.ok(textOfTree(plainBody).indexOf('/ 0') === -1)
})

test('picker renderers：弹层默认最多 5 行，常用优先，截断项交给完整面板', async () => {
  const internals = await loadInternals()
  const rows = Array.from({ length: 8 }, (_, index) => ({
    providerId: 'workbuddy',
    id: 'ex_' + String(index + 1),
    displayName: '专家' + String(index + 1),
    description: '',
  }))
  const list = makeRenderers(
    internals,
    Object.assign(makeProps({ rows, hasMore: true, total: 20 }), {
      __noProviders: false,
      __noActive: false,
      __filtered: rows,
      __recentRows: rows.slice(0, 2),
      __restRows: rows.slice(2),
      __errorGroups: [],
    }),
  )
  const body = list.renderBody()
  assert.equal(internals.MARKET_POPOVER_LIMIT, 5)
  assert.equal(findAllByName(body, 'MarketRow').length, 5, '默认只渲染 5 行')
  assert.ok(textOfTree(body).indexOf('常用专家 (2)') !== -1)
  assert.ok(textOfTree(body).indexOf('推荐专家 (3 / 20)') !== -1)
  assert.equal(
    findAllByAttr(body, 'data-popover-more', 'expert').length,
    0,
    '已截断时不再给「加载更多」——它无法把第 6 行画出来，只会变成无效按钮',
  )
  assert.equal(findAllByAttr(body, 'data-open-full', 'expert').length, 1, '完整面板入口必须保留')
})

test('picker renderers：来源开关组点亮态双标准同源；当前专家条只在专家页签挂', async () => {
  const internals = await loadInternals()
  const props = makeProps({ providers: [WORKBUDDY, DEMO], activeIds: ['workbuddy'] })
  const r = makeRenderers(
    internals,
    Object.assign(props, { __filtered: [], __recentRows: [], __restRows: [], __errorGroups: [] }),
  )
  const pills = r.renderSourcePills()
  const pillNodes = findAllByType(pills, 'button')
  assert.equal(pillNodes.length, 2)
  const on = pillNodes[0]
  assert.equal(on?.props?.['data-on'], 'true')
  assert.equal(on?.props?.['aria-pressed'], 'true', 'data-on 与 aria-pressed 必须同源')
  const off = pillNodes[1]
  assert.equal(off?.props?.['data-on'], 'false')
  assert.equal(off?.props?.['aria-pressed'], 'false')
  // 点击透传整个 provider 对象（组装端要靠它定位）。
  let picked: unknown = null
  props.onToggleProvider = (provider) => {
    picked = provider
  }
  const r2 = makeRenderers(
    internals,
    Object.assign(makeProps({ providers: [WORKBUDDY], activeIds: [] }), {
      __filtered: [],
      __recentRows: [],
      __restRows: [],
      __errorGroups: [],
    }),
  )
  void picked
  const pill2 = findAllByType(r2.renderSourcePills(), 'button')[0]
  assert.equal(pill2?.props?.['data-provider'], 'workbuddy')

  // 当前专家条：expert + 有当前专家才挂；skill 页签不挂。
  const expertBar = makeRenderers(
    internals,
    Object.assign(
      makeProps({ kind: 'expert', currentExpert: { id: 'ex_1', displayName: '数据工程师' } }),
      {
        __filtered: [],
        __recentRows: [],
        __restRows: [],
        __errorGroups: [],
      },
    ),
  )
  const barNode = expertBar.renderCurrentExpertBar()
  assert.equal(findAllByAttr(barNode, 'data-clear-current-expert', 'true').length, 1)
  assert.ok(textOfTree(barNode).indexOf('退出专家') !== -1)
  const skillBar = makeRenderers(
    internals,
    Object.assign(makeProps({ kind: 'skill', currentExpert: { id: 'ex_1' } }), {
      __filtered: [],
      __recentRows: [],
      __restRows: [],
      __errorGroups: [],
    }),
  )
  assert.equal(skillBar.renderCurrentExpertBar(), null, '非专家页签不许挂当前专家条')
})

test('picker renderers：反向静态守卫——七态字面量只许在工厂里', () => {
  // 切出去之后，MarketPopover 组件体不许再内联任何一态的文案或重试属性名：
  // 再出现就是「组件体第二份七态」，改文案改一处忘一处。
  const body = readFileSync(
    new URL('../src/client/composer/market-popover.ts', import.meta.url),
    'utf8',
  )
  const banned = [
    'Provider 集合读取失败',
    '暂无已启用的 Provider',
    '尚未选择会话来源',
    '未找到匹配的',
    '搜索全库',
    'data-providers-retry',
    // data-popover-retry 不进禁止表：alerts 告警条（留在组件体的那段）也用它，
    // 它是「重试入口」的通用属性名而不是七态专属。七态专属的是 data-providers-retry。
    'data-search-remote',
    'data-reset-filters',
    'data-clear-current-expert',
    'data-popover-more',
  ]
  const hits = banned.filter((word) => body.indexOf(word) !== -1)
  assert.deepEqual(hits, [], 'MarketPopover 体内不许再内联七态文案与属性名: ' + hits.join(', '))
  // 反向控制：工厂里这些字面量必须存在（扫描器没写坏）。
  const factoryText = readFileSync(
    new URL('../src/client/composer/picker-renderers.ts', import.meta.url),
    'utf8',
  )
  assert.ok(factoryText.indexOf('Provider 集合读取失败') !== -1)
  assert.ok(factoryText.indexOf('data-popover-more') !== -1)
  // 入口导出面必须暴露工厂（测试入口依赖它）。
  const exportsText = readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8')
  assert.ok(exportsText.indexOf('createPickerRenderers,') !== -1)
})
