/**
 * 上浮面板的三块纯渲染工厂：七态正文、来源开关组与当前专家条（严禁包含任何 Hook）。
 */
import type { ReactElement, ReactNode } from 'react'
import { MarketRow } from '../components/market-row.ts'
import { StateBlock, Tag } from '../components/primitives.ts'
import { isAuthRequiredCode, textOf } from '../core/format.ts'
import { h } from '../core/react.ts'
import type { DomainPhase, MarketRow as MarketRowData } from '../domain/market-state.ts'
import type { ProviderLike, ProvidersState } from '../domain/provider-selection.ts'
import { itemKey, kindLabel, type CurrentExpertLike, type RecentKindId } from '../domain/recent.ts'
import { MARKET_POPOVER_LIMIT } from './picker-dialog.ts'

export interface PickerErrorGroup {
  providerId: string
  code?: unknown
  message?: string | null
}

export interface PickerProviderItem extends ProviderLike {
  id: string
  displayName: string
  enabled?: boolean
}

export interface PickerCurrentExpert extends CurrentExpertLike {
  id?: unknown
  providerId?: unknown
  displayName?: unknown
  plugin?: unknown
}

export interface PickerRowSharedProps {
  kind: RecentKindId | string
  row: MarketRowData
  showLibrary: boolean
  selected: boolean
  busy?: string | null
  providerActive: boolean
  conflictOwner: string | null
  sessionDisabled: boolean
}

export interface PickerPopoverPropsLike {
  providersPhase?: ProvidersState['phase']
  providersMessage?: string | null
  onRetryProviders?: () => void
  phase: DomainPhase
  message?: string | null
  onRetry: () => void
  query: string
  category: string
  hasMore?: boolean
  onSearchSubmit?: () => void
  onReset: () => void
  onPick: (row: MarketRowData) => void
  onClearExpert: () => void
  onInstall: (row: MarketRowData, force: boolean) => void
  onUninstall: (row: MarketRowData) => void
  onToggleConnector: (row: MarketRowData) => void
  onAuthorize: (row: MarketRowData) => void
  onConnect: (row: MarketRowData) => void
  onDisconnect: (row: MarketRowData) => void
  total?: number
  onLoadMore?: () => void
  loadingMore?: boolean
  onOpenFull: () => void
  providers: readonly PickerProviderItem[]
  activeIds: readonly string[]
  onToggleProvider: (provider: PickerProviderItem) => void
  currentExpert?: PickerCurrentExpert | null
}

export interface PickerRenderersDeps {
  kind: RecentKindId
  props: PickerPopoverPropsLike
  alerts: readonly ReactNode[]
  filtered: readonly MarketRowData[]
  recentRows: readonly MarketRowData[]
  restRows: readonly MarketRowData[]
  noProviders: boolean
  noActive: boolean
  errorGroups: readonly PickerErrorGroup[]
  rows: readonly MarketRowData[]
  rowProps: (row: MarketRowData) => PickerRowSharedProps
  renderPopoverAuthBox: (group: PickerErrorGroup) => ReactNode
}

export interface PickerRenderers {
  renderBody: () => ReactNode
  renderSourcePills: () => ReactElement[]
  renderCurrentExpertBar: () => ReactElement | null
}

/**
 * 上浮面板的三块纯渲染从 `MarketPopover` 切出来（`createPanelRenderers` 同款）。
 *
 * 切它的理由与面板那次相同——**可测性**：七态收场（读不到集合 → 全部禁用 → 没选来源 →
 * 读取中 → 出错 → 空集 → 列表）此前埋在 573 行的单函数里，任何一态都验不了；sourcePills
 * 与当前专家条同理。工厂不拥有状态、不许加 hook：输入是组件体整形好的数据与两个现成
 * 函数（`rowProps` / `renderPopoverAuthBox`），输出是三个 `h(...)` 渲染函数。
 */
export function createPickerRenderers(deps: PickerRenderersDeps): PickerRenderers {
  const kind = deps.kind
  const props = deps.props
  const alerts = deps.alerts
  const filtered = deps.filtered
  const recentRows = deps.recentRows
  const restRows = deps.restRows
  const noProviders = deps.noProviders
  const noActive = deps.noActive
  const errorGroups = Array.isArray(deps.errorGroups) ? deps.errorGroups : []
  const rows = deps.rows
  const rowProps = deps.rowProps
  const renderPopoverAuthBox = deps.renderPopoverAuthBox

  /** 七态 body：优先序见段内注释。 */
  function renderBody(): ReactNode {
    const firstError = errorGroups[0]
    const onSearchSubmit = props.onSearchSubmit
    const onLoadMore = props.onLoadMore
    let body: ReactNode
    if (props.providersPhase === 'error') {
      body = h(
        StateBlock,
        { kind: 'error', title: 'Provider 集合读取失败' },
        h('p', { className: 'bz-note' }, textOf(props.providersMessage)),
        h(
          'button',
          {
            type: 'button',
            className: 'bz-btn bz-btn--sm',
            'data-providers-retry': '1',
            onClick: () => {
              if (typeof props.onRetryProviders === 'function') props.onRetryProviders()
            },
          },
          '重试',
        ),
      )
    } else if (noProviders === true) {
      body = h(
        'div',
        { className: 'bz-empty-box', role: 'status' },
        h('div', { className: 'bz-empty-box__title' }, '暂无已启用的 Provider'),
        h(
          'div',
          { className: 'bz-empty-box__desc' },
          '全部 Provider 已在设置页禁用，因此会话面板不显示任何来源；请前往设置页启用至少一个。',
        ),
      )
    } else if (noActive === true) {
      body = h(
        'div',
        { className: 'bz-empty-box', role: 'status' },
        h('div', { className: 'bz-empty-box__title' }, '尚未选择会话来源'),
        h(
          'div',
          { className: 'bz-empty-box__desc' },
          '勾选上方任意来源即可展示对应能力，只影响当前会话。',
        ),
      )
    } else if (props.phase === 'loading') {
      body = [0, 1, 2, 3].map((i) =>
        h(
          'div',
          { key: 'skel-' + i, className: 'bz-skel-row', 'aria-busy': 'true' },
          h('div', { className: 'bz-skel-circle' }),
          h('div', { className: 'bz-skel-bar', style: { width: i % 2 === 0 ? '26%' : '20%' } }),
          h('div', { className: 'bz-skel-bar', style: { width: i % 2 === 0 ? '54%' : '46%' } }),
        ),
      )
    } else if (props.phase === 'error') {
      body = h(
        StateBlock,
        { kind: 'error', title: kindLabel(kind) + '读取失败' },
        h('p', { className: 'bz-note' }, props.message),
        h(
          'button',
          {
            type: 'button',
            className: 'bz-btn bz-btn--sm',
            'data-popover-retry': kind,
            onClick: () => {
              props.onRetry()
            },
          },
          '重试',
        ),
      )
    } else if (rows.length === 0 && firstError !== undefined) {
      if (isAuthRequiredCode(firstError.code)) {
        body = errorGroups.map((item) =>
          isAuthRequiredCode(item.code)
            ? renderPopoverAuthBox(item)
            : h(
                StateBlock,
                {
                  key: 'err-' + item.providerId,
                  kind: 'error',
                  title: kindLabel(kind) + '读取失败',
                },
                h(
                  'p',
                  { className: 'bz-note' },
                  textOf(item.message) === '' ? '数据源返回错误。' : item.message,
                ),
              ),
        )
      } else {
        body = h(
          StateBlock,
          { kind: 'error', title: kindLabel(kind) + '读取失败' },
          h(
            'p',
            { className: 'bz-note' },
            textOf(firstError.message) === '' ? '数据源返回错误。' : firstError.message,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--sm',
              'data-popover-retry': kind,
              onClick: () => {
                props.onRetry()
              },
            },
            '重试',
          ),
        )
      }
    } else if (filtered.length === 0) {
      body = h(
        'div',
        { className: 'bz-empty-box', role: 'status' },
        h('div', { className: 'bz-empty-box__title' }, '未找到匹配的' + kindLabel(kind)),
        h(
          'div',
          { className: 'bz-empty-box__desc' },
          '暂无与「' + (props.query === '' ? props.category : props.query) + '」匹配的条目。',
        ),
        h(
          'div',
          { className: 'bz-row', style: { justifyContent: 'center' } },
          props.hasMore === true && props.query !== '' && typeof onSearchSubmit === 'function'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--primary bz-btn--sm',
                  'data-search-remote': kind,
                  onClick: () => {
                    onSearchSubmit()
                  },
                },
                '搜索全库',
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--sm',
              'data-reset-filters': kind,
              onClick: () => {
                props.onReset()
              },
            },
            '清除筛选',
          ),
        ),
      )
    } else {
      const sections: ReactNode[] = alerts.slice()
      // 快捷弹层是预览：常用项优先，最多只渲染 5 行；被截断的条目统一去完整面板。
      let visibleRecentRows = recentRows
      let visibleRestRows = restRows
      let hiddenRows = 0
      if (recentRows.length + restRows.length > MARKET_POPOVER_LIMIT) {
        let rowBudget = MARKET_POPOVER_LIMIT
        visibleRecentRows = recentRows.slice(0, rowBudget)
        rowBudget -= visibleRecentRows.length
        visibleRestRows = restRows.slice(0, rowBudget)
        hiddenRows =
          recentRows.length + restRows.length - visibleRecentRows.length - visibleRestRows.length
      }
      // 行组件的公共属性来自 `rowProps`，逐行只差回调闭包里的那一条 row。
      const renderRow = (keyPrefix: string, row: MarketRowData): ReactElement => {
        const shared = rowProps(row)
        return h(MarketRow, {
          key: keyPrefix + itemKey(row.providerId, row.id),
          kind: shared.kind,
          row: shared.row,
          showLibrary: shared.showLibrary,
          selected: shared.selected,
          busy: shared.busy,
          providerActive: shared.providerActive,
          conflictOwner: shared.conflictOwner,
          sessionDisabled: shared.sessionDisabled,
          onPick: () => {
            props.onPick(row)
          },
          onClearExpert: props.onClearExpert,
          onInstall: (force) => {
            props.onInstall(row, force)
          },
          onUninstall: () => {
            props.onUninstall(row)
          },
          onToggleConnector: () => {
            props.onToggleConnector(row)
          },
          onAuthorize: () => {
            props.onAuthorize(row)
          },
          onConnect: () => {
            props.onConnect(row)
          },
          onDisconnect: () => {
            props.onDisconnect(row)
          },
        })
      }
      if (visibleRecentRows.length > 0) {
        sections.push(
          h(
            'div',
            { key: 'recent-title', className: 'bz-group-title' },
            h(
              'span',
              null,
              '常用' + kindLabel(kind) + ' (' + String(visibleRecentRows.length) + ')',
            ),
          ),
        )
        for (let r = 0; r < visibleRecentRows.length; r += 1) {
          const row = visibleRecentRows[r]
          if (row !== undefined) sections.push(renderRow('r-', row))
        }
      }
      const totalSuffix =
        Number(props.total) > visibleRestRows.length && props.hasMore === true
          ? ' (' + String(visibleRestRows.length) + ' / ' + String(props.total) + ')'
          : ' (' + String(visibleRestRows.length) + ')'
      const restTitle =
        props.query !== ''
          ? '匹配结果' + totalSuffix
          : (kind === 'expert' ? '推荐专家' : kind === 'skill' ? '技能市场' : '更多连接器') +
            totalSuffix
      if (visibleRestRows.length > 0) {
        sections.push(
          h('div', { key: 'rest-title', className: 'bz-group-title' }, h('span', null, restTitle)),
        )
        for (let s = 0; s < visibleRestRows.length; s += 1) {
          const row = visibleRestRows[s]
          if (row !== undefined) sections.push(renderRow('a-', row))
        }
      }
      if (hiddenRows === 0 && props.hasMore === true && typeof onLoadMore === 'function') {
        sections.push(
          h(
            'div',
            { key: 'load-more', className: 'bz-popover__more' },
            h(
              'span',
              { className: 'bz-note' },
              '已展示 ' +
                String(rows.length) +
                (Number(props.total) > 0 ? ' / ' + String(props.total) : '') +
                ' 项',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-popover-more': kind,
                disabled: props.loadingMore === true,
                onClick: () => {
                  onLoadMore()
                },
              },
              props.loadingMore === true ? '加载中…' : '加载更多',
            ),
          ),
        )
      }
      sections.push(
        h(
          'button',
          {
            key: 'view-all',
            type: 'button',
            className: 'bz-view-all-link',
            'data-open-full': kind,
            onClick: () => {
              props.onOpenFull()
            },
          },
          '查看全部与多来源对比 ›',
        ),
      )
      body = sections
    }
    return body
  }

  /** 来源开关组：点亮态与出错标志同源，切换语义是「切换」不是单选。 */
  function renderSourcePills(): ReactElement[] {
    const sourcePills = props.providers.map((provider) => {
      const on = props.activeIds.indexOf(provider.id) !== -1
      const hasErr = errorGroups.some((g) => g.providerId === provider.id)
      return h(
        'button',
        {
          key: provider.id,
          type: 'button',
          className: 'bz-source-pill',
          'data-on': on === true ? 'true' : 'false',
          'data-error': hasErr === true ? 'true' : 'false',
          'data-action': 'toggle-provider',
          'data-provider': provider.id,
          'aria-pressed': on === true ? 'true' : 'false',
          onClick: () => {
            props.onToggleProvider(provider)
          },
        },
        h('span', { className: 'bz-source-dot', 'aria-hidden': 'true' }),
        h('span', null, provider.displayName),
      )
    })
    return sourcePills
  }

  /** 当前专家条：只挂在专家页签。 */
  function renderCurrentExpertBar(): ReactElement | null {
    const currentExpert = props.currentExpert
    const currentExpertBar =
      kind === 'expert' && currentExpert !== null && currentExpert !== undefined
        ? h(
            'div',
            { className: 'bz-popover__current' },
            h(
              'div',
              { className: 'bz-popover__current-main' },
              h(Tag, { kind: 'info' }, '当前专家'),
              h(
                'span',
                { className: 'bz-popover__current-name' },
                textOf(
                  currentExpert.displayName === undefined
                    ? currentExpert.id
                    : currentExpert.displayName,
                ),
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-clear-current-expert': 'true',
                onClick: () => {
                  props.onClearExpert()
                },
              },
              '退出专家',
            ),
          )
        : null
    return currentExpertBar
  }

  return {
    renderBody,
    renderSourcePills,
    renderCurrentExpertBar,
  }
}
