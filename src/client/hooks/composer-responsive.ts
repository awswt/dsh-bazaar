/**
 * 对话输入栏自适应宽度测量与收纳规划 Hook。
 *
 * 宿主 `.row` 同时放左侧 `.tools`（`+`、权限、其他插件如 AI 控制电脑、本插件 `.bz-host`）
 * 与右侧 `.trailing`（额度、优化、模型、发送）。若本插件胶囊总宽超出剩余空间，
 * 宿主 `.trailing` 会被迫换行，或 `.bz-host` 在窄窗被裁切。
 *
 * 本模块只测量 `.row`、`.tools` 中除自身以外的兄弟、以及 `.trailing` 的真实占位，
 * 不反依赖 `.bz-host` 自身宽度，从根源避免 ResizeObserver 振荡；随窗口或兄弟按钮
 * 宽度变化实时在「全展开 → 紧凑副标 → 无副标 → 逐项收纳进 ···」之间平滑切换。
 */
import { React } from '../core/react.ts'
import type { RecentKindId } from '../domain/recent.ts'

export type ComposerSubMode = 'full' | 'compact' | 'none'

export interface ResponsivePillSpec {
  id: RecentKindId
  label: string
  sub: string
  count: number
}

export interface ResponsivePillMeasure {
  id: RecentKindId
  fullWidth: number
  compactWidth: number
  bareWidth: number
}

export interface ComposerLayoutPlan {
  visibleIds: RecentKindId[]
  overflowIds: RecentKindId[]
  showFullBtn: boolean
  showMoreBtn: boolean
  subMode: ComposerSubMode
}

export interface PlanOverflowOptions {
  gap?: number
  fullBtnWidth?: number
  moreBtnWidth?: number
}

export interface ResponsiveHostRef {
  readonly current: HTMLElement | null
}

export interface ComposerDockAnchor {
  left: number
  right: number
  bottom: number
  width: number
  maxWidth: number
  budget: number
  occluded: boolean
}

const DEFAULT_GAP = 4
const DEFAULT_FULL_BTN_WIDTH = 28
const DEFAULT_MORE_BTN_WIDTH = 28
const DEFAULT_SAFETY_MARGIN = 12
const MAX_CONTENTS_DEPTH = 8

/** 估算单个中文/ASCII 混排文本的视觉像素宽（12px font-size，偏保守防误判换行）。 */
function estimateTextPx(text: string): number {
  let width = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    width += code > 0x7f ? 12.2 : 7
  }
  return Math.ceil(width)
}

/** 按文案估算胶囊在三种副标模式下的占位宽度（包含图标、内边距、箭头与边框）。 */
export function estimatePillMeasure(spec: ResponsivePillSpec): ResponsivePillMeasure {
  // 固定骨架：左 padding 7 + 图标 14 + gap 4 + 文字 + gap 4 + 箭头 10 + 右 padding 7 + 边框 2 = 48
  const baseChrome = 48
  const labelPx = estimateTextPx(spec.label)
  const bareWidth = baseChrome + labelPx
  const trimmedSub = spec.sub.trim()
  if (trimmedSub === '') {
    return { id: spec.id, fullWidth: bareWidth, compactWidth: bareWidth, bareWidth }
  }
  const subTextPx = estimateTextPx('· ' + trimmedSub) + 4
  const fullSubPx = Math.min(subTextPx, 92)
  const compactSubPx = Math.min(subTextPx, 52)
  // 数字计数（如 "· 1"）很短，在无文字副标档仍保留短数字时只加极小宽度；长文本副标隐藏。
  const isShortCounter = /^\d{1,2}$/.test(trimmedSub)
  return {
    id: spec.id,
    fullWidth: bareWidth + fullSubPx,
    compactWidth: bareWidth + compactSubPx,
    bareWidth: isShortCounter ? bareWidth + subTextPx : bareWidth,
  }
}

function rowWidth(widths: readonly number[], gap: number): number {
  if (widths.length === 0) return 0
  let sum = 0
  for (let index = 0; index < widths.length; index += 1) {
    sum += widths[index] ?? 0
  }
  return sum + gap * (widths.length - 1)
}

/**
 * 纯函数：给定 `.bz-host` 可用预算与三枚胶囊宽度，选出不换行的最舒展档位。
 *
 * `budget === null` 代表非浏览器/无法测量的环境（如离线单测），保持全展开。
 */
export function planComposerOverflow(
  budget: number | null,
  measures: readonly ResponsivePillMeasure[],
  options?: PlanOverflowOptions | null,
): ComposerLayoutPlan {
  const allIds = measures.map((item) => item.id)
  if (budget === null || !Number.isFinite(budget)) {
    return {
      visibleIds: allIds,
      overflowIds: [],
      showFullBtn: true,
      showMoreBtn: false,
      subMode: 'full',
    }
  }
  const gap = options?.gap ?? DEFAULT_GAP
  const fullBtnWidth = options?.fullBtnWidth ?? DEFAULT_FULL_BTN_WIDTH
  const moreBtnWidth = options?.moreBtnWidth ?? DEFAULT_MORE_BTN_WIDTH

  const widthOf = (item: ResponsivePillMeasure, mode: ComposerSubMode): number => {
    if (mode === 'full') return item.fullWidth
    if (mode === 'compact') return item.compactWidth
    return item.bareWidth
  }

  // 1. 全部胶囊 + 完整面板按钮：依次尝试 full / compact / none 副标。
  const subModes: readonly ComposerSubMode[] = ['full', 'compact', 'none']
  for (let m = 0; m < subModes.length; m += 1) {
    const mode = subModes[m] as ComposerSubMode
    const widths = measures.map((item) => widthOf(item, mode))
    widths.push(fullBtnWidth)
    if (rowWidth(widths, gap) <= budget) {
      return {
        visibleIds: allIds,
        overflowIds: [],
        showFullBtn: true,
        showMoreBtn: false,
        subMode: mode,
      }
    }
  }

  // 2. 从右到左逐步把胶囊与完整面板按钮收纳进 `···` 溢出触发器。
  for (let keep = measures.length - 1; keep >= 1; keep -= 1) {
    const visible = measures.slice(0, keep)
    const overflow = measures.slice(keep)
    const tryModes: readonly ComposerSubMode[] = ['compact', 'none']
    for (let m = 0; m < tryModes.length; m += 1) {
      const mode = tryModes[m] as ComposerSubMode
      const widths = visible.map((item) => widthOf(item, mode))
      widths.push(moreBtnWidth)
      if (rowWidth(widths, gap) <= budget) {
        return {
          visibleIds: visible.map((item) => item.id),
          overflowIds: overflow.map((item) => item.id),
          showFullBtn: false,
          showMoreBtn: true,
          subMode: mode,
        }
      }
    }
  }

  // 3. 极窄窗口：全部收纳进单枚 `···` 按钮（与豆包窄栏一致），保证零换行、零裁切。
  return {
    visibleIds: [],
    overflowIds: allIds,
    showFullBtn: false,
    showMoreBtn: true,
    subMode: 'none',
  }
}

function parseOptionalPx(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const num = Number.parseFloat(value)
  return Number.isFinite(num) ? num : null
}

function parsePx(value: string | null | undefined): number {
  return parseOptionalPx(value) ?? 0
}

function computedStyleOf(el: Element): CSSStyleDeclaration | null {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return null
  return window.getComputedStyle(el)
}

function isContentsDisplay(el: Element): boolean {
  const style = computedStyleOf(el)
  return style !== null && style.display === 'contents'
}

function isElementVisible(el: Element): boolean {
  const style = computedStyleOf(el)
  if (style === null) return true
  return style.display !== 'none' && style.visibility !== 'hidden'
}

interface ComposerContainers {
  toolsEl: HTMLElement
  rowEl: HTMLElement
}

/**
 * 向上穿透宿主 Slot 与插件常用的 `display: contents` 无盒包装层，
 * 定位真正参与 flex 排版的 `.tools` 与 `.row` 容器。
 */
function findComposerContainers(hostNode: HTMLElement): ComposerContainers | null {
  let cur: HTMLElement | null = hostNode.parentElement
  let hops = 0
  while (cur !== null && hops < MAX_CONTENTS_DEPTH && isContentsDisplay(cur)) {
    cur = cur.parentElement
    hops += 1
  }
  const toolsEl = cur
  if (toolsEl === null) return null

  cur = toolsEl.parentElement
  hops = 0
  while (cur !== null && hops < MAX_CONTENTS_DEPTH && isContentsDisplay(cur)) {
    cur = cur.parentElement
    hops += 1
  }
  const rowEl = cur
  if (rowEl === null) return null
  return { toolsEl, rowEl }
}

/**
 * 按 CSS Flexbox 语义把容器内的 `display: contents` 后代打平，
 * 收集真正参与外层 flex 布局与 gap 计算的可见兄弟元素。
 */
function collectVisibleFlexItems(container: Element, excludeNode: Element, depth = 0): Element[] {
  if (depth > MAX_CONTENTS_DEPTH) return []
  const items: Element[] = []
  const children = container.children
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]
    if (child === undefined || child === excludeNode) continue
    const style = computedStyleOf(child)
    if (style !== null && style.display === 'none') continue
    if (style !== null && style.display === 'contents') {
      const nested = collectVisibleFlexItems(child, excludeNode, depth + 1)
      for (let subIndex = 0; subIndex < nested.length; subIndex += 1) {
        const subItem = nested[subIndex]
        if (subItem !== undefined) items.push(subItem)
      }
      continue
    }
    if (!isElementVisible(child)) continue
    items.push(child)
  }
  return items
}

/**
 * 测量宿主输入栏留给 `.bz-host` 的最大单行宽度预算。
 *
 * 返回 `null` 表示未挂载到真实带尺寸的 DOM（例如离线测试夹具）。
 */
export function measureComposerBudget(hostNode: HTMLElement | null): number | null {
  if (hostNode === null || typeof window === 'undefined') return null
  const containers = findComposerContainers(hostNode)
  if (containers === null) return null
  const toolsEl = containers.toolsEl
  const rowEl = containers.rowEl

  const clientW = typeof rowEl.clientWidth === 'number' ? rowEl.clientWidth : 0
  const rowWidthPx =
    clientW > 0
      ? clientW
      : typeof rowEl.getBoundingClientRect === 'function'
        ? rowEl.getBoundingClientRect().width
        : 0
  if (typeof rowWidthPx !== 'number' || rowWidthPx <= 0) return null

  const rowStyle = computedStyleOf(rowEl)
  const toolsStyle = computedStyleOf(toolsEl)

  const rowPad =
    rowStyle === null ? 0 : parsePx(rowStyle.paddingLeft) + parsePx(rowStyle.paddingRight)
  const toolsPad =
    toolsStyle === null ? 0 : parsePx(toolsStyle.paddingLeft) + parsePx(toolsStyle.paddingRight)
  const rowGap =
    rowStyle === null
      ? 12
      : (parseOptionalPx(rowStyle.columnGap) ?? parseOptionalPx(rowStyle.gap) ?? 12)
  const toolsGap =
    toolsStyle === null
      ? 4
      : (parseOptionalPx(toolsStyle.columnGap) ?? parseOptionalPx(toolsStyle.gap) ?? 4)

  // 左侧 .tools 内其他真实 flex 兄弟（+、权限模式、其他插件如 AI 控制电脑）所占宽度。
  let otherToolsWidth = 0
  let visibleSiblings = 0
  const toolSiblings = collectVisibleFlexItems(toolsEl, hostNode)
  for (let index = 0; index < toolSiblings.length; index += 1) {
    const child = toolSiblings[index]
    if (child === undefined || typeof child.getBoundingClientRect !== 'function') continue
    const rect = child.getBoundingClientRect()
    if (rect.width <= 0) continue
    otherToolsWidth += rect.width
    visibleSiblings += 1
  }
  const toolsGapTotal = visibleSiblings > 0 ? toolsGap * visibleSiblings : 0

  // 右侧 .trailing（模型、额度、优化、发送按钮等）所占宽度。
  let trailingWidth = 0
  let trailingCount = 0
  const rowSiblings = collectVisibleFlexItems(rowEl, toolsEl)
  for (let index = 0; index < rowSiblings.length; index += 1) {
    const child = rowSiblings[index]
    if (child === undefined || typeof child.getBoundingClientRect !== 'function') continue
    const rect = child.getBoundingClientRect()
    if (rect.width <= 0) continue
    trailingWidth += rect.width
    trailingCount += 1
  }
  const rowGapTotal = trailingCount > 0 ? rowGap * trailingCount : 0

  const rowInner = rowWidthPx - rowPad - toolsPad
  const available =
    rowInner - otherToolsWidth - toolsGapTotal - trailingWidth - rowGapTotal - DEFAULT_SAFETY_MARGIN
  return Math.max(0, Math.floor(available))
}

/**
 * 查找包含当前输入框与底栏 `.row` 的外层输入卡片容器，用于将分段条锚定在输入框右上角外侧。
 */
function findComposerBox(hostNode: HTMLElement): HTMLElement | null {
  const containers = findComposerContainers(hostNode)
  if (containers === null) return null
  const rowEl = containers.rowEl
  let cur: HTMLElement | null = rowEl.parentElement
  let hops = 0
  while (cur !== null && hops < 6) {
    if (
      typeof document !== 'undefined' &&
      (cur === document.body || cur === document.documentElement)
    ) {
      break
    }
    if (!isContentsDisplay(cur)) {
      const hasInput =
        typeof cur.querySelector === 'function' &&
        cur.querySelector(
          'textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]',
        ) !== null
      if (hasInput && typeof cur.getBoundingClientRect === 'function') {
        const rect = cur.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) return cur
      }
    }
    cur = cur.parentElement
    hops += 1
  }
  const fallback = rowEl.parentElement
  if (
    fallback !== null &&
    typeof document !== 'undefined' &&
    fallback !== document.body &&
    fallback !== document.documentElement &&
    typeof fallback.getBoundingClientRect === 'function'
  ) {
    const rect = fallback.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return fallback
  }
  return null
}

/**
 * 计算输入框右上角外侧锚点（紧贴输入框顶部边框上方 6px、与右边缘对齐）。
 * 非浏览器或未挂载到带尺寸的真实 DOM 时返回 null，自动退回内联渲染。
 */
export function measureComposerDock(hostNode: HTMLElement | null): ComposerDockAnchor | null {
  if (hostNode === null || typeof window === 'undefined') return null
  const box = findComposerBox(hostNode)
  if (box === null || typeof box.getBoundingClientRect !== 'function') return null
  const rect = box.getBoundingClientRect()
  if (typeof rect.width !== 'number' || rect.width <= 0 || rect.height <= 0) return null
  const docEl =
    typeof document !== 'undefined' && document !== null ? document.documentElement : undefined
  const docWidth =
    docEl !== null && docEl !== undefined && typeof docEl.clientWidth === 'number'
      ? docEl.clientWidth
      : 0
  const docHeight =
    docEl !== null && docEl !== undefined && typeof docEl.clientHeight === 'number'
      ? docEl.clientHeight
      : 0
  const vw = docWidth > 0 ? docWidth : Number(window.innerWidth) || 1024
  const vh = docHeight > 0 ? docHeight : Number(window.innerHeight) || 768
  const roundedLeft = Math.round(rect.left)
  const roundedRight = Math.round(rect.right)
  const left = Math.max(12, roundedLeft)
  const width = Math.max(120, roundedRight - roundedLeft)
  const right = Math.max(12, Math.round(vw - roundedRight))
  const bottom = Math.max(12, Math.round(vh - rect.top + 6))
  const maxWidth = width
  const budget = Math.max(0, Math.floor(rect.width - 16))
  let occluded = false
  const boxStyle = computedStyleOf(box)
  if (
    boxStyle !== null &&
    (boxStyle.display === 'none' || boxStyle.visibility === 'hidden' || boxStyle.opacity === '0')
  ) {
    occluded = true
  } else if (
    typeof document !== 'undefined' &&
    document !== null &&
    typeof document.elementFromPoint === 'function'
  ) {
    const cx = Math.max(0, Math.min(vw - 1, rect.left + rect.width / 2))
    const cy = Math.max(0, Math.min(vh - 1, rect.top + rect.height / 2))
    const hit = document.elementFromPoint(cx, cy)
    if (
      hit !== null &&
      !box.contains(hit) &&
      hit.closest?.('.bz-dock-portal, .bz-popover-portal') === null
    ) {
      occluded = true
    }
  }
  return { left, right, bottom, width, maxWidth, budget, occluded }
}

/**
 * 订阅输入框卡片的位置与高度变化（如多行输入撑高、窗口缩放、滚动），
 * 实时输出输入框右上角外侧的 fixed 锚点坐标。
 */
export function useComposerDock(hostRef: ResponsiveHostRef): ComposerDockAnchor | null {
  const anchorPair = React.useState<ComposerDockAnchor | null>(null)
  const anchor = anchorPair[0]
  const setAnchor = anchorPair[1]

  React.useEffect(() => {
    const hostNode = hostRef.current
    if (hostNode === null || typeof window === 'undefined') return undefined
    const box = findComposerBox(hostNode)
    if (box === null) return undefined

    const updateNow = (): void => {
      const next = measureComposerDock(hostRef.current)
      setAnchor((previous) => {
        if (previous === next) return previous
        if (
          previous !== null &&
          next !== null &&
          previous.left === next.left &&
          previous.right === next.right &&
          previous.bottom === next.bottom &&
          previous.width === next.width &&
          previous.occluded === next.occluded
        ) {
          return previous
        }
        return next
      })
    }

    let rafId: number | null = null
    const scheduleUpdate = (): void => {
      if (rafId !== null) return
      if (typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(() => {
          rafId = null
          updateNow()
        })
      } else {
        updateNow()
      }
    }

    updateNow()

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(scheduleUpdate)
      resizeObserver.observe(box)
      if (typeof document !== 'undefined' && document.documentElement !== null) {
        resizeObserver.observe(document.documentElement)
      }
    }
    // 监听 body 顶层弹层（如宿主设置页、全屏抽屉）开关，及时隐藏/恢复停靠条，绝不浮在设置页之上。
    let bodyObserver: MutationObserver | null = null
    if (
      typeof MutationObserver === 'function' &&
      typeof document !== 'undefined' &&
      document.body !== null &&
      document.body !== undefined
    ) {
      bodyObserver = new MutationObserver((records) => {
        for (let i = 0; i < records.length; i += 1) {
          const rec = records[i]
          if (rec === undefined) continue
          const target = rec.target as Element | null
          if (target?.closest?.('.bz-dock-portal, .bz-popover-portal') !== null) continue
          scheduleUpdate()
          break
        }
      })
      bodyObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'aria-hidden', 'data-state', 'open'],
      })
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', scheduleUpdate)
      window.addEventListener('scroll', scheduleUpdate, true)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', scheduleUpdate)
    }
    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
      if (resizeObserver !== null) resizeObserver.disconnect()
      if (bodyObserver !== null) bodyObserver.disconnect()
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', scheduleUpdate)
        window.removeEventListener('scroll', scheduleUpdate, true)
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', scheduleUpdate)
      }
    }
  }, [hostRef])

  return anchor
}

/**
 * 订阅宿主输入栏尺寸与兄弟按钮变化，输出实时自适应的胶囊布局方案。
 */
export function useComposerResponsive(
  hostRef: ResponsiveHostRef,
  pills: readonly ResponsivePillSpec[],
  overrideBudget?: number | null,
): ComposerLayoutPlan {
  const budgetPair = React.useState<number | null>(null)
  const budget = budgetPair[0]
  const setBudget = budgetPair[1]

  const signature = pills
    .map((item) => item.id + ':' + item.label + ':' + item.sub + ':' + String(item.count))
    .join('|')

  const measures = React.useMemo(
    () => pills.map((item) => estimatePillMeasure(item)),
    // 依赖文案签名即可，避免父组件每帧新建数组引用导致无意义重算。
    [signature],
  )

  React.useEffect(() => {
    const hostNode = hostRef.current
    if (hostNode === null || typeof window === 'undefined') return undefined
    const containers = findComposerContainers(hostNode)
    if (containers === null) return undefined
    const toolsEl = containers.toolsEl
    const rowEl = containers.rowEl

    const measureNow = (): void => {
      const next = measureComposerBudget(hostRef.current)
      setBudget((previous) => {
        if (previous === next) return previous
        if (previous !== null && next !== null && Math.abs(previous - next) < 2) {
          return previous
        }
        return next
      })
    }

    let timerId: ReturnType<typeof setTimeout> | null = null
    const scheduleMeasure = (): void => {
      if (timerId !== null) return
      timerId = setTimeout(() => {
        timerId = null
        measureNow()
      }, 0)
    }

    let resizeObserver: ResizeObserver | null = null
    const observed = new Set<Element>()
    const syncObservedTargets = (): void => {
      if (resizeObserver === null) return
      const nextTargets = new Set<Element>()
      nextTargets.add(rowEl)
      const rowSiblings = collectVisibleFlexItems(rowEl, toolsEl)
      for (let index = 0; index < rowSiblings.length; index += 1) {
        const item = rowSiblings[index]
        if (item !== undefined) nextTargets.add(item)
      }
      const toolSiblings = collectVisibleFlexItems(toolsEl, hostNode)
      for (let index = 0; index < toolSiblings.length; index += 1) {
        const item = toolSiblings[index]
        if (item !== undefined) nextTargets.add(item)
      }
      for (const existing of observed) {
        if (!nextTargets.has(existing)) {
          resizeObserver.unobserve(existing)
          observed.delete(existing)
        }
      }
      for (const target of nextTargets) {
        if (!observed.has(target)) {
          resizeObserver.observe(target)
          observed.add(target)
        }
      }
    }

    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(measureNow)
      syncObservedTargets()
    }

    measureNow()

    let mutationObserver: MutationObserver | null = null
    if (typeof MutationObserver === 'function') {
      mutationObserver = new MutationObserver((records) => {
        for (let index = 0; index < records.length; index += 1) {
          const rec = records[index]
          if (rec === undefined) continue
          // 忽略 .bz-host 自身子树改动，避免自触发循环。
          if (hostNode.contains(rec.target)) continue
          syncObservedTargets()
          scheduleMeasure()
          break
        }
      })
      mutationObserver.observe(rowEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'data-model-compact'],
      })
    }

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', scheduleMeasure)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', scheduleMeasure)
    }

    return () => {
      if (timerId !== null) clearTimeout(timerId)
      if (resizeObserver !== null) resizeObserver.disconnect()
      observed.clear()
      if (mutationObserver !== null) mutationObserver.disconnect()
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', scheduleMeasure)
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', scheduleMeasure)
      }
    }
  }, [hostRef])

  const effectiveBudget =
    typeof overrideBudget === 'number' && Number.isFinite(overrideBudget) ? overrideBudget : budget
  const plan = React.useMemo(
    () => planComposerOverflow(effectiveBudget, measures),
    [effectiveBudget, measures],
  )
  return plan
}
