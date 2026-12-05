/**
 * 上浮面板（纯展示，刻意不持有任何 Hook）：来源过滤 + 分类标签 + 常用/推荐两段 + 底置搜索栏。
 */
import type { ChangeEvent, KeyboardEvent, ReactElement, ReactNode } from 'react'
import { InlineAuthBox } from '../components/dialogs.ts'
import { gridIcon, searchIcon } from '../components/icons.ts'
import { Tag } from '../components/primitives.ts'
import { isAuthRequiredCode, textOf } from '../core/format.ts'
import { h } from '../core/react.ts'
import {
  CATEGORIES,
  SEARCH_PLACEHOLDER,
  filterRows,
  type CategoryOption,
  type DomainGroup,
  type MarketRow as MarketRowData,
} from '../domain/market-state.ts'
import {
  conflictOwnerNameOf,
  providerNamer,
  type ProviderLike,
} from '../domain/provider-selection.ts'
import { isExpertSelected, itemKey, recentKeysOf, type RecentKindId } from '../domain/recent.ts'
import type { InlineAuthMap } from '../kits/inline-auth.ts'
import {
  createPickerRenderers,
  type PickerErrorGroup,
  type PickerPopoverPropsLike,
  type PickerRowSharedProps,
} from './picker-renderers.ts'

interface SkillMarketSourceLike {
  status?: unknown
  code?: unknown
  message?: unknown
}

interface DomainGroupSourcesLike {
  skillMarket?: SkillMarketSourceLike | null
}

export interface MarketPopoverGroup extends DomainGroup {
  sources?: DomainGroupSourcesLike | null
  warning?: unknown
}

interface WarningGroup {
  providerId: string
  warning: string
}

export interface MarketPopoverProps extends PickerPopoverPropsLike {
  kind: RecentKindId
  categories?: readonly CategoryOption[]
  groups?: readonly (MarketPopoverGroup | null | undefined)[]
  rows: readonly MarketRowData[]
  remoteCategory?: string
  allProviders?: readonly (ProviderLike | null | undefined)[]
  activeCount: number
  selectedKey?: string | null
  busy?: string | null
  disabledConnectors?: readonly string[]
  inlineAuth?: InlineAuthMap | null
  onStartAuth?: (providerId: string) => void
  onPollAuth?: (providerId: string) => void
  onCancelAuth?: (providerId: string) => void
  onQuery: (value: string) => void
  onCategory: (value: string) => void
}

function optionalMessageOf(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return null
  return String(value)
}

/**
 * 上浮面板（纯展示）：来源过滤 + 分类标签 + 常用/推荐两段 + 底置搜索栏。
 *
 * 刻意不持有任何 hook：它的输入全部来自 ComposerEntry（数据、筛选、回调都在那边），
 * 于是「面板长什么样」与「数据怎么来」互不纠缠，面板也不会因为自己被重挂而重复取数。
 */
export function MarketPopover(props: MarketPopoverProps): ReactElement {
  const kind = props.kind
  const categories =
    Array.isArray(props.categories) && props.categories.length > 0
      ? props.categories
      : CATEGORIES[kind]
  const rows = props.rows
  const groups = Array.isArray(props.groups) ? props.groups : []
  const inlineAuthMap: InlineAuthMap =
    props.inlineAuth !== undefined && props.inlineAuth !== null ? props.inlineAuth : {}
  const errorGroups: PickerErrorGroup[] = []
  const warningGroups: WarningGroup[] = []
  for (let gi = 0; gi < groups.length; gi += 1) {
    const gItem = groups[gi]
    if (gItem === null || gItem === undefined) continue
    const pid = textOf(gItem.providerId)
    if (gItem.status === 'error') {
      errorGroups.push({
        providerId: pid,
        code: gItem.code,
        message: optionalMessageOf(gItem.message),
      })
    } else if (
      kind === 'skill' &&
      gItem.sources !== undefined &&
      gItem.sources !== null &&
      gItem.sources.skillMarket !== undefined &&
      gItem.sources.skillMarket !== null &&
      gItem.sources.skillMarket.status === 'unavailable'
    ) {
      errorGroups.push({
        providerId: pid,
        code: gItem.sources.skillMarket.code,
        message: optionalMessageOf(gItem.sources.skillMarket.message),
      })
    }
    if (textOf(gItem.warning) !== '') {
      warningGroups.push({
        providerId: pid,
        warning: typeof gItem.warning === 'string' ? gItem.warning : textOf(gItem.warning),
      })
    }
  }
  const disabledIds = props.disabledConnectors === undefined ? [] : props.disabledConnectors
  // 当数据是按服务端关键词/分类拉回来时，不再因本地字段差异错杀服务端命中项；
  // 本地即时过滤仅在未发起服务端筛选或继续细化时生效。
  const localCategory =
    textOf(props.remoteCategory) !== '' && props.remoteCategory === props.category
      ? ''
      : props.category
  const filtered = filterRows(kind, rows, props.query, localCategory, disabledIds)
  const recentKeys = recentKeysOf(kind)
  const recentRows: MarketRowData[] = []
  const restRows: MarketRowData[] = []
  for (let index = 0; index < filtered.length; index += 1) {
    const row = filtered[index]
    if (row === undefined) continue
    const key = itemKey(row.providerId, row.id)
    if (props.query === '' && recentKeys.indexOf(key) !== -1) recentRows.push(row)
    else restRows.push(row)
  }
  const isThirdPartySkillMarket = kind === 'skill' && props.category === 'skillMarket'
  const showLibrary = props.activeCount > 1 || isThirdPartySkillMarket
  const noProviders = props.providers.length === 0 && !isThirdPartySkillMarket
  const noActive = props.activeCount === 0 && !isThirdPartySkillMarket

  /**
   * providerId → 显示名：冲突徽标要写清「谁装过」，不能只写 id。
   *
   * 候选列表策略与会话面板同一份（`providerNamer`）：先按已启用列表、再退回全量
   * 列表。这里此前只传 `props.providers`（已启用），于是「装过技能但已被禁用」的
   * 库在工作台显示成显示名、在胶囊显示成裸 id——同一技能两屏徽标不一样。
   */
  const displayNameOf = providerNamer(props.providers, props.allProviders)

  function conflictOwnerOf(row: MarketRowData): string {
    return conflictOwnerNameOf(row, displayNameOf)
  }

  /** 上浮面板与工作台共用的行参数：库是否被选中、冲突归属。 */
  function rowProps(row: MarketRowData): PickerRowSharedProps {
    return {
      kind,
      row,
      showLibrary,
      selected:
        props.currentExpert !== null && props.currentExpert !== undefined
          ? isExpertSelected(props.currentExpert, row)
          : props.selectedKey === itemKey(row.providerId, row.id),
      busy: props.busy,
      providerActive:
        row.providerId === 'third-party-market' || props.activeIds.indexOf(row.providerId) !== -1,
      conflictOwner: conflictOwnerOf(row),
      sessionDisabled: disabledIds.indexOf(row.id) !== -1,
    }
  }

  function renderPopoverAuthBox(eg: PickerErrorGroup): ReactElement {
    const pid = eg.providerId
    return h(InlineAuthBox, {
      key: 'auth-' + pid,
      providerId: pid,
      providerName: displayNameOf(pid),
      message: eg.message,
      authState: inlineAuthMap[pid],
      onStart: () => {
        if (typeof props.onStartAuth === 'function') props.onStartAuth(pid)
      },
      onPoll: () => {
        if (typeof props.onPollAuth === 'function') props.onPollAuth(pid)
      },
      onCancel: () => {
        if (typeof props.onCancelAuth === 'function') props.onCancelAuth(pid)
      },
      onRetry: props.onRetry,
    })
  }

  const alerts: ReactNode[] = []
  for (let e = 0; e < errorGroups.length; e += 1) {
    const eg = errorGroups[e]
    if (eg === undefined) continue
    if (isAuthRequiredCode(eg.code)) {
      alerts.push(renderPopoverAuthBox(eg))
    } else {
      alerts.push(
        h(
          'div',
          { key: 'err-' + eg.providerId, className: 'bz-inline-alert', role: 'alert' },
          h(
            'span',
            null,
            displayNameOf(eg.providerId) +
              '：' +
              (textOf(eg.message) === '' ? '数据源读取失败' : String(eg.message)),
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
        ),
      )
    }
  }
  for (let w = 0; w < warningGroups.length; w += 1) {
    const wg = warningGroups[w]
    if (wg === undefined) continue
    alerts.push(
      h(
        'div',
        { key: 'warn-' + wg.providerId, className: 'bz-inline-alert', role: 'status' },
        h('span', null, wg.warning),
      ),
    )
  }

  // 三块纯渲染收进模块层的 `createPickerRenderers()`：七态收场、来源开关组、当前
  // 专家条。组件体保留数据整形（errorGroups / filtered / recentRows…）与两个现成
  // 函数（rowProps / renderPopoverAuthBox），工厂只负责把形状画出来。
  const renderers = createPickerRenderers({
    kind,
    props,
    alerts,
    filtered,
    recentRows,
    restRows,
    noProviders,
    noActive,
    errorGroups,
    rows,
    rowProps,
    renderPopoverAuthBox,
  })
  const body = renderers.renderBody()
  const sourcePills = renderers.renderSourcePills()
  const currentExpertBar = renderers.renderCurrentExpertBar()
  return h(
    'div',
    { className: 'bz-popover', role: 'region', 'aria-label': '能力集市快捷面板' },
    currentExpertBar,
    h(
      'div',
      { className: 'bz-popover__filters' },
      h(
        'div',
        { className: 'bz-filter-cluster' },
        h('span', { className: 'bz-filter-label' }, '来源'),
        sourcePills.length === 0 ? h(Tag, { kind: 'muted' }, '无已启用来源') : sourcePills,
      ),
      categories.length > 0
        ? h(
            'div',
            { className: 'bz-filter-cluster', role: 'group', 'aria-label': '分类筛选' },
            categories.map((chip) =>
              h(
                'button',
                {
                  key: 'cat-' + chip.id,
                  type: 'button',
                  className: 'bz-cat-chip',
                  'data-on': props.category === chip.id ? 'true' : 'false',
                  'aria-pressed': props.category === chip.id ? 'true' : 'false',
                  'data-category': chip.id,
                  onClick: () => {
                    props.onCategory(chip.id)
                  },
                },
                chip.label,
              ),
            ),
          )
        : null,
    ),
    h('div', { className: 'bz-popover__list', role: 'list' }, body),
    h(
      'div',
      { className: 'bz-popover__searchbar' },
      h('span', { className: 'bz-popover__searchicon' }, searchIcon(13)),
      h('input', {
        type: 'search',
        className: 'bz-popover__searchinput',
        'data-popover-search': kind,
        'aria-label': SEARCH_PLACEHOLDER[kind],
        placeholder: SEARCH_PLACEHOLDER[kind],
        value: props.query,
        onChange: (event: ChangeEvent<HTMLInputElement>) => {
          props.onQuery(event.target.value)
        },
        onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
          if (event.key === 'Enter' && typeof props.onSearchSubmit === 'function') {
            props.onSearchSubmit()
          }
        },
      }),
      h(
        'button',
        {
          type: 'button',
          className: 'bz-popover__fullbtn',
          'data-open-full': 'bar',
          onClick: () => {
            props.onOpenFull()
          },
        },
        gridIcon(12),
        h('span', null, '完整面板'),
      ),
    ),
  )
}
