/**
 * 输入栏入口（ComposerEntry）：三个单行胶囊（专家 / 技能 / 连接器）+ 完整面板入口。
 */
import type { ReactElement, ReactNode } from 'react'
import { ConnectorAuthDialog, openConfirmDialog } from '../components/dialogs.ts'
import { chevronIcon, gridIcon, kindIcon } from '../components/icons.ts'
import { Notice } from '../components/primitives.ts'
import { textOf } from '../core/format.ts'
import type { ClientRecord } from '../core/http.ts'
import { React, createPortal, h } from '../core/react.ts'
import { openTimerScope } from '../core/scopes.ts'
import {
  categoriesFor,
  hasRemoteFilter,
  reloadOnCategory,
  rowsOf,
  supportsRemoteSearch,
  type DomainState,
} from '../domain/market-state.ts'
import {
  activeProviderIds,
  domainMap,
  patchMapState,
  toggleInList,
} from '../domain/provider-selection.ts'
import { itemKey, rememberRecent, type RecentKindId } from '../domain/recent.ts'
import { useComposerMarket } from '../hooks/composer-market.ts'
import { useMarketActions } from '../hooks/market-actions.ts'
import { popoverPortalStyle, usePopoverAnchor } from '../hooks/popover-anchor.ts'
import {
  useActiveSwitcher,
  usePanelLoader,
  useProviderLoaders,
  useScreenCore,
} from '../hooks/screen-core.ts'
import { MarketPopover } from './market-popover.ts'
import { DialogBoundary, PickerDialog } from './picker-dialog.ts'
import type { PickerCurrentExpert, PickerProviderItem } from './picker-renderers.ts'

export interface ComposerEntryProps {
  sessionId?: string | null
}

interface PillDef {
  id: RecentKindId
  label: string
  sub: string
  count: number
}

function patchKindMap<T>(
  previous: Record<RecentKindId, T>,
  key: RecentKindId,
  value: T,
): Record<RecentKindId, T> {
  return patchMapState(previous, key, value) as Record<RecentKindId, T>
}

function isEnabledProvider(item: ClientRecord): item is ClientRecord & PickerProviderItem {
  return item.enabled !== false
}

/**
 * 胶囊自己的定时器作用域（登录续跑 + 连接器授权轮询）。
 *
 * 与面板同构：键由作用域拼、停由作用域停。此前两处 `stopTimersByPrefix` 靠
 * `inline-pop:` / `connector-auth:pop:` 两个前缀各停一次，漏写一个前缀就会在
 * 卸载后继续轮询——现在只有一个 `stopAll()`。
 */
const popScope = openTimerScope('inline-pop:')

/**
 * 输入栏入口：三个单行胶囊（专家 / 技能 / 连接器）+ 完整面板入口。
 *
 * 数据全部在组件内取一次并缓存：切换分类只是换一份已取到手的行，不再发请求。
 * 唯一的例外是「本会话来源开关」——它写服务端，写完整份重取。
 */
export function ComposerEntry(props: ComposerEntryProps): ReactElement {
  const openPair = React.useState(false)
  const open = openPair[0]
  const setOpen = openPair[1]
  const fullTabPair = React.useState<RecentKindId>('expert')
  const fullTab = fullTabPair[0]
  const setFullTab = fullTabPair[1]
  const kindPair = React.useState<RecentKindId | null>(null)
  const kind = kindPair[0]
  const setKind = kindPair[1]
  // 「骨架 state 段」（停用表 / 忙标志 / 提示条 / 重取计数 / 确认框 / 自动激活
  // ref / 提示条作用域）在 `hooks/screen-core.ts` 的 `useScreenCore()`。
  const core = useScreenCore()
  const disabledConnectors = core.disabledConnectors
  const setDisabledConnectors = core.setDisabledConnectors
  const busy = core.busy
  const setBusy = core.setBusy
  const notice = core.notice
  const tick = core.tick
  const setTick = core.setTick
  const confirmRequest = core.confirmRequest
  const setConfirm = core.setConfirm
  const noticeScope = core.noticeScope
  const showNotice = core.showNotice
  const providers = core.providers
  const setProviders = core.setProviders
  const panel = core.panel
  const setPanel = core.setPanel
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  const popoverRef = React.useRef<HTMLDivElement | null>(null)
  const kindRef = React.useRef<RecentKindId | null>(kind)
  kindRef.current = kind

  // 「动作装配线」（四个 kit + 两个授权 state + toggleConnector）在 `useMarketActions()`。
  // 闭包里的 `setDomains` / `loadDomain` / `loadPanel` 是惰性引用（hook 只在
  // 事件回调里调用它们），声明顺序在后面不影响这里。
  const actions = useMarketActions({
    scope: popScope,
    sessionId: props.sessionId,
    providers,
    showNotice,
    setBusy,
    setConfirm,
    setDisabledConnectors,
    refreshInlineAuth: () => {
      setDomains(domainMap<DomainState | null>(null))
      setTick((previous) => previous + 1)
    },
    refreshExpert: () => {
      setDomains(domainMap<DomainState | null>(null))
      return loadPanel()
    },
    refreshSkill: () => loadDomain('skill'),
    refreshConnector: () => loadDomain('connector'),
    // 与工作台同一份实现：胶囊只多「提示里带上库名」——同一屏里可能挂着多家的专家，只报专家名分不清。
    labelOf: (row) => textOf(row.providerName) + ' · ' + textOf(row.name),
    onAuthorized: (row) => {
      rememberRecent('connector', row)
    },
    onEnabled: (row) => {
      rememberRecent('connector', row)
    },
    readDisabledConnectors: () => disabledConnectors,
  })
  const inlineAuth = actions.inlineAuth
  const connectorAuth = actions.connectorAuth
  const pollCurrentInlineAuth = actions.inlineAuthKit.pollCurrentInlineAuth
  const startInlineAuth = actions.inlineAuthKit.startInlineAuth
  const cancelInlineAuth = actions.inlineAuthKit.cancelInlineAuth

  // 「市场浏览线」（三域缓存 + 取数 + 翻页 + 防抖）在 `useComposerMarket()`。
  const market = useComposerMarket({
    sessionId: props.sessionId,
    providers,
    kind,
    showNotice,
    onDisabledIds: setDisabledConnectors,
  })
  const domains = market.domains
  const setDomains = market.setDomains
  const domainsRef = market.domainsRef
  const queryMap = market.queryMap
  const setQueryMap = market.setQueryMap
  const categoryMap = market.categoryMap
  const setCategoryMap = market.setCategoryMap
  const loadingMore = market.loadingMore
  const loadDomain = market.loadDomain
  const loadMoreFor = market.loadMoreFor
  const domainReloader = market.domainReloader
  const searchDebounce = market.searchDebounce

  const applyActive = useActiveSwitcher({
    sessionId: props.sessionId,
    setProviders,
    setTick,
    showNotice,
    resetDomains: () => {
      setDomains(domainMap<DomainState | null>(null))
    },
  }).apply
  const loadProviders = useProviderLoaders({
    sessionId: props.sessionId,
    setProviders,
    applyActive,
  }).loadProviders
  const loadPanel = usePanelLoader({
    sessionId: props.sessionId,
    setPanel,
  }).load

  React.useEffect(() => {
    return () => {
      // 定时器分线清：popScope / noticeScope 留在组件体，搜索防抖随
      // 「市场浏览线」搬进了 `useComposerMarket`，在 hook 自己的卸载里 cancel。
      popScope.stopAll()
      noticeScope.clear()
    }
  }, [noticeScope])

  React.useEffect(() => {
    void loadProviders()
    void loadPanel()
  }, [loadPanel, loadProviders, tick])

  // 上浮面板的锚点测量、Esc 与点击外部收起（`usePopoverAnchor`）。
  const anchor = usePopoverAnchor(kind !== null, setKind, {
    hostRef,
    popoverRef,
  })

  const pickExpert = actions.expertActions.pickExpert
  const clearExpert = actions.expertActions.clearExpert
  const installSkill = actions.skillActions.installSkill
  const requestUninstallSkill = actions.skillActions.requestUninstallSkill
  const connectorAuthKit = actions.connectorAuthKit
  const requestDisconnectConnector = connectorAuthKit.requestDisconnectConnector
  const authorizeConnector = connectorAuthKit.authorizeConnector
  const openConnectorNeedsToken = connectorAuthKit.openConnectorNeedsToken
  const toggleConnector = actions.toggleConnector

  const enabledProviders: PickerProviderItem[] =
    providers.phase === 'ready' ? providers.items.filter(isEnabledProvider) : []
  const activeIds = activeProviderIds(providers).slice()
  const panelData = panel.data
  const experts: PickerCurrentExpert[] =
    panelData !== null && Array.isArray(panelData.experts)
      ? (panelData.experts as PickerCurrentExpert[])
      : []
  const rawExpert = panelData !== null ? panelData.expert : null
  const currentExpert: PickerCurrentExpert | null =
    rawExpert !== null && rawExpert !== undefined && typeof rawExpert === 'object'
      ? (rawExpert as PickerCurrentExpert)
      : null
  const selectedKey =
    currentExpert !== null ? itemKey(currentExpert.providerId, currentExpert.id) : null
  const activeDomain = kind === null ? null : domains[kind]
  const skillRows = rowsOf('skill', domains.skill)
  const installedSkillCount = skillRows.filter((row) => row.installed === true).length
  // 胶囊上的「已选技能」必须读 `/state.installedSkillCount`，不能读技能市场域的
  // `installed` 行：后者只在打开技能浮层时才加载，切会话/首次渲染时恒为 0，
  // 于是出现「切会话后技能计数丢失、点一下技能按钮才变回 2」的假象。
  // 注意不能用 `state.skillCount`：那是当前生效的技能名（含专家继承的 5 个），
  // 与胶囊要表达的「已安装技能数」不是同一个口径。
  const selectedSkillCount =
    panelData !== null && typeof panelData.installedSkillCount === 'number'
      ? panelData.installedSkillCount
      : installedSkillCount
  const connectorRows = rowsOf('connector', domains.connector)
  const connectedCount = connectorRows.filter(
    (row) => row.connected === true && disabledConnectors.indexOf(row.id) === -1,
  ).length
  // 单个专家时副标题要显示它，而不是「1」——否则「当前选了哪个」在看板上无迹可寻。
  const soleExpert = experts.length === 1 ? experts[0] : undefined
  const soleExpertName =
    soleExpert !== undefined
      ? textOf(soleExpert.displayName === undefined ? soleExpert.id : soleExpert.displayName)
      : ''
  const expertSub =
    panel.phase === 'error'
      ? '读取失败'
      : experts.length === 0
        ? ''
        : experts.length === 1
          ? soleExpertName
          : String(experts.length)
  const pillDefs: PillDef[] = [
    { id: 'expert', label: '专家', sub: expertSub, count: experts.length },
    {
      id: 'skill',
      label: '技能',
      sub: selectedSkillCount > 0 ? String(selectedSkillCount) : '',
      count: selectedSkillCount,
    },
    {
      id: 'connector',
      label: '连接器',
      sub: connectedCount > 0 ? String(connectedCount) : '',
      count: connectedCount,
    },
  ]
  const pills = pillDefs.map((item) => {
    // 集合读失败时三个胶囊的数字全是 0（`activeIds` 为空、各域也压根没去取），
    // 于是它们看起来和「用户什么都没选」一模一样。这里把副标题换成文字「读取失败」，
    // 让「读不到」和「空」在没点开面板时也能分开——颜色只做辅助，字必须在。
    //
    // 专家这一个还要单独看 `panel.phase`：它读的是另一条路由（`ROUTES.state`），
    // Provider 集合读到了、面板读失败的情形完全可能出现。只按 `providers.phase` 判
    // 会让「专家列表读失败」显示成一个诚实的空字符串。
    const failed = providers.phase === 'error' || (item.id === 'expert' && panel.phase === 'error')
    const sub = failed === true ? '读取失败' : item.sub
    return h(
      'button',
      {
        key: item.id,
        type: 'button',
        className: 'bz-pill-btn',
        'data-kind': item.id,
        'data-active': kind === item.id ? 'true' : 'false',
        'data-providers-error': providers.phase === 'error' ? 'true' : 'false',
        'data-panel-error': item.id === 'expert' && panel.phase === 'error' ? 'true' : 'false',
        'data-has-selection': item.count > 0 ? 'true' : 'false',
        'aria-expanded': kind === item.id ? 'true' : 'false',
        'aria-label':
          item.label +
          '集市' +
          (providers.phase === 'error' ? '（来源读取失败）' : '') +
          (item.id === 'expert' && panel.phase === 'error' ? '（面板读取失败）' : ''),
        onClick: () => {
          const next = kind === item.id ? null : item.id
          setKind(next)
          if (next !== null) setCategoryMap((previous) => patchKindMap(previous, next, ''))
        },
      },
      h('span', { className: 'bz-pill-btn__icon' }, kindIcon(item.id, 14)),
      h('span', null, item.label),
      sub === '' ? null : h('span', { className: 'bz-pill-btn__sub' }, '· ' + sub),
      h('span', { className: 'bz-pill-btn__chev' }, chevronIcon(10)),
    )
  })
  const activeKind = kind
  const popover =
    activeKind === null
      ? null
      : h(MarketPopover, {
          kind: activeKind,
          categories: categoriesFor(activeKind, panelData),
          groups: activeDomain === null ? [] : activeDomain.groups,
          rows: rowsOf(activeKind, activeDomain),
          phase: activeDomain === null ? 'loading' : activeDomain.phase,
          message: activeDomain === null ? null : activeDomain.message,
          hasMore: activeDomain !== null && activeDomain.hasMore === true,
          total: activeDomain === null ? 0 : activeDomain.total,
          remoteCategory: activeDomain === null ? '' : textOf(activeDomain.remoteCategory),
          loadingMore,
          currentExpert,
          query: queryMap[activeKind] === undefined ? '' : queryMap[activeKind],
          category: categoryMap[activeKind] === undefined ? '' : categoryMap[activeKind],
          providers: enabledProviders,
          // 冲突归属/报错来源可能是**已禁用**的库；只给已启用列表会让胶囊显示裸 id、
          // 工作台显示名字（同一技能两屏徽标不一样）。全量列表随 `providerNamer`
          // 作为退回档传进来。
          allProviders: providers.items,
          providersPhase: providers.phase,
          providersMessage: providers.message,
          onRetryProviders: () => {
            void loadProviders()
          },
          activeIds,
          activeCount: activeIds.length,
          selectedKey,
          busy,
          disabledConnectors,
          inlineAuth,
          onStartAuth: (providerId) => {
            void startInlineAuth(providerId)
          },
          onPollAuth: (providerId) => {
            // 判空与「读最新槽」在 kit 的 `pollCurrentInlineAuth` 一处，与会话面板、
            // 与 `cancelInlineAuth` 共用同一份（原先三处各写一遍）。
            void pollCurrentInlineAuth(providerId)
          },
          onCancelAuth: (providerId) => {
            void cancelInlineAuth(providerId)
          },
          onQuery: (value) => {
            const currentKind = activeKind
            setQueryMap((previous) => patchKindMap(previous, currentKind, value))
            if (supportsRemoteSearch(currentKind, domainsRef.current[currentKind]) === true) {
              searchDebounce.schedule(() => {
                void domainReloader.reload(currentKind, { query: value })
              })
            }
          },
          onSearchSubmit: () => {
            const currentKind = activeKind
            searchDebounce.cancel()
            void domainReloader.reload(currentKind)
          },
          onCategory: (value) => {
            const currentKind = activeKind
            setCategoryMap((previous) => patchKindMap(previous, currentKind, value))
            const categoryDomain = domainsRef.current[currentKind]
            if (reloadOnCategory(currentKind, value, categoryDomain) === true) {
              void domainReloader.reload(currentKind, { categoryId: value })
            }
          },
          onReset: () => {
            const currentKind = activeKind
            setQueryMap((previous) => patchKindMap(previous, currentKind, ''))
            setCategoryMap((previous) => patchKindMap(previous, currentKind, ''))
            if (hasRemoteFilter(domainsRef.current[currentKind]) === true) {
              void domainReloader.reload(currentKind, { query: '', categoryId: '' })
            }
          },
          onRetry: () => {
            void domainReloader.reload(activeKind)
          },
          onLoadMore: () => {
            void loadMoreFor(activeKind)
          },
          onToggleProvider: (provider) => {
            void applyActive(toggleInList(activeIds, provider.id))
          },
          onPick: (row) => {
            void pickExpert(row)
          },
          onClearExpert: () => {
            void clearExpert()
          },
          onInstall: (row, force) => {
            void installSkill(row, force)
          },
          onUninstall: (row) => {
            requestUninstallSkill(row)
          },
          onToggleConnector: (row) => {
            void toggleConnector(row)
          },
          onAuthorize: (row) => {
            // needs-config 的连接器没有授权页可开：先连一次拿「要填什么」，其余走授权流。
            if (row.stateKey === 'needs-config') {
              void openConnectorNeedsToken(row)
              return
            }
            void authorizeConnector(row)
          },
          onConnect: (row) => {
            void openConnectorNeedsToken(row)
          },
          onDisconnect: (row) => {
            requestDisconnectConnector(row)
          },
          onOpenFull: () => {
            setFullTab(activeKind)
            setOpen(true)
            setKind(null)
          },
        })
  let popoverNode: ReactNode = null
  if (popover !== null) {
    // 有 portal 时首帧（anchor === null）也必须走 portal 且不可见：退回内联
    // 渲染会把面板塞进 `.bz-host` 的 flex 行——实测胶囊行从 28px 被撑到
    // 511px 并左移 100px，紧接着的锚点测量量到的就是被撑大的矩形，弹窗贴到
    // 窗口顶部，滚动一次触发重量才回正。三个胶囊共用这一处，所以修在这里。
    if (
      typeof document !== 'undefined' &&
      document !== null &&
      document.body !== null &&
      document.body !== undefined &&
      typeof createPortal === 'function'
    ) {
      const floating = h(
        'div',
        {
          ref: popoverRef,
          className: 'bz-popover-portal',
          style: popoverPortalStyle(anchor),
        },
        popover,
        h(Notice, { notice }),
      )
      try {
        popoverNode = createPortal(floating, document.body)
      } catch (error) {
        void error
        popoverNode = h(
          'div',
          { ref: popoverRef, className: 'bz-popover-wrap' },
          popover,
          h(Notice, { notice }),
        )
      }
    } else {
      popoverNode = h(
        'div',
        { ref: popoverRef, className: 'bz-popover-wrap' },
        popover,
        h(Notice, { notice }),
      )
    }
  }
  let floatingNotice: ReactNode = null
  if (
    popover === null &&
    notice !== null &&
    typeof document !== 'undefined' &&
    document !== null &&
    document.body !== null &&
    document.body !== undefined &&
    typeof createPortal === 'function'
  ) {
    try {
      floatingNotice = createPortal(
        h('div', { className: 'bz-toast-float' }, h(Notice, { notice })),
        document.body,
      )
    } catch (error) {
      void error
      floatingNotice = null
    }
  }
  return h(
    'div',
    { ref: hostRef, className: 'bz-host' },
    h(
      'div',
      { className: 'bz-pills-row' },
      h('div', { className: 'bz-pills', role: 'group', 'aria-label': '能力集市入口' }, pills),
      // 「完整面板」的常驻入口：与三个胶囊排在同一行且画在崩溃边界之外，面板崩了这颗按钮还在。
      h(
        'button',
        {
          type: 'button',
          className: 'bz-pill',
          'data-active': open === true ? 'true' : 'false',
          'aria-label': '打开能力集市完整面板',
          title: '完整面板：多来源对比、技能、连接器',
          onClick: () => {
            setFullTab(kind === null ? 'expert' : kind)
            setKind(null)
            setOpen(true)
          },
        },
        gridIcon(13),
      ),
    ),
    popoverNode,
    floatingNotice,
    // 弹层接线与会话面板同一份实现（`authDialogProps()`）：
    // 这一屏的差异只是关掉弹层后重取 connector 域。
    h(
      ConnectorAuthDialog,
      connectorAuthKit.authDialogProps(connectorAuth, {
        afterClose: () => loadDomain('connector'),
      }),
    ),
    openConfirmDialog(confirmRequest, setConfirm),
    open === true
      ? h(
          DialogBoundary,
          null,
          h(PickerDialog, {
            open: true,
            initialTab: fullTab,
            sessionId: props.sessionId,
            onStateChange: (payload) => {
              // 内嵌的 `SessionPanel` 回调给的是**裸 payload**（它自己那份 state 才带信封）。
              // 这里必须重新装成信封再落 state，否则 `panel.phase` / `panel.data` 会读到
              // 一个根本没有这两个键的对象——胶囊副标题与分类表一起静默退化成空。
              setPanel({ phase: 'ready', data: payload, message: null })
            },
            onClose: () => {
              setOpen(false)
              setTick((previous) => previous + 1)
            },
          }),
        )
      : null,
  )
}
