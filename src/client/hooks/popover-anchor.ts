/**
 * 上浮面板的锚点测量、Esc / 点击外部收起 Hook 与 portal 落点样式。
 */
import type { CSSProperties } from 'react'
import { React } from '../core/react.ts'

export interface PopoverAnchor {
  left: number
  bottom: number
  width?: number
}

export interface PopoverAnchorNode {
  getBoundingClientRect?: () => { left: number; top: number; right?: number; width?: number }
  contains?: (target: Node | null) => boolean
}

export interface PopoverAnchorRef {
  readonly current: PopoverAnchorNode | null
}

export interface PopoverAnchorRefs {
  hostRef?: PopoverAnchorRef | null
  popoverRef?: PopoverAnchorRef | null
  width?: number
  offsetLeft?: number
  align?: 'left' | 'right'
  bounds?: { left: number; width: number } | null
}

/**
 * 上浮面板的锚点测量 + Esc 收起 + 点击外部收起。
 *
 * `setActive` 必须是 state setter 本身（React 保证同一引用），关闭时以 `null`
 * 写回——所以这个 hook 的 deps 稳定，不会每次渲染重装一遍监听器。
 * 没有真实 DOM（node 夹具、SSR）时整套降级为 `anchor === null`，面板退回内联渲染。
 */
export function usePopoverAnchor(
  active: boolean,
  setActive: (next: null) => void,
  refs?: PopoverAnchorRefs | null,
): PopoverAnchor | null {
  const anchorPair = React.useState<PopoverAnchor | null>(null)
  const anchor = anchorPair[0]
  const setAnchor = anchorPair[1]
  const hostRef = refs === undefined || refs === null ? null : (refs.hostRef ?? null)
  const popoverRef = refs === undefined || refs === null ? null : (refs.popoverRef ?? null)
  const maxPopWidth =
    refs !== undefined && refs !== null && typeof refs.width === 'number' && refs.width > 0
      ? refs.width
      : 680
  const align: 'left' | 'right' =
    refs !== undefined && refs !== null && refs.align === 'right' ? 'right' : 'left'
  const boundsLeft =
    refs !== undefined &&
    refs !== null &&
    refs.bounds !== undefined &&
    refs.bounds !== null &&
    typeof refs.bounds.left === 'number'
      ? refs.bounds.left
      : null
  const boundsWidth =
    refs !== undefined &&
    refs !== null &&
    refs.bounds !== undefined &&
    refs.bounds !== null &&
    typeof refs.bounds.width === 'number' &&
    refs.bounds.width > 0
      ? refs.bounds.width
      : null
  const offsetLeft =
    refs !== undefined && refs !== null && typeof refs.offsetLeft === 'number'
      ? refs.offsetLeft
      : align === 'right'
        ? 0
        : -120

  React.useEffect(() => {
    if (active !== true) {
      setAnchor(null)
      return undefined
    }
    if (
      typeof window === 'undefined' ||
      window === null ||
      typeof document === 'undefined' ||
      document === null
    ) {
      return undefined
    }
    const updateAnchor = (): void => {
      const node = hostRef === null ? null : hostRef.current
      if (node === null || node === undefined || typeof node.getBoundingClientRect !== 'function') {
        setAnchor(null)
        return
      }
      const rect = node.getBoundingClientRect()
      const docEl =
        typeof document !== 'undefined' && document !== null ? document.documentElement : undefined
      const docW =
        docEl !== null && docEl !== undefined && typeof docEl.clientWidth === 'number'
          ? docEl.clientWidth
          : 0
      const docH =
        docEl !== null && docEl !== undefined && typeof docEl.clientHeight === 'number'
          ? docEl.clientHeight
          : 0
      const vw = docW > 0 ? docW : Number(window.innerWidth) || 1024
      const vh = docH > 0 ? docH : Number(window.innerHeight) || 768
      const bottom = Math.max(12, vh - rect.top + (align === 'right' ? 8 : 10))
      if (boundsLeft !== null && boundsWidth !== null) {
        const popWidth = Math.min(boundsWidth, maxPopWidth, Math.max(200, vw - 24))
        const rawLeft = boundsWidth > popWidth ? boundsLeft + boundsWidth - popWidth : boundsLeft
        const left = Math.max(12, Math.min(rawLeft, vw - popWidth - 12))
        setAnchor({
          left: Math.round(left),
          bottom: Math.round(bottom),
          width: Math.round(popWidth),
        })
        return
      }
      const popWidth = Math.min(maxPopWidth, Math.max(200, vw - 24))
      const rawLeft =
        align === 'right'
          ? (typeof rect.right === 'number'
              ? rect.right
              : rect.left + (typeof rect.width === 'number' ? rect.width : 0)) -
            popWidth +
            offsetLeft
          : rect.left + offsetLeft
      const left = Math.max(12, Math.min(rawLeft, vw - popWidth - 12))
      setAnchor({ left: Math.round(left), bottom: Math.round(bottom) })
    }
    updateAnchor()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setActive(null)
    }
    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      const hostNode = hostRef === null ? null : hostRef.current
      const popNode = popoverRef === null ? null : popoverRef.current
      if (
        hostNode !== null &&
        hostNode !== undefined &&
        typeof hostNode.contains === 'function' &&
        hostNode.contains(target)
      ) {
        return
      }
      if (
        popNode !== null &&
        popNode !== undefined &&
        typeof popNode.contains === 'function' &&
        popNode.contains(target)
      ) {
        return
      }
      setActive(null)
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', updateAnchor)
      window.addEventListener('scroll', updateAnchor, true)
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onKeyDown)
      document.addEventListener('mousedown', onMouseDown)
    }
    return () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', updateAnchor)
        window.removeEventListener('scroll', updateAnchor, true)
      }
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onKeyDown)
        document.removeEventListener('mousedown', onMouseDown)
      }
    }
  }, [
    active,
    setActive,
    hostRef,
    popoverRef,
    maxPopWidth,
    offsetLeft,
    align,
    boundsLeft,
    boundsWidth,
  ])

  return anchor
}

/**
 * 上浮面板的落点样式：锚点还没量出来时先隐藏，且绝不参与输入栏布局。
 *
 * `anchor === null` 的首帧如果退回内联渲染，面板会作为 `.bz-host` 的 flex 子项参与布局，
 * 把 28px 高的胶囊行撑高并错位；挂进 portal 并隐藏不碰输入栏布局，等锚点落地再显示。
 */
export function popoverPortalStyle(anchor: PopoverAnchor | null): CSSProperties {
  if (anchor === null) return { visibility: 'hidden' }
  if (typeof anchor.width === 'number' && anchor.width > 0) {
    return {
      left: String(anchor.left) + 'px',
      bottom: String(anchor.bottom) + 'px',
      width: String(anchor.width) + 'px',
    }
  }
  return { left: String(anchor.left) + 'px', bottom: String(anchor.bottom) + 'px' }
}
