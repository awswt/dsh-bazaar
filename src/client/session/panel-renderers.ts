/**
 * 屏 B（完整工作台）纯渲染工厂与三域页签定义。
 *
 * 纪律：
 * - 本模块为纯渲染函数集合，严禁调用任何 React.use* Hook，不持有内部状态；
 * - 三个域页签（专家 / 技能 / 连接器）由 PANEL_TABS 唯一定义，供渲染与键盘漫游共用；
 * - 所有状态与文案语义（data-* / aria-* / role / roving tabIndex）保持 100% 逐字等价。
 */
import type { Key, KeyboardEvent, ReactElement, ReactNode } from 'react'
import { InlineAuthBox, type InlineAuthState } from '../components/dialogs.ts'
import { kindIcon } from '../components/icons.ts'
import { ConflictDetails, RowActions, type MarketRowItem } from '../components/market-row.ts'
import { Notice, Skeleton, StateBlock, Tag } from '../components/primitives.ts'
import { isAuthRequiredCode, textOf } from '../core/format.ts'
import { h } from '../core/react.ts'
import type { NoticePayload } from '../core/scopes.ts'
import type { DomainGroup, DomainState } from '../domain/market-state.ts'
import {
  conflictOwnerNameOf,
  providerNamer,
  toggleInList,
  type PanelState,
  type ProviderLike,
  type ProvidersState,
} from '../domain/provider-selection.ts'
import {
  isExpertSelected,
  itemKey,
  kindLabel,
  type CurrentExpertLike,
  type RecentKindId,
} from '../domain/recent.ts'
import type { InlineAuthMap } from '../kits/inline-auth.ts'

type DomElementAttrs = Record<string, unknown> & {
  key?: Key | null
}

export interface PanelTabItem {
  readonly id: RecentKindId
  readonly label: string
}

export interface PanelProviderItem extends ProviderLike {
  id: string
  displayName: string
  enabled?: boolean
}

export interface PanelRow extends MarketRowItem {
  displayName: string
  description?: string
  transport?: string
  tools?: number
  stateKey?: string
  installedBy?: unknown
  slug?: string
  installId?: string
}

export interface SkillMarketSourceState {
  status?: unknown
  code?: unknown
  message?: unknown
}

export interface PanelDomainGroupSources {
  skillMarket?: SkillMarketSourceState | null
  [key: string]: unknown
}

export interface PanelDomainGroup extends DomainGroup {
  sources?: PanelDomainGroupSources | null
  warning?: unknown
}

export interface PanelDomainStateLike {
  phase?: DomainState['phase']
  groups?: readonly PanelDomainGroup[]
  hasMore?: boolean
  total?: number
  message?: string | null
}

export interface PanelProvidersGateLike {
  phase: ProvidersState['phase']
  items?: readonly unknown[]
  message?: string | null
}

export interface PanelErrorBannerLike {
  phase: PanelState['phase']
  message?: string | null
}

export interface PanelLoadMoreInput {
  tabNow: RecentKindId
  domainNow: PanelDomainStateLike
  loadingMore: boolean
  loadedCount: number
}

export interface PanelBodyInput extends PanelLoadMoreInput {
  rowsNow: readonly PanelRow[]
  cards: readonly ReactNode[]
  activeIdsNow: readonly string[]
  enabledNow: readonly PanelProviderItem[]
}

export interface PanelRenderersActions {
  pickExpert: (row: PanelRow) => unknown
  clearExpert: () => unknown
  installSkill: (row: PanelRow, force?: boolean) => unknown
  requestUninstallSkill: (row: PanelRow) => unknown
  toggleConnector: (row: PanelRow) => unknown
  authorizeConnector: (row: PanelRow) => unknown
  openConnectorNeedsToken: (row: PanelRow) => unknown
  requestDisconnectConnector: (row: PanelRow) => unknown
  startInlineAuth: (providerId: string) => unknown
  pollCurrentInlineAuth: (providerId: string) => unknown
  cancelInlineAuth: (providerId: string) => unknown
  retryGroup: (providerId: string) => unknown
  applyActive: (nextIds: string[]) => unknown
  setTab: (nextTab: RecentKindId) => void
  loadProviders: () => unknown
  loadPanel: () => unknown
  loadMore: (kind: RecentKindId) => unknown
  showNotice: (text: string, kind?: string) => unknown
  canGotoSettings: boolean
  gotoSettings: () => void
  bumpTick: () => void
}

export interface PanelRenderersDeps {
  tab: RecentKindId
  busy: string | null
  currentExpert: CurrentExpertLike | null
  disabledConnectors: readonly string[]
  enabledProviders: readonly PanelProviderItem[]
  allProviders: readonly PanelProviderItem[]
  inlineAuth: InlineAuthMap
  actions: PanelRenderersActions
}

export interface PanelRenderers {
  renderWorkbenchItem: (
    row: PanelRow,
    provider: PanelProviderItem,
    activeIdsNow: readonly string[],
  ) => ReactElement
  renderInlineAuthFor: (provider: PanelProviderItem, message: unknown) => ReactElement
  renderSkillSections: (
    provider: PanelProviderItem,
    group: PanelDomainGroup,
    groupRows: readonly PanelRow[],
    activeIdsNow: readonly string[],
  ) => ReactElement
  renderProviderCard: (
    provider: PanelProviderItem,
    domainNow: PanelDomainStateLike,
    rowsNow: readonly PanelRow[],
    activeIdsNow: readonly string[],
  ) => ReactElement
  renderProviderSwitches: (
    items: readonly PanelProviderItem[],
    activeIdsNow: readonly string[],
  ) => ReactElement[]
  renderProviderCards: (
    items: readonly PanelProviderItem[],
    domainNow: PanelDomainStateLike,
    rowsNow: readonly PanelRow[],
    activeIdsNow: readonly string[],
  ) => ReactElement[]
  renderTabs: (tabNow: RecentKindId) => ReactElement
  renderProviderGate: (
    providersNow: PanelProvidersGateLike,
    enabledNow: readonly PanelProviderItem[],
    noticeNow: NoticePayload | null,
  ) => ReactElement
  renderPanelErrorBanner: (panelNow: PanelErrorBannerLike) => ReactElement | null
  renderPanelBody: (body: PanelBodyInput) => ReactElement
  renderLoadMore: (body: PanelLoadMoreInput) => ReactElement | null
}

/**
 * 三个域页签的定义。数组顺序就是键盘左右方向键的走法，也是 Home / End 的两端，
 * 所以它不能只当渲染用的列表——放进 `SessionPanel` 体内会让键盘漫游与页签渲染
 * 各读一份（曾经就是这样），改顺序要记得改两处。
 */
export const PANEL_TABS: readonly PanelTabItem[] = [
  { id: 'expert', label: '专家' },
  { id: 'skill', label: '技能' },
  { id: 'connector', label: '连接器' },
]

function rawTextOf(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '')
}

function nullableMessageOf(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return value
  return typeof value === 'string' ? value : String(value)
}

/**
 * 工作台纯渲染工厂：将十一段无状态渲染从 `SessionPanel` 中切出。
 *
 * 输入是「页签 + 行数据 + 已装配好的回调」，输出是 `h(...)`，可直接从 `test/` 驱动。
 * **不许在这里加 hook**：它是普通函数，加了就不再是纯渲染。
 */
export function createPanelRenderers(deps: PanelRenderersDeps): PanelRenderers {
  const tab = deps.tab
  const busy = deps.busy
  const currentExpert = deps.currentExpert
  const disabledConnectors = deps.disabledConnectors
  // 已启用列表由调用方算一次传进来（`enabled !== false` 只判一处），这里只消费。
  const enabledProviders = deps.enabledProviders
  const allProviders = deps.allProviders
  const inlineAuth = deps.inlineAuth
  const actions = deps.actions

  /**
   * providerId → 显示名。候选列表的策略在 `providerNamer`，
   * 与胶囊同一份（此前两屏各写各的，胶囊漏了退回全量列表）。
   */
  const displayNameOf = providerNamer(enabledProviders, allProviders)

  function conflictOwnerOf(row: PanelRow): string {
    return conflictOwnerNameOf(row, displayNameOf)
  }

  /** 工作台里的一行：标题 + 描述 + 右侧操作。 */
  function renderWorkbenchItem(
    row: PanelRow,
    provider: PanelProviderItem,
    activeIdsNow: readonly string[],
  ): ReactElement {
    void provider
    return h(
      'div',
      { key: itemKey(row.providerId, row.id), className: 'bz-workbench-item' },
      h(
        'div',
        { className: 'bz-workbench-item__main' },
        h(
          'div',
          { className: 'bz-workbench-item__title' },
          // 多库并列时必须用限定名：两个库都叫「数据工程师」时，裸名无法区分。
          h('span', null, row.displayName),
          tab === 'connector' ? h(Tag, { kind: 'muted' }, row.transport) : null,
          tab === 'connector' ? h(Tag, { kind: 'muted' }, String(row.tools) + ' 工具') : null,
          tab === 'skill' ? h('span', { className: 'bz-mono bz-note' }, row.id) : null,
        ),
        row.description === ''
          ? null
          : h('p', { className: 'bz-workbench-item__desc' }, row.description),
        tab === 'skill' ? h(ConflictDetails, { owner: conflictOwnerOf(row), slug: row.id }) : null,
      ),
      h(RowActions, {
        kind: tab,
        row,
        busy,
        providerActive: activeIdsNow.indexOf(row.providerId) !== -1,
        conflictOwner: conflictOwnerOf(row),
        selected: isExpertSelected(currentExpert, row),
        sessionDisabled: disabledConnectors.indexOf(row.id) !== -1,
        onPick: () => {
          void actions.pickExpert(row)
        },
        onClearExpert: () => {
          void actions.clearExpert()
        },
        onInstall: (force: boolean) => {
          void actions.installSkill(row, force)
        },
        onUninstall: () => {
          actions.requestUninstallSkill(row)
        },
        onToggleConnector: () => {
          void actions.toggleConnector(row)
        },
        onAuthorize: () => {
          // needs-config 的连接器没有授权页可开：先连一次拿「要填什么」，其余走授权流。
          if (row.stateKey === 'needs-config') {
            void actions.openConnectorNeedsToken(row)
            return
          }
          void actions.authorizeConnector(row)
        },
        onConnect: () => {
          // connectable 走的是「把端点挂进宿主 MCP」，不是豆包 OAuth：
          // 后者的令牌落在 api.doubao-dev.com，永远不回本机。
          void actions.openConnectorNeedsToken(row)
        },
        onDisconnect: () => {
          actions.requestDisconnectConnector(row)
        },
      }),
    )
  }

  /** 该 provider 报「要再认证一次」时，把市场那套内联认证框摆进去。 */
  function renderInlineAuthFor(provider: PanelProviderItem, message: unknown): ReactElement {
    const pid = provider.id
    const authState: InlineAuthState | undefined = inlineAuth[pid]
    return h(InlineAuthBox, {
      key: 'auth-' + pid,
      providerId: pid,
      providerName: provider.displayName,
      message: nullableMessageOf(message),
      authState,
      onStart: () => {
        void actions.startInlineAuth(pid)
      },
      onPoll: () => {
        // 「读最新槽 + 判 loginId」的判据在 kit 的 `pollCurrentInlineAuth` 一处，
        // 与胶囊、与 `cancelInlineAuth` 共用同一份（原先三处各写一遍）。
        void actions.pollCurrentInlineAuth(pid)
      },
      onCancel: () => {
        void actions.cancelInlineAuth(pid)
      },
      onRetry: () => {
        void actions.retryGroup(pid)
      },
    })
  }

  /** 技能分区只渲染该 provider 自己的技能市场。 */
  function renderSkillSections(
    provider: PanelProviderItem,
    group: PanelDomainGroup,
    groupRows: readonly PanelRow[],
    activeIdsNow: readonly string[],
  ): ReactElement {
    const sources: PanelDomainGroupSources =
      group.sources === undefined || group.sources === null ? {} : group.sources
    const market =
      sources.skillMarket === undefined || sources.skillMarket === null ? null : sources.skillMarket
    const marketRows = groupRows
    function rowList(list: readonly PanelRow[], emptyText: string): ReactNode {
      if (list.length === 0) {
        return h(StateBlock, { kind: 'empty', title: emptyText }, null)
      }
      return list.map((row) => renderWorkbenchItem(row, provider, activeIdsNow))
    }
    const marketOk = market === null || market.status === 'ok'
    const marketUndeclared = market !== null && market.status === 'undeclared'
    const marketAuthNeeded =
      market !== null && market.status === 'unavailable' && isAuthRequiredCode(market.code)
    const marketMessage = market !== null ? market.message : null
    return h(
      'div',
      null,
      h(
        'div',
        { className: 'bz-subhead' },
        h('span', null, '技能市场'),
        marketOk
          ? h(Tag, { kind: 'readonly' }, 'skillMarket')
          : marketAuthNeeded
            ? h(Tag, { kind: 'warn' }, '未认证')
            : marketUndeclared
              ? h(Tag, { kind: 'disabled' }, '禁用：未声明 skillMarket')
              : h(Tag, { kind: 'error' }, '读取失败'),
      ),
      marketOk
        ? rowList(marketRows, '无匹配技能')
        : marketAuthNeeded
          ? renderInlineAuthFor(provider, marketMessage)
          : marketUndeclared
            ? h(
                StateBlock,
                { kind: 'empty', title: '未声明技能市场' },
                h('p', { className: 'bz-note' }, '该 Provider 未声明 skillMarket 能力。'),
              )
            : h(
                StateBlock,
                { kind: 'error', title: '技能市场读取失败' },
                h('p', { className: 'bz-note' }, textOf(marketMessage) || '技能市场暂不可用。'),
              ),
    )
  }

  /**
   * 顶部来源开关组：每家用一颗 `role="switch"` 的胶囊。
   *
   * 「按 id 翻一位」只有 `toggleInList` 一处判定，「换活跃集」只有注入的
   * `actions.applyActive` 一处——两个判定都不许在渲染里再写一遍，否则
   * 开关的视觉状态（`data-on` / `aria-checked`）和真正发出去的请求会分叉。
   */
  function renderProviderSwitches(
    items: readonly PanelProviderItem[],
    activeIdsNow: readonly string[],
  ): ReactElement[] {
    return items.map((item) => {
      const on = activeIdsNow.indexOf(item.id) !== -1
      const attrs: DomElementAttrs = {
        key: item.id,
        type: 'button',
        role: 'switch',
        className: 'bz-switch-pill',
        'data-on': on === true ? 'true' : 'false',
        'aria-checked': on === true ? 'true' : 'false',
        'data-provider-switch': item.id,
        onClick: () => {
          void actions.applyActive(toggleInList(activeIdsNow, item.id))
        },
      }
      return h(
        'button',
        attrs,
        h('span', { className: 'bz-switch-track', 'aria-hidden': 'true' }),
        h('span', null, item.displayName),
      )
    })
  }

  /**
   * 一家库的一张卡：卡头（名字 + id + 启用态标签）+ 卡身（该库自己的分区）。
   *
   * 卡身的分支顺序是有语义的，别重排：
   *   1. 这一家的域读失败 → 认证类退到认证框，其余给「只有本分区报错」+ 重试；
   *   2. 域未声明 → 「未声明该能力域」，不是「读取失败」也不是「没有条目」；
   *   3. 技能页签 → 走 `renderSkillSections`（它自己还要分市场的四态）；
   *   4. 有分区但筛完没行 → 「本库无匹配条目」，说明筛选只在本分区生效；
   *   5. 有行 → 先摆分组告警（`group.warning`，例如「部分结果来自缓存」）再摆行；
   *   6. 还没有分区 → 未启用说清楚「未启用不等于没有内容」，启用中就是加载态。
   *
   * 第 6 条的两种收场差一个词，但一个是「你去勾开关」、一个是「等着」，
   * 合成一句「暂无数据」就把用户的下一步动作删掉了。
   */
  function renderProviderCard(
    provider: PanelProviderItem,
    domainNow: PanelDomainStateLike,
    rowsNow: readonly PanelRow[],
    activeIdsNow: readonly string[],
  ): ReactElement {
    const groups = Array.isArray(domainNow.groups) ? domainNow.groups : []
    let group: PanelDomainGroup | null = null
    for (let index = 0; index < groups.length; index += 1) {
      const candidate = groups[index]
      if (candidate !== undefined && candidate.providerId === provider.id) group = candidate
    }
    const groupRows = rowsNow.filter((row) => row.providerId === provider.id)
    const groupActive = activeIdsNow.indexOf(provider.id) !== -1
    const retryAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-retry-group': provider.id,
      onClick: () => {
        void actions.retryGroup(provider.id)
      },
    }
    let body: ReactNode
    if (group !== null) {
      if (group.status === 'error') {
        body = isAuthRequiredCode(group.code)
          ? renderInlineAuthFor(provider, group.message)
          : h(
              'div',
              { className: 'bz-inline-alert', role: 'alert' },
              h(
                'span',
                null,
                textOf(group.message) === '' ? '该分区读取失败。' : rawTextOf(group.message),
              ),
              h('span', { className: 'bz-note' }, '　只有本分区报错：其他来源照常显示。'),
              h('button', retryAttrs, '重试'),
            )
      } else if (group.status === 'undeclared') {
        body = h(
          StateBlock,
          { kind: 'empty', title: '未声明该能力域' },
          h(
            'p',
            { className: 'bz-note' },
            textOf(group.message) === ''
              ? '该 provider 没有声明这个能力域。'
              : rawTextOf(group.message),
          ),
        )
      } else if (tab === 'skill') {
        body = renderSkillSections(provider, group, groupRows, activeIdsNow)
      } else if (groupRows.length === 0) {
        body = h(
          StateBlock,
          { kind: 'empty', title: '本库无匹配条目' },
          h('p', { className: 'bz-note' }, '筛选只在本分区内生效，不影响其他库。'),
        )
      } else {
        const warnNode: ReactNode =
          textOf(group.warning) !== ''
            ? h(
                'div',
                { key: 'warn', className: 'bz-inline-alert', role: 'status' },
                h('span', null, rawTextOf(group.warning)),
              )
            : null
        body = [warnNode].concat(
          groupRows.map((row) => renderWorkbenchItem(row, provider, activeIdsNow)),
        )
      }
    } else if (groupActive) {
      body = h(
        StateBlock,
        { kind: 'loading', title: '正在读取…' },
        h(Skeleton, { widths: ['w80', 'w60'] }),
      )
    } else {
      body = h(
        StateBlock,
        { kind: 'empty', title: '本会话未启用该来源' },
        h(
          'p',
          { className: 'bz-note' },
          '勾选上方来源开关即可加载这一家库的条目；未启用不等于没有内容。',
        ),
      )
    }
    const sectionAttrs: DomElementAttrs = {
      key: provider.id,
      className: 'bz-lib-card',
      'data-muted': activeIdsNow.indexOf(provider.id) === -1 ? 'true' : 'false',
      'data-error': group !== null && group.status === 'error' ? 'true' : 'false',
    }
    const idTagAttrs: DomElementAttrs = {
      className: 'bz-tag bz-mono',
      'data-kind': 'muted',
    }
    return h(
      'section',
      sectionAttrs,
      h(
        'div',
        { className: 'bz-lib-card__head' },
        h(
          'span',
          { className: 'bz-lib-card__name' },
          h('span', null, provider.displayName),
          h('span', idTagAttrs, provider.id),
        ),
        activeIdsNow.indexOf(provider.id) === -1
          ? h(Tag, { kind: 'disabled' }, '本会话未启用')
          : h(Tag, { kind: 'ok' }, '已启用'),
      ),
      h('div', { className: 'bz-lib-card__body' }, body),
    )
  }

  /** 全部启用库的卡，一次铺开。 */
  function renderProviderCards(
    items: readonly PanelProviderItem[],
    domainNow: PanelDomainStateLike,
    rowsNow: readonly PanelRow[],
    activeIdsNow: readonly string[],
  ): ReactElement[] {
    return items.map((provider) => renderProviderCard(provider, domainNow, rowsNow, activeIdsNow))
  }

  /**
   * 三域页签 + 键盘漫游。
   *
   * 页签组是「一个 Tab 停靠点 + 方向键切换」，与 roving tabIndex 配套。
   * Home/End 走到两端，是 WAI-ARIA tabs 模式的最小集合。左右循环由
   * `PANEL_TABS.length` 取模，所以页签增删不需要改键盘分支。
   */
  function renderTabs(tabNow: RecentKindId): ReactElement {
    return h(
      'div',
      {
        className: 'bz-domain-tabs',
        role: 'tablist',
        'aria-label': '工作台视图',
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
          const current = PANEL_TABS.map((entry) => entry.id).indexOf(tabNow)
          if (current < 0) return
          let next: number | null = null
          if (event.key === 'ArrowRight') next = (current + 1) % PANEL_TABS.length
          else if (event.key === 'ArrowLeft')
            next = (current - 1 + PANEL_TABS.length) % PANEL_TABS.length
          else if (event.key === 'Home') next = 0
          else if (event.key === 'End') next = PANEL_TABS.length - 1
          if (next === null) return
          const target = PANEL_TABS[next]
          if (target === undefined) return
          event.preventDefault()
          actions.setTab(target.id)
        },
      },
      PANEL_TABS.map((item) => {
        const tabAttrs: DomElementAttrs = {
          key: item.id,
          type: 'button',
          role: 'tab',
          className: 'bz-domain-tab',
          id: 'bz-tab-' + item.id,
          'data-on': tabNow === item.id ? 'true' : 'false',
          'aria-selected': tabNow === item.id ? 'true' : 'false',
          'aria-controls': 'bz-tabpanel-' + item.id,
          // roving tabIndex：三个页签只留一个可 Tab 停靠点，页签之间用左右
          // 方向键走（键盘处理在 tablist 上）。全部 tabIndex=0 会让用户按三次
          // Tab 才越过一个三元页签组。
          tabIndex: tabNow === item.id ? 0 : -1,
          'data-domain-tab': item.id,
          onClick: () => {
            actions.setTab(item.id)
          },
        }
        return h('button', tabAttrs, kindIcon(item.id, 13), h('span', null, item.label))
      }),
    )
  }

  /**
   * Provider 集合还没读到 / 读失败 / 一家都没启用。
   *
   * 三种都是「工作台还没准备好」，但只有第三种需要用户去设置页——把它和前两种
   * 混成一个错误页，用户就分不清「等一下」和「去改设置」。
   */
  function renderProviderGate(
    providersNow: PanelProvidersGateLike,
    enabledNow: readonly PanelProviderItem[],
    noticeNow: NoticePayload | null,
  ): ReactElement {
    void enabledNow
    if (providersNow.phase === 'loading') {
      return h(
        'div',
        null,
        h(
          StateBlock,
          { kind: 'loading', title: '正在读取 Provider 集合…' },
          h(Skeleton, { widths: ['w60', 'w80'] }),
        ),
      )
    }
    if (providersNow.phase === 'error') {
      return h(
        'div',
        null,
        h(
          StateBlock,
          { kind: 'error', title: 'Provider 集合读取失败' },
          h('p', { className: 'bz-note' }, providersNow.message),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              onClick: () => {
                void actions.loadProviders()
              },
            },
            '重试',
          ),
        ),
      )
    }
    const gotoAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-goto-settings': 'true',
      onClick: () => {
        if (actions.canGotoSettings === true) {
          actions.gotoSettings()
          return
        }
        actions.showNotice('请在「设置 → 集市」里启用至少一个 Provider，再回到本会话选择来源。')
      },
    }
    return h(
      'div',
      null,
      h(
        'div',
        { className: 'bz-empty-box', role: 'status' },
        h('div', { className: 'bz-empty-box__title' }, '所有 Provider 都已在设置页禁用'),
        h(
          'div',
          { className: 'bz-empty-box__desc' },
          '会话面板与完整面板都不显示被禁用的来源；请前往「设置 → 集市」启用至少一个 Provider。',
        ),
        // 指路入口必须常驻：宿主不提供跳转回调（比如独立挂载的会话面板）时，
        // 退化成一句「自己去设置页」，而不是把这个按钮整个删掉——空态里没有
        // 下一步动作，用户就只能盯着「已被禁用」猜该怎么办。
        h('button', gotoAttrs, actions.canGotoSettings === true ? '前往设置页' : '怎么启用？'),
      ),
      h(Notice, { notice: noticeNow }),
    )
  }

  /**
   * 面板状态读取失败的横幅。
   *
   * 这一层原先读了 `panel.phase` 与 `panel.message` 却没有任何渲染分支：失败时
   * 专家区退回「没有专家」、分类表退回内置表，与「真的一个专家都没选」长得一模
   * 一样，也没有重试入口。分类表退回内置表尤其误导——用户会以为这家库只有那几
   * 个内置分类。
   */
  function renderPanelErrorBanner(panelNow: PanelErrorBannerLike): ReactElement | null {
    if (panelNow.phase !== 'error') return null
    const bannerAttrs: DomElementAttrs = {
      className: 'bz-inline-alert',
      role: 'alert',
      'data-panel-error': 'true',
    }
    const retryAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-panel-retry': 'true',
      onClick: () => {
        void actions.loadPanel()
      },
    }
    return h(
      'div',
      bannerAttrs,
      h(
        'span',
        null,
        textOf(panelNow.message) === ''
          ? '会话面板读取失败。'
          : '会话面板读取失败：' + rawTextOf(panelNow.message),
      ),
      h('span', { className: 'bz-note' }, '　分类已退回内置表，专家选择暂不可知。'),
      h('button', retryAttrs, '重试'),
    )
  }

  /**
   * 工作台正文：本会话还没选来源 / 域读取失败 / 正常三列。
   *
   * 「没选来源」必须和「域读取失败」分开：前者是用户还没点开关（下一步是勾开关），
   * 后者是请求挂了（下一步是重试）。两者都退到空列表的话，读屏用户听到的都是
   * 「列表」，模型侧看到的都是 0 条。
   *
   * `loadedCount` 与 `rows` 是两回事：`rows` 是筛过的可见行，`loadedCount` 是这一
   * 域已取的条数，胶囊上印的是后者。
   */
  function renderPanelBody(body: PanelBodyInput): ReactElement {
    if (body.activeIdsNow.length === 0) {
      const first = body.enabledNow[0]
      const enableFirstAttrs: DomElementAttrs | null =
        first === undefined
          ? null
          : {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-enable-first': first.id,
              onClick: () => {
                void actions.applyActive([first.id])
              },
            }
      return h(
        'div',
        { className: 'bz-empty-box', role: 'status' },
        h('div', { className: 'bz-empty-box__title' }, '尚未选择本会话的来源'),
        h(
          'div',
          { className: 'bz-empty-box__desc' },
          '勾选上方任意来源即可展示对应能力，只影响当前会话。',
        ),
        first === undefined || enableFirstAttrs === null
          ? null
          : h('button', enableFirstAttrs, '启用 ' + first.displayName),
      )
    }
    if (body.domainNow.phase === 'error') {
      return h(
        StateBlock,
        { kind: 'error', title: kindLabel(body.tabNow) + ' 读取失败' },
        h('p', { className: 'bz-note' }, body.domainNow.message),
        h(
          'button',
          {
            type: 'button',
            className: 'bz-btn bz-btn--sm',
            onClick: () => {
              actions.bumpTick()
            },
          },
          '重试',
        ),
      )
    }
    return h(
      'div',
      null,
      h(
        'div',
        { className: 'bz-lib-grid' },
        body.cards.length === 0
          ? h(
              StateBlock,
              { kind: 'loading', title: '正在读取…' },
              h(Skeleton, { widths: ['w80', 'w60'] }),
            )
          : body.cards,
      ),
      renderLoadMore(body),
    )
  }

  /**
   * 「加载更多」胶囊。
   *
   * 只在 `hasMore === true` 时出现；计数里的 `total` 为 0 时只报已加载数——把
   * `0` 印成「已加载 20 / 0 项」比不印更难懂。按钮在加载中禁用但仍保留文案位置，
   * 不用「禁用 + 换个字」两套态。
   *
   * `loadedCount` 是**未过滤**的已加载条数（`rowsOf(tab, domain).length`），不是
   * 屏幕上可见的行数：搜索框里打了词之后可见行会变少，但这并不代表「只加载了
   * 3 条」，用它去算会让人以为翻页丢了数据。
   */
  function renderLoadMore(body: PanelLoadMoreInput): ReactElement | null {
    if (body.domainNow.hasMore !== true) return null
    const total = Number(body.domainNow.total)
    const moreBtnAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-load-more': body.tabNow,
      disabled: body.loadingMore === true,
      onClick: () => {
        void actions.loadMore(body.tabNow)
      },
    }
    return h(
      'div',
      { className: 'bz-popover__more' },
      h(
        'span',
        { className: 'bz-note' },
        '已加载 ' + String(body.loadedCount) + (total > 0 ? ' / ' + String(total) : '') + ' 项',
      ),
      h('button', moreBtnAttrs, body.loadingMore === true ? '加载中…' : '加载更多'),
    )
  }

  return {
    renderWorkbenchItem,
    renderInlineAuthFor,
    renderSkillSections,
    renderProviderCard,
    renderProviderSwitches,
    renderProviderCards,
    renderTabs,
    renderProviderGate,
    renderPanelErrorBanner,
    renderPanelBody,
    renderLoadMore,
  }
}
