/**
 * 市场条目行组件：右侧操作区（RowActions）、跨库冲突详情（ConflictDetails）与上浮面板条目行（MarketRow）。
 */
import type { Key, ReactElement } from 'react'
import { textOf } from '../core/format.ts'
import { h } from '../core/react.ts'
import { connectorActionPlan, type ConnectorItemLike } from '../domain/connector-plan.ts'
import { itemKey, type RecentKindId } from '../domain/recent.ts'
import { kindIcon } from './icons.ts'
import {
  Tag,
  connectorActionButtons,
  connectorStateTag,
  type ConnectorActionHandler,
} from './primitives.ts'

type DomElementAttrs = Record<string, unknown> & {
  key?: Key | null
}

export interface MarketRowItem extends ConnectorItemLike {
  providerId: string
  id: string
  name?: string
  displayName?: string
  providerName?: string
  description?: string
  installed?: boolean
}

export interface RowActionsProps {
  kind: RecentKindId | string
  row: MarketRowItem
  busy?: string | null
  selected?: boolean
  sessionDisabled?: boolean
  providerActive?: boolean | null
  conflictOwner?: unknown
  onPick?: () => void
  onClearExpert?: () => void
  onInstall?: (force: boolean) => void
  onUninstall?: () => void
  onToggleConnector?: ConnectorActionHandler<MarketRowItem>
  onAuthorize?: ConnectorActionHandler<MarketRowItem>
  onConnect?: ConnectorActionHandler<MarketRowItem>
  onDisconnect?: ConnectorActionHandler<MarketRowItem>
  onRevoke?: ConnectorActionHandler<MarketRowItem>
}

export interface ConflictDetailsProps {
  owner?: unknown
  slug?: unknown
}

export interface MarketRowProps extends Omit<RowActionsProps, 'onRevoke'> {
  showLibrary?: boolean
}

/**
 * 一行条目的右侧操作区。
 *
 * 专家与技能的可做动作在这里判；连接器一律委托 `connectorActionPlan()`，本函数
 * 只负责把它给的标签与按钮摆成右侧一列。三种状态的文字必须互相可区分
 * （当前使用、已安装、需授权…），不能只靠颜色。
 *
 * 四种「不能做」的原因也在这里判，且必须写明是哪种不能做（`test/two-screen-e2e`
 * 逐条断言文字）：
 * 1. 本会话没选这家库 → 「禁用：未选择该专家库」，条目仍然列出来（只读可见）；
 * 2. 技能已被别的库装过 → 「冲突」+ 禁用安装，并给出跨来源同名不覆盖的原因；
 * 3. 已安装 → 「已安装」+「卸载」，不能改来源（换来源要先卸再装）；
 * 4. 连接器只读目录项（老形状）→ 只标「目录条目」，不给动作。
 */
export function RowActions(props: RowActionsProps): ReactElement {
  const row = props.row
  const kind = props.kind
  const busy = props.busy === itemKey(row.providerId, row.id)
  const providerActive = props.providerActive !== false
  const conflictOwner = textOf(props.conflictOwner)
  const side: ReactElement[] = []
  if (providerActive !== true) {
    // 未选库只给一句话：说清是哪一种不能做，不留只靠灰度的「禁用感」。
    side.push(
      h(
        Tag,
        { key: 'off', kind: 'disabled' },
        kind === 'expert' ? '禁用：未选择该专家库' : '禁用：未选中',
      ),
    )
  } else if (kind === 'expert') {
    if (props.selected === true) {
      side.push(h(Tag, { key: 'cur', kind: 'info' }, '当前使用'))
      const clearAttrs: DomElementAttrs = {
        key: 'clear',
        type: 'button',
        className: 'bz-btn bz-btn--sm bz-btn--ghost',
        'data-clear-expert': row.providerId,
        disabled: busy,
        onClick: () => {
          if (typeof props.onClearExpert === 'function') props.onClearExpert()
        },
      }
      side.push(h('button', clearAttrs, '退出'))
    } else {
      const pickAttrs: DomElementAttrs = {
        key: 'pick',
        type: 'button',
        className: 'bz-btn bz-btn--primary bz-btn--sm',
        'data-pick-expert': itemKey(row.providerId, row.id),
        disabled: busy,
        onClick: () => {
          if (typeof props.onPick === 'function') props.onPick()
        },
      }
      side.push(h('button', pickAttrs, busy === true ? '应用中…' : '选择'))
    }
  } else if (kind === 'skill') {
    if (conflictOwner !== '') {
      side.push(h(Tag, { key: 'conflict', kind: 'danger' }, '冲突'))
      const conflictInstallAttrs: DomElementAttrs = {
        key: 'install',
        type: 'button',
        className: 'bz-btn bz-btn--sm',
        'data-install-skill': itemKey(row.providerId, row.id),
        disabled: true,
        onClick: () => {
          if (typeof props.onInstall === 'function') props.onInstall(false)
        },
      }
      side.push(h('button', conflictInstallAttrs, '安装'))
    } else if (row.installed === true) {
      side.push(h(Tag, { key: 'ok', kind: 'ok' }, '已安装'))
      // 这里只给「卸载」：已安装态再给「重装」等于让人重复下载同一份内容，
      // 而真正缺的能力（把技能从磁盘上撤掉）反而没有入口。技能目录是
      // `<projectRoot>/.dsh/skills/<slug>/`，用户不知道它认的是 project root，
      // 不提供按钮就只能去文件系统里手删。
      const uninstallAttrs: DomElementAttrs = {
        key: 'uninstall',
        type: 'button',
        className: 'bz-btn bz-btn--sm bz-btn--ghost',
        'data-uninstall-skill': itemKey(row.providerId, row.id),
        disabled: busy,
        onClick: () => {
          if (typeof props.onUninstall === 'function') props.onUninstall()
        },
      }
      // 已安装分支里唯一会置 busy 的动作就是卸载，所以文案可以确定。
      side.push(h('button', uninstallAttrs, busy === true ? '卸载中…' : '卸载'))
    } else {
      const installAttrs: DomElementAttrs = {
        key: 'install',
        type: 'button',
        className: 'bz-btn bz-btn--primary bz-btn--sm',
        'data-install-skill': itemKey(row.providerId, row.id),
        disabled: busy,
        onClick: () => {
          if (typeof props.onInstall === 'function') props.onInstall(false)
        },
      }
      side.push(h('button', installAttrs, busy === true ? '安装中…' : '安装'))
    }
  } else {
    // 连接器一律委托 connectorActionPlan()：状态标签与按钮都在那里判，这里只摆位置。
    // 判定与 provider 侧 defaultView() 的 stateKey 优先级对齐，两屏不再各说各话。
    // `sessionDisabled` 同时喂给判定与 aria-pressed：两处各读一次 props 会让
    // 「按钮说启用、语义说已按下」这种自相矛盾的组合有出现的可能。
    const sessionDisabled = props.sessionDisabled === true
    const plan = connectorActionPlan(row, {
      scope: 'session',
      sessionDisabled,
      busy: busy === true,
    })
    side.push(connectorStateTag(plan))
    const built = connectorActionButtons<MarketRowItem>(plan, {
      target: row,
      busy: busy === true,
      sessionDisabled,
      rowId: row.id,
      keyOf: () => itemKey(row.providerId, row.id),
      handlers: {
        'connect-connector': props.onConnect,
        'authorize-connector': props.onAuthorize,
        'toggle-connector': props.onToggleConnector,
        'disconnect-connector': props.onDisconnect,
        revoke: props.onRevoke,
      },
    })
    for (let actionIndex = 0; actionIndex < built.nodes.length; actionIndex += 1) {
      const node = built.nodes[actionIndex]
      if (node !== undefined) side.push(node)
    }
  }
  return h('div', { className: 'bz-doubao-row__side' }, side)
}

/** 冲突条目的说明详情：写清为什么不覆盖，别让人以为是漏了后缀。 */
export function ConflictDetails(props: ConflictDetailsProps): ReactElement | null {
  const owner = textOf(props.owner)
  if (owner === '') return null
  return h(
    'details',
    { className: 'bz-conflict-details' },
    h('summary', null, '查看已有安装（已被 ' + owner + ' 安装）'),
    h(
      'p',
      null,
      '目标目录 ',
      h('code', { className: 'bz-mono' }, '.dsh/skills/' + textOf(props.slug) + '/'),
      ' 已由 ',
      owner,
      ' 安装，跨来源同名不覆盖、不加后缀。',
    ),
  )
}

/** 上浮面板的一行：图标 + 名称 + 一行简介 + 右侧状态/操作。 */
export function MarketRow(props: MarketRowProps): ReactElement {
  const row = props.row
  const kind = props.kind
  const showLib = props.showLibrary === true
  const tone =
    kind === 'expert'
      ? 'blue'
      : kind === 'skill'
        ? 'green'
        : row.connected === true
          ? 'green'
          : 'blue'
  // 行本身的「不可操作」只有一个原因：它所属的库没在本会话被选中。
  // 其余不可操作（已安装、冲突、目录条目）由右侧操作区各自说明，别在这一层重复表达。
  const offSession = props.providerActive !== false && props.providerActive !== true
  const rowAttrs: DomElementAttrs = {
    className: 'bz-doubao-row',
    'data-row-kind': kind,
    'data-id': row.id,
    'data-provider': row.providerId,
    'data-selected': props.selected === true ? 'true' : 'false',
    'data-disabled': offSession === true ? 'true' : 'false',
    role: 'listitem',
  }
  const iconAttrs: DomElementAttrs = {
    className: 'bz-doubao-row__icon',
    'data-tone': tone,
    'aria-hidden': 'true',
  }
  return h(
    'div',
    rowAttrs,
    h(
      'div',
      { className: 'bz-doubao-row__main' },
      h('span', iconAttrs, kindIcon(kind, 13)),
      h(
        'div',
        { className: 'bz-doubao-row__text' },
        h(
          'span',
          { className: 'bz-doubao-row__name' },
          row.name,
          showLib === true && textOf(row.providerName) !== ''
            ? h(Tag, { kind: 'muted' }, row.providerName)
            : null,
        ),
        h(
          'span',
          { className: 'bz-doubao-row__desc' },
          row.description === '' ? '（无描述）' : row.description,
        ),
      ),
    ),
    h(RowActions, {
      kind,
      row,
      busy: props.busy,
      selected: props.selected,
      sessionDisabled: props.sessionDisabled,
      providerActive: props.providerActive,
      conflictOwner: props.conflictOwner,
      onPick: props.onPick,
      onClearExpert: props.onClearExpert,
      onInstall: props.onInstall,
      onUninstall: props.onUninstall,
      onToggleConnector: props.onToggleConnector,
      onAuthorize: props.onAuthorize,
      onConnect: props.onConnect,
      onDisconnect: props.onDisconnect,
    }),
  )
}
