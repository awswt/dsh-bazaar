/**
 * 屏 B：完整面板（工作台）顶层组件。
 *
 * 三个域页签（专家 / 技能 / 连接器）共用同一份 provider 开关组；开关写的是
 * **本会话**的活跃集（`providers/active`），不是设置页的全局开关——后者只在屏 A 拨。
 */
import type { ChangeEvent, Key, KeyboardEvent, ReactElement } from 'react'
import { ConnectorAuthDialog, openConfirmDialog } from '../components/dialogs.ts'
import { searchIcon } from '../components/icons.ts'
import { Notice, Tag } from '../components/primitives.ts'
import { messageOf, type ClientRecord } from '../core/http.ts'
import { React, h } from '../core/react.ts'
import { openTimerScope } from '../core/scopes.ts'
import {
  categoriesFor,
  disabledIdsOf,
  domainFailed,
  domainState,
  fetchDomain,
  filterRows,
  reloadOnCategory,
  rowsOf,
  supportsRemoteSearch,
} from '../domain/market-state.ts'
import {
  activeProviderIds,
  consumePendingEnabledProviders,
  onProvidersChanged,
} from '../domain/provider-selection.ts'
import type { CurrentExpertLike, RecentKindId } from '../domain/recent.ts'
import { useMarketActions } from '../hooks/market-actions.ts'
import {
  useActiveSwitcher,
  usePanelLoader,
  useProviderLoaders,
  useScreenCore,
} from '../hooks/screen-core.ts'
import { useSessionPanelDomain } from '../hooks/session-domain.ts'
import { createPanelRenderers, type PanelProviderItem } from './panel-renderers.ts'

type DomElementAttrs = Record<string, unknown> & {
  key?: Key | null
}

/**
 * 面板自己的定时器作用域（登录续跑 + 连接器授权轮询）。
 *
 * 卸载时只停这里登记的表项。键前缀不再散落在每个调用点：键由作用域拼、停也由
 * 作用域停，跨屏误停从「靠自觉」变成「接口上做不到」。连接器授权的键原本以
 * `connector-auth:panel:` 为前缀，现在统一挂在 `inline-panel:` 作用域下的
 * `connector-auth:` 子键——作用域只认自己的前缀，一个 stopAll 就够。
 */
const panelScope = openTimerScope('inline-panel:')

export interface SessionPanelProps {
  sessionId?: string | null
  initialTab?: RecentKindId
  onStateChange?: (payload: ClientRecord | null) => void
  onGotoSettings?: () => void
}

export function SessionPanel(props: SessionPanelProps): ReactElement {
  const tabPair = React.useState<RecentKindId>(
    props.initialTab === undefined ? 'expert' : props.initialTab,
  )
  const tab = tabPair[0]
  const setTab = tabPair[1]
  const queryPair = React.useState<string>('')
  const query = queryPair[0]
  const setQuery = queryPair[1]
  // 分类与搜索都只在本地筛（`filterRows`），不发新请求：面板是即时过滤的，
  // 每敲一个字都回一趟服务端会让「多库并列」变成一串互相打断的请求。
  const categoryPair = React.useState<string>('')
  const category = categoryPair[0]
  const setCategory = categoryPair[1]
  // 「骨架 state 段」（停用表 / 忙标志 / 提示条 / 重取计数 / 确认框 / 自动激活
  // ref / 提示条作用域 / 翻页 loadingMore + 搜索防抖）在 `useScreenCore()`：
  // 抽之前这段样板在两个屏体内逐字重复。
  const core = useScreenCore({ loadingMore: true })
  const disabledConnectors = core.disabledConnectors
  const setDisabledConnectors = core.setDisabledConnectors
  const busy = core.busy
  const setBusy = core.setBusy
  const notice = core.notice
  const tick = core.tick
  const setTick = core.setTick
  const loadingMore = core.loadingMore
  const setLoadingMore = core.setLoadingMore
  const searchDebounce = core.searchDebounce
  const confirmRequest = core.confirmRequest
  const setConfirm = core.setConfirm
  const noticeScope = core.noticeScope
  const showNotice = core.showNotice
  // providers 集合与 panel 信封也归 `useScreenCore`：两屏头部这两段 state 逐字相同，此处只解构。
  const providers = core.providers
  const setProviders = core.setProviders
  const panel = core.panel
  const setPanel = core.setPanel

  // 「读面板状态」走 `usePanelLoader()`；本屏多注入 `onStateChange`
  // （把同一份 payload 往上传，胶囊不传——内嵌面板自己带回调）。
  const loadPanel = usePanelLoader({
    sessionId: props.sessionId,
    setPanel,
    onStateChange: props.onStateChange,
  }).load

  // 「切换本会话启用的库」与「读 Provider 集合」都走 `screen-core.ts` 的 hook：
  // 本屏没有域缓存要清（换库靠 `activeKey` 变化触发重取），所以 `useActiveSwitcher`
  // 不传 `resetDomains`；换会话重置已归 `useProviderLoaders` 内部。
  const applyActive = useActiveSwitcher({
    sessionId: props.sessionId,
    setProviders,
    setTick,
    showNotice,
  }).apply
  const loadProviders = useProviderLoaders({
    sessionId: props.sessionId,
    setProviders,
    applyActive,
  }).loadProviders

  // 「动作装配线」（四个 kit + 两个授权 state + toggleConnector）与胶囊共用
  // `useMarketActions()`：本屏差异只剩注入闭包——三个 refresh（递增 tick）、
  // 无 labelOf（提示只报专家名）、无 onAuthorized / onEnabled（不记「常用」）。
  const actions = useMarketActions({
    scope: panelScope,
    sessionId: props.sessionId,
    providers,
    showNotice,
    setBusy,
    setConfirm,
    setDisabledConnectors,
    refreshInlineAuth: () => {
      setTick((previous) => previous + 1)
    },
    refreshExpert: () => {
      // tick 同时驱动 /state 与当前域重取；这里不再额外 await 一次 loadPanel，
      // 否则一次专家动作会连发两遍 /state。
      setTick((previous) => previous + 1)
    },
    refreshSkill: () => {
      setTick((previous) => previous + 1)
    },
    refreshConnector: () => {
      setTick((previous) => previous + 1)
    },
    readDisabledConnectors: () => disabledConnectors,
  })
  const inlineAuth = actions.inlineAuth
  const connectorAuth = actions.connectorAuth
  const pollCurrentInlineAuth = actions.inlineAuthKit.pollCurrentInlineAuth
  const startInlineAuth = actions.inlineAuthKit.startInlineAuth
  const cancelInlineAuth = actions.inlineAuthKit.cancelInlineAuth

  const activeKey = activeProviderIds(providers).join(',') + '#' + String(tick)

  // 「单域取数线」（单份 domain + 远端搜索 + 加载更多 + 单库重试 + 授权后只刷连接器域）
  // 在 `useSessionPanelDomain()`：本屏差异只剩注入项——`readLoadingMore` / `setLoadingMore`
  // 归组件体（翻页胶囊渲染要读 loadingMore），停用表回写经 `onDisabledIds` 注入。
  const panelDomain = useSessionPanelDomain({
    sessionId: props.sessionId,
    tab,
    providers,
    showNotice,
    readLoadingMore: () => loadingMore,
    setLoadingMore,
    onDisabledIds: setDisabledConnectors,
  })
  const domain = panelDomain.domain
  const setDomain = panelDomain.setDomain
  const domainRef = panelDomain.domainRef
  const runRemoteSearch = panelDomain.runRemoteSearch
  const loadMore = panelDomain.loadMore
  const retryGroup = panelDomain.retryGroup
  const refreshConnectorDomain = panelDomain.refreshConnectorDomain

  React.useEffect(
    () => () => {
      panelScope.stopAll()
      searchDebounce.cancel()
      noticeScope.clear()
    },
    [noticeScope, searchDebounce],
  )

  const prevSessionRef = React.useRef<string | null | undefined>(props.sessionId)

  React.useEffect(() => {
    if (prevSessionRef.current === props.sessionId) return
    prevSessionRef.current = props.sessionId
    setDisabledConnectors([])
    setDomain(domainState('loading'))
    setPanel({ phase: 'loading', data: null, message: null })
  }, [props.sessionId, setDisabledConnectors, setDomain, setPanel])

  React.useEffect(() => {
    void loadProviders()
  }, [loadProviders])

  React.useEffect(() => {
    return onProvidersChanged(() => {
      void loadProviders()
      void loadPanel({ fresh: true })
    })
  }, [loadPanel, loadProviders])

  React.useEffect(() => {
    if (providers.phase !== 'ready') return
    const enabledIds = (providers.items as unknown as PanelProviderItem[])
      .filter((item) => item.enabled !== false)
      .map((item) => String(item.id ?? ''))
      .filter((id) => id !== '')
    const currentActive = activeProviderIds(providers)
    const toAdd = consumePendingEnabledProviders(enabledIds, currentActive)
    if (toAdd.length === 0) return
    void applyActive(currentActive.concat(toAdd), { silent: true })
  }, [applyActive, providers])

  React.useEffect(() => {
    // 与胶囊同一口径：首次可吃 /state 汇总缓存；动作后的 tick 必须拿新数。
    void loadPanel({ fresh: tick > 0 })
  }, [loadPanel, tick])

  React.useEffect(() => {
    if (providers.phase !== 'ready') return undefined
    const ids = activeProviderIds(providers)
    if (ids.length === 0) {
      setDomain(domainState('ready'))
      return undefined
    }
    let cancelled = false
    setDomain(domainState('loading'))
    void fetchDomain(tab, props.sessionId, ids).then(
      (result) => {
        if (cancelled === true) return
        setDomain(result)
        // 无条件写回：空数组也是答案（「当前没有停用项」）。只在「读到数组时」
        // 写回会让旧表在切库后继续生效，把新库的行误标成「本会话停用」。
        if (tab === 'connector') setDisabledConnectors(disabledIdsOf(result))
      },
      (error: unknown) => {
        if (cancelled === true) return
        setDomain((previous) => domainFailed(previous, messageOf(error)))
      },
    )
    return () => {
      cancelled = true
    }
  }, [activeKey, props.sessionId, tab, providers.phase, providers.activeProviders])

  // 四个 kit 与 toggleConnector 已经在组件体上方的 `useMarketActions()` 里装配；
  // 这里只把两屏消费面要用到的动作解出来。
  const expertActions = actions.expertActions
  const pickExpert = expertActions.pickExpert
  const clearExpert = expertActions.clearExpert
  const installSkill = actions.skillActions.installSkill
  const requestUninstallSkill = actions.skillActions.requestUninstallSkill

  // 断开不可逆（卸挂载 + 删令牌），确认框与执行都在 `connector-auth.ts`。
  const requestDisconnectConnector = actions.connectorAuthKit.requestDisconnectConnector

  const authorizeConnector = actions.connectorAuthKit.authorizeConnector
  const openConnectorNeedsToken = actions.connectorAuthKit.openConnectorNeedsToken
  const toggleConnector = actions.toggleConnector

  const activeIds = activeProviderIds(providers)
  const allProviders = providers.items as unknown as PanelProviderItem[]
  const enabledProviders = allProviders.filter((item) => item.enabled !== false)
  const rawExpert = panel.phase === 'error' || panel.data === null ? null : panel.data.expert
  const currentExpert: CurrentExpertLike | null =
    rawExpert !== null && rawExpert !== undefined && typeof rawExpert === 'object'
      ? (rawExpert as CurrentExpertLike)
      : null
  const rows = filterRows(tab, rowsOf(tab, domain), query, category, disabledConnectors)

  // 纯渲染工厂（`panel-renderers.ts`）：输入是页签 + 行数据 + 已装配的回调，输出是 h(...)。
  const renderers = createPanelRenderers({
    tab,
    busy,
    currentExpert,
    disabledConnectors,
    enabledProviders,
    allProviders,
    inlineAuth,
    actions: {
      pickExpert,
      clearExpert,
      installSkill,
      requestUninstallSkill,
      toggleConnector,
      authorizeConnector,
      openConnectorNeedsToken,
      requestDisconnectConnector,
      startInlineAuth,
      // 手动补轮询走 kit 的 `pollCurrentInlineAuth`——它自己经 `getCurrent` 读最新槽
      // 并判 loginId，工厂不再需要 `inlineAuthRef`，也不再手抄那段判空。
      pollCurrentInlineAuth,
      cancelInlineAuth,
      // retryGroup 从 hook 返回值直取，工厂两个重试入口（内联认证框与库卡错误分区）都走它。
      retryGroup,
      applyActive,
      // 下面六个是「工厂出形状、面板给动作」，工厂自己不持状态。
      setTab,
      loadProviders,
      loadPanel,
      loadMore,
      showNotice,
      // 能不能跳设置页要**先算成布尔**再传：渲染期调一次 `onGotoSettings()`
      // 就是在渲染里执行副作用，跳转回调真去切路由时会把这次渲染打断。
      canGotoSettings: typeof props.onGotoSettings === 'function',
      gotoSettings: () => {
        if (typeof props.onGotoSettings === 'function') props.onGotoSettings()
      },
      bumpTick: () => {
        setTick((previous) => previous + 1)
      },
    },
  })
  const renderProviderSwitches = renderers.renderProviderSwitches
  const renderProviderCards = renderers.renderProviderCards
  const switches = renderProviderSwitches(enabledProviders, activeIds)
  const cards = renderProviderCards(enabledProviders, domain, rows, activeIds)

  // 「集合还没读到 / 读取失败 / 一家都没启用」三种前置态的渲染在工厂里
  // （`renderProviderGate`）——它们与工作台正文互斥，留在体内就是三段落早返回，
  // 每加一种前置态就要再插一段。
  if (
    providers.phase === 'loading' ||
    providers.phase === 'error' ||
    enabledProviders.length === 0
  ) {
    return renderers.renderProviderGate(providers, enabledProviders, notice)
  }
  const panelErrorBanner = renderers.renderPanelErrorBanner(panel)

  const searchInputAttrs: DomElementAttrs = {
    type: 'search',
    'data-modal-search': 'true',
    'aria-label': '在当前工作台筛选',
    placeholder:
      domain.hasMore === true ? '搜索全库或本地筛选（回车立即搜）…' : '在当前工作台筛选…',
    value: query,
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const nextVal = event.target.value
      setQuery(nextVal)
      if (supportsRemoteSearch(tab, domainRef.current) === true) {
        searchDebounce.schedule(() => {
          void runRemoteSearch(nextVal, category)
        })
      }
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter' && (tab === 'expert' || tab === 'skill')) {
        searchDebounce.cancel()
        void runRemoteSearch(query, category)
      }
    },
  }

  return h(
    'div',
    { className: 'bz-session-root' },
    panelErrorBanner,
    h(
      'div',
      { className: 'bz-modal__nav' },
      renderers.renderTabs(tab),
      h(
        'div',
        { className: 'bz-provider-switches', role: 'group', 'aria-label': '本会话来源开关' },
        switches,
      ),
    ),
    h(
      'div',
      { className: 'bz-modal__toolbar' },
      h('label', { className: 'bz-search-box' }, searchIcon(13), h('input', searchInputAttrs)),
      categoriesFor(tab, panel.data).length > 0
        ? h(
            'div',
            { className: 'bz-domain-tabs', role: 'group', 'aria-label': '在当前工作台内分类筛选' },
            categoriesFor(tab, panel.data).map((item) => {
              const on = category === item.id
              const categoryAttrs: DomElementAttrs = {
                key: item.id === '' ? 'all' : item.id,
                type: 'button',
                className: 'bz-domain-tab',
                'data-on': on === true ? 'true' : 'false',
                'aria-pressed': on === true ? 'true' : 'false',
                'data-category-tab': item.id,
                onClick: () => {
                  setCategory(item.id)
                  if (reloadOnCategory(tab, item.id, domainRef.current) === true) {
                    void runRemoteSearch(query, item.id)
                  }
                },
              }
              return h('button', categoryAttrs, item.label)
            }),
          )
        : null,
      h(Tag, { kind: 'muted' }, '会话隔离 · 关闭面板保留当前选择'),
    ),
    h(
      'div',
      {
        className: 'bz-modal__body',
        role: 'tabpanel',
        id: 'bz-tabpanel-' + tab,
        'aria-labelledby': 'bz-tab-' + tab,
        // 面板要可聚焦：页签切换后读屏焦点需要落进新面板，否则仍停在被点掉的
        // 页签上，用户听到的是「已选中」却读不到内容。
        tabIndex: -1,
      },
      renderers.renderPanelBody({
        tabNow: tab,
        domainNow: domain,
        rowsNow: rows,
        cards,
        activeIdsNow: activeIds,
        enabledNow: enabledProviders,
        loadingMore,
        loadedCount: rowsOf(tab, domain).length,
      }),
    ),
    h(Notice, { notice }),
    // 弹层接线在 `connector-auth.ts` 的 `authDialogProps()` 一处（两屏原先各写
    // 一遍且 `onClose` 已经分叉）；这一屏的差异只有「关掉后刷哪一域」。
    h(
      ConnectorAuthDialog,
      actions.connectorAuthKit.authDialogProps(connectorAuth, {
        afterClose: refreshConnectorDomain,
      }),
    ),
    openConfirmDialog(confirmRequest, setConfirm),
  )
}
