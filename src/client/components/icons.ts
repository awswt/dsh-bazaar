/**
 * 前端 SVG 图标原语与设置页槽位图标。
 */
import type { Key, ReactElement, ReactNode } from 'react'
import { h } from '../core/react.ts'

export type SvgPathExtra = Record<string, string | number | boolean | undefined>

type SvgElementAttrs = Record<string, string | number | boolean | undefined> & {
  key?: Key | null
}

export interface SettingsIconProps {
  size?: number | string | null
  active?: boolean
}

export function svg(paths: ReactNode, size?: number): ReactElement {
  const box = size === undefined ? 14 : size
  const attrs: SvgElementAttrs = {
    viewBox: '0 0 16 16',
    width: box,
    height: box,
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
  }
  return h('svg', attrs, paths)
}

export function strokePath(d: string, extra?: SvgPathExtra): ReactElement {
  const attrs: SvgElementAttrs = {
    d,
    stroke: 'currentColor',
    'stroke-width': 1.5,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  }
  if (extra !== undefined) {
    const keys = Object.keys(extra)
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]
      if (key !== undefined) attrs[key] = extra[key]
    }
  }
  return h('path', attrs)
}

export function personIcon(size?: number): ReactElement {
  return svg(
    [
      strokePath('M8 7.6a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6Z'),
      strokePath('M3.2 13.6a4.8 4.8 0 0 1 9.6 0'),
    ],
    size,
  )
}

export function boltIcon(size?: number): ReactElement {
  return svg([strokePath('M8.6 1.8 4 8.6h3.6L7 14.2l5.4-7H8.9l-.3-5.4Z')], size)
}

export function plugIcon(size?: number): ReactElement {
  return svg(
    [
      strokePath('M6 2.2v3M10 2.2v3M4 5h8v2.8A3.8 3.8 0 0 1 8.2 11.6h-.4A3.8 3.8 0 0 1 4 7.8V5Z'),
      strokePath('M8 11.6v2.2'),
    ],
    size,
  )
}

/** 通用兜底图标：未知 kind 用它。记忆能力已从前端下线，它不再代表任何域。 */
export function memoryIcon(size?: number): ReactElement {
  const circleAttrs: SvgElementAttrs = {
    cx: 8,
    cy: 8,
    r: 5.6,
    stroke: 'currentColor',
    'stroke-width': 1.35,
  }
  return svg([h('circle', circleAttrs), strokePath('M8 4.8v3.4l2.2 1.4')], size)
}

export function searchIcon(size?: number): ReactElement {
  const circleAttrs: SvgElementAttrs = {
    cx: 7,
    cy: 7,
    r: 4.4,
    stroke: 'currentColor',
    'stroke-width': 1.4,
  }
  return svg([h('circle', circleAttrs), strokePath('M10.4 10.4l3.2 3.2')], size)
}

export function closeIcon(size?: number): ReactElement {
  return svg([strokePath('M4 4l8 8M12 4l-8 8', { 'stroke-width': 1.7 })], size)
}

export function chevronIcon(size?: number): ReactElement {
  return svg([strokePath('M6.4 3.6 10.4 8l-4 4.4', { 'stroke-width': 1.8 })], size)
}

export function moreIcon(size?: number): ReactElement {
  const dot = (cx: number): ReactElement =>
    h('circle', {
      key: String(cx),
      cx,
      cy: 8,
      r: 1.25,
      fill: 'currentColor',
    })
  return svg([dot(3.4), dot(8), dot(12.6)], size)
}

export function gridIcon(size?: number): ReactElement {
  const rect1: SvgElementAttrs = {
    x: 2.4,
    y: 2.4,
    width: 4.6,
    height: 4.6,
    rx: 1.2,
    stroke: 'currentColor',
    'stroke-width': 1.35,
  }
  const rect2: SvgElementAttrs = {
    x: 9,
    y: 2.4,
    width: 4.6,
    height: 4.6,
    rx: 1.2,
    stroke: 'currentColor',
    'stroke-width': 1.35,
  }
  const rect3: SvgElementAttrs = {
    x: 2.4,
    y: 9,
    width: 4.6,
    height: 4.6,
    rx: 1.2,
    stroke: 'currentColor',
    'stroke-width': 1.35,
  }
  const rect4: SvgElementAttrs = {
    x: 9,
    y: 9,
    width: 4.6,
    height: 4.6,
    rx: 1.2,
    stroke: 'currentColor',
    'stroke-width': 1.35,
  }
  return svg([h('rect', rect1), h('rect', rect2), h('rect', rect3), h('rect', rect4)], size)
}

export function kindIcon(kind: string | null | undefined, size?: number): ReactElement {
  if (kind === 'expert') return personIcon(size)
  if (kind === 'skill') return boltIcon(size)
  if (kind === 'connector') return plugIcon(size)
  return memoryIcon(size)
}

export function SettingsIcon(props: SettingsIconProps): ReactElement {
  const size = props.size === undefined || props.size === null ? 16 : props.size
  const attrs: SvgElementAttrs = {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    'aria-hidden': 'true',
    focusable: 'false',
    'data-active': props.active === true ? 'true' : 'false',
  }
  return h(
    'svg',
    attrs,
    h('path', {
      fill: 'currentColor',
      d: 'M2 3.5A1.5 1.5 0 0 1 3.5 2h3A1.5 1.5 0 0 1 8 3.5v3A1.5 1.5 0 0 1 6.5 8h-3A1.5 1.5 0 0 1 2 6.5v-3zm6 0A1.5 1.5 0 0 1 9.5 2h3A1.5 1.5 0 0 1 14 3.5v3A1.5 1.5 0 0 1 12.5 8h-3A1.5 1.5 0 0 1 8 6.5v-3zM2 9.5A1.5 1.5 0 0 1 3.5 8h3A1.5 1.5 0 0 1 8 9.5v3A1.5 1.5 0 0 1 6.5 14h-3A1.5 1.5 0 0 1 2 12.5v-3zm6 0A1.5 1.5 0 0 1 9.5 8h3a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-3A1.5 1.5 0 0 1 8 12.5v-3z',
    }),
  )
}
