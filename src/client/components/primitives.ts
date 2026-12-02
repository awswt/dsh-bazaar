/**
 * 前端基础展示原语、连接器状态/动作按钮组装与 body 遮罩挂载点。
 */
import type { Key, ReactElement, ReactNode } from 'react'
import { createPortal, h } from '../core/react.ts'
import type { NoticePayload } from '../core/scopes.ts'

type DomElementAttrs = Record<string, unknown> & {
  key?: Key | null
}

export interface TagProps {
  kind?: string
  title?: string
  role?: string
  busy?: boolean
  children?: ReactNode
}

export interface ConnectorPlanTag {
  kind: string
  text: string
  title: string
}

export interface ConnectorPlanAction {
  key: string
  kind: string
  label: string
  busyLabel: string
  data: string
  disabled?: boolean
}

export interface ConnectorActionPlanLike {
  tag: ConnectorPlanTag
  actions: readonly ConnectorPlanAction[]
  reason?: string | null
}

export type ConnectorActionHandler<T = unknown> = (row: T) => void

export interface ConnectorActionButtonsOptions<T = unknown> {
  target: T
  busy?: boolean
  sessionDisabled?: boolean
  rowId?: string | null
  keyOf?: (row: T) => string
  handlers?: Record<string, ConnectorActionHandler<T> | undefined>
}

export interface ConnectorActionButtonsResult {
  nodes: ReactElement[]
  missing: string[]
}

export interface FieldProps {
  label: ReactNode
  labelId?: string | null
  labelTag?: ReactNode
  errorId?: string | null
  invalid?: boolean
  hint?: ReactNode
  children?: ReactNode
}

export interface StateBlockProps {
  kind?: string
  title?: ReactNode
  children?: ReactNode
}

export interface SkeletonProps {
  widths?: readonly string[]
}

export interface NoticeProps {
  notice?: NoticePayload | null
}

/**
 * 状态徽标。`title` / `role` / `aria-busy` 要能透传——`unsupported` 条目的原因
 * （「CLI 命令行套件（无 MCP 端点）」）与「授权中」的忙态都挂在这三处上。
 * 之前只认 `kind` 与 `children`，传进来的 `title` 被静默丢弃，鼠标悬停看不到原因。
 */
export function Tag(props: TagProps): ReactElement {
  const attrs: DomElementAttrs = {
    className: 'bz-tag',
    'data-kind': props.kind === undefined ? 'info' : props.kind,
  }
  if (typeof props.title === 'string' && props.title !== '') attrs.title = props.title
  if (typeof props.role === 'string' && props.role !== '') attrs.role = props.role
  if (props.busy === true) {
    attrs['aria-busy'] = 'true'
    if (attrs.role === undefined) attrs.role = 'status'
  }
  return h('span', attrs, props.children)
}

/**
 * 连接器一行的状态标签：`connectorActionPlan()` 给什么就显示什么，不做二次判定。
 *
 * `busy` 只在 `kind === 'loading'` 时给——`Tag` 会把它翻成 `aria-busy="true"` 与
 * `role="status"`，读屏才知道这一行正在等上游。抽之前只有设置页传了这一项。
 */
export function connectorStateTag(plan: Pick<ConnectorActionPlanLike, 'tag'>): ReactElement {
  return h(
    Tag,
    {
      key: 'state',
      kind: plan.tag.kind,
      title: plan.tag.title,
      busy: plan.tag.kind === 'loading',
    },
    plan.tag.text,
  )
}

/**
 * 把 `connectorActionPlan()` 给的 action 描述摆成 `button` 节点。
 *
 *   - `handlers` 由调用方显式给（两屏的 props 名字不同，但键就是 `data` 语义名）。
 *   - 缺 handler **不静默**：跳过并把 `data` 记进 `missing`，调用方可以断言，
 *     `test/connector-action-buttons.test.mjs` 就是拿它做反向控制的。
 *   - `onClick` 一律包一层并把 `options.target` 传进去：会话面板的 handler 已经
 *     闭包住了 row、忽略实参，设置页的 handler 需要实参——同一层包法两边都对。
 *   - `data-toggle-connector` 用 `options.rowId`（裸 id），其余用 `options.keyOf(target)`
 *     （`providerId:id`）：停用开关是「一行一个开关」，两屏的 e2e 用同一个选择器驱动。
 */
export function connectorActionButtons<T = unknown>(
  plan: Pick<ConnectorActionPlanLike, 'actions'>,
  options?: ConnectorActionButtonsOptions<T> | null,
): ConnectorActionButtonsResult {
  if (options === undefined || options === null) {
    const missing: string[] = []
    for (let index = 0; index < plan.actions.length; index += 1) {
      const action = plan.actions[index]
      if (action !== undefined) missing.push(action.data)
    }
    return { nodes: [], missing }
  }
  const handlers =
    options.handlers === undefined || options.handlers === null ? {} : options.handlers
  const target = options.target
  const busy = options.busy === true
  const sessionDisabled = options.sessionDisabled === true
  const nodes: ReactElement[] = []
  const missing: string[] = []
  for (let index = 0; index < plan.actions.length; index += 1) {
    const action = plan.actions[index]
    if (action === undefined) continue
    const handler = handlers[action.data]
    if (typeof handler !== 'function') {
      missing.push(action.data)
      continue
    }
    const attrs: DomElementAttrs = {
      key: action.key,
      type: 'button',
      className:
        'bz-btn bz-btn--sm' +
        (action.kind === 'primary' ? ' bz-btn--primary' : '') +
        (action.kind === 'danger' ? ' bz-btn--danger' : ''),
      disabled: action.disabled === true,
      'aria-disabled': action.disabled === true ? 'true' : 'false',
      onClick: () => {
        handler(target)
      },
    }
    attrs['data-' + action.data] =
      action.data === 'toggle-connector'
        ? options.rowId
        : typeof options.keyOf === 'function'
          ? options.keyOf(target)
          : undefined
    // 停用/启用是同一个开关的两个方向，光看文案读屏分不出当前态：
    // 按下 = 已启用，与 DESIGN.md 的连接器条目两行一致。
    if (action.data === 'toggle-connector') {
      attrs['aria-pressed'] = sessionDisabled === true ? 'false' : 'true'
    }
    nodes.push(h('button', attrs, busy === true ? action.busyLabel : action.label))
  }
  return { nodes, missing }
}

/**
 * 一个字段：标签 + 值 + 说明。`invalid` 时挂 `aria-invalid` 与锚定说明 id，
 * 让「错在哪 / 怎么改」被读屏念出来，而不是只靠红边。
 */
export function Field(props: FieldProps): ReactElement {
  const errorId = props.errorId === undefined ? null : props.errorId
  const labelAttrs: DomElementAttrs = {
    className: 'bz-field-label',
    id: props.labelId === undefined ? null : props.labelId,
  }
  const hintAttrs: DomElementAttrs = {
    className: 'bz-field-hint' + (props.invalid === true ? ' bz-field-hint--error' : ''),
    id: errorId,
  }
  return h(
    'div',
    { className: 'bz-field' + (props.invalid === true ? ' bz-field--invalid' : '') },
    h(
      'div',
      labelAttrs,
      props.label,
      props.labelTag === undefined || props.labelTag === null ? null : props.labelTag,
    ),
    h('div', { className: 'bz-field-value' }, props.children),
    props.hint === undefined || props.hint === null ? null : h('p', hintAttrs, props.hint),
  )
}

export function StateBlock(props: StateBlockProps): ReactElement {
  const error = props.kind === 'error'
  const loading = props.kind === 'loading'
  const attrs: DomElementAttrs = {
    className:
      'bz-state-block' +
      (error ? ' bz-state-block--error' : loading ? ' bz-state-block--loading' : ''),
    role: error ? 'alert' : 'status',
  }
  if (loading === true) attrs['aria-busy'] = 'true'
  return h('div', attrs, h('b', null, props.title), props.children)
}

export function Skeleton(props: SkeletonProps): ReactElement {
  const widths = props.widths === undefined ? ['w80', 'w60', 'w80'] : props.widths
  const rows: ReactElement[] = []
  for (let index = 0; index < widths.length; index += 1) {
    const width = widths[index]
    if (width === undefined) continue
    rows.push(h('div', { key: 'skel-' + index, className: 'bz-skel bz-skel--' + width }))
  }
  return h('div', { 'aria-hidden': 'true' }, rows)
}

export function Notice(props: NoticeProps): ReactElement | null {
  const message = props.notice
  if (message === null || message === undefined || message.text === '') return null
  const attrs: DomElementAttrs = {
    className: 'bz-toast',
    'data-kind': message.kind === 'error' ? 'error' : 'ok',
    role: 'status',
  }
  return h('p', attrs, message.text)
}

/**
 * 所有 `.bz-confirm` 类遮罩的唯一挂载点：必须挂到 body，和 `.bz-popover-portal`
 * 处于同一层叠上下文，`z-index:2030` 才能压过弹层的 `2010`。留在会话/设置面板
 * 内部时，父级的 transform / overflow 会先造出一个局部层叠上下文，数值再高也没用。
 */
export function mountBodyOverlay(node: ReactNode): ReactNode {
  if (
    typeof createPortal === 'function' &&
    typeof document !== 'undefined' &&
    document !== null &&
    document.body !== null &&
    document.body !== undefined
  ) {
    try {
      return createPortal(node, document.body)
    } catch {
      return node
    }
  }
  return node
}
