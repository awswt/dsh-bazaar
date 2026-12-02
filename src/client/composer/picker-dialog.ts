/**
 * 完整面板弹窗外壳（PickerDialog）、面板崩溃边界（DialogBoundary）与快捷弹层行数上限。
 */
import type { MouseEvent, ReactNode } from 'react'
import { closeIcon } from '../components/icons.ts'
import { PACKAGE_ID } from '../core/constants.ts'
import type { ClientRecord } from '../core/http.ts'
import { React, createPortal, h } from '../core/react.ts'
import type { RecentKindId } from '../domain/recent.ts'
import { SessionPanel } from '../session/session-panel.ts'

// 快捷弹层是「预览」，不是完整市场：每个域默认只渲染前 5 行，完整列表走
// 「查看全部 / 完整面板」。常用项优先，剩余名额再给推荐/更多结果。
export const MARKET_POPOVER_LIMIT = 5

export interface PickerDialogProps {
  open?: boolean
  sessionId?: string | null
  initialTab?: RecentKindId
  onStateChange?: (payload: ClientRecord | null) => void
  onGotoSettings?: () => void
  onClose?: () => void
}

export interface DialogBoundaryProps {
  children?: ReactNode
}

export interface DialogBoundaryState {
  failed: boolean
}

/**
 * 完整面板外壳。hook 全部在顶层：`if (props.open !== true) return null`
 * 必须排在所有 hook 之后（`test/hook-order.test.mjs` 反向断言这一条）。
 */
export function PickerDialog(props: PickerDialogProps): ReactNode {
  const readyPair = React.useState(false)
  const ready = readyPair[0]
  const setReady = readyPair[1]
  const panelRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    setReady(true)
  }, [])

  React.useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && typeof props.onClose === 'function') props.onClose()
    }
    if (typeof document === 'undefined' || document === null) return undefined
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [props.onClose])

  React.useEffect(() => {
    const node = panelRef.current
    if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus()
  }, [props.open])

  if (props.open !== true) return null

  const panel = h(
    'div',
    {
      className: 'bz-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '能力集市 · 完整工作台',
    },
    h(
      'div',
      { className: 'bz-modal__head' },
      h(
        'div',
        null,
        h('h3', { className: 'bz-modal__title' }, '能力集市 · 完整工作台'),
        h(
          'p',
          { className: 'bz-modal__sub' },
          '只列出设置页已启用的 Provider：选专家、装技能、控制本会话连接器。',
        ),
      ),
      h(
        'div',
        { className: 'bz-modal__head-right' },
        h(
          'button',
          {
            type: 'button',
            className: 'bz-icon-close',
            'aria-label': '关闭完整面板',
            onClick: () => {
              if (typeof props.onClose === 'function') props.onClose()
            },
          },
          closeIcon(),
        ),
      ),
    ),
    h(
      'div',
      { ref: panelRef, className: 'bz-modal__shell', tabIndex: -1 },
      ready === true
        ? h(SessionPanel, {
            sessionId: props.sessionId,
            initialTab: props.initialTab,
            onStateChange: props.onStateChange,
            onGotoSettings: props.onGotoSettings,
          })
        : null,
    ),
    h(
      'div',
      { className: 'bz-modal__foot' },
      h(
        'span',
        { className: 'bz-note' },
        '提示：要彻底启用/禁用某个 Provider，或配置账号与凭据，请前往「设置 → 集市」。',
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'bz-btn bz-btn--sm',
          onClick: () => {
            if (typeof props.onClose === 'function') props.onClose()
          },
        },
        '关闭（Esc）',
      ),
    ),
  )

  const scrim = h(
    'div',
    {
      className: 'bz-overlay',
      onMouseDown: (event: MouseEvent<HTMLDivElement>) => {
        if (event.target === event.currentTarget && typeof props.onClose === 'function')
          props.onClose()
      },
    },
    panel,
  )

  if (typeof document !== 'undefined' && document !== null && typeof createPortal === 'function') {
    try {
      return createPortal(scrim, document.body)
    } catch {
      return scrim
    }
  }
  return scrim
}

const ComponentBase =
  typeof React.Component === 'function'
    ? React.Component
    : (class FallbackComponent<P = Record<string, unknown>, S = Record<string, unknown>> {
        props: P
        state: S

        constructor(props: P) {
          this.props = props
          this.state = {} as S
        }
      } as unknown as typeof React.Component)

/**
 * 面板崩溃兜底：宿主 SlotErrorBoundary 对非链式槽位不接管，
 * 所以这里自己接住，崩的只是面板，输入框旁边那颗按钮还在。
 */
export class DialogBoundary extends ComponentBase<DialogBoundaryProps, DialogBoundaryState> {
  static getDerivedStateFromError(): DialogBoundaryState {
    return { failed: true }
  }

  constructor(props: DialogBoundaryProps) {
    super(props)
    this.state = { failed: false }
  }

  componentDidCatch(error: unknown): void {
    if (typeof console !== 'undefined' && console !== null && typeof console.error === 'function') {
      console.error(
        '[' + PACKAGE_ID + '] market dialog crashed; the composer entry stays mounted:',
        error,
      )
    }
  }

  render(): ReactNode {
    if (this.state.failed === true) return null
    return this.props.children === undefined ? null : this.props.children
  }
}
