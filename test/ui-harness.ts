/**
 * 极小的 React 运行时：让 `dist/client.js` 的两个屏在 node 里真的跑起来。
 *
 * 为什么不用 jsdom + 真 React：
 * - 依赖清单要保持零新增，而两屏的断言点是「文案 / aria 属性 / 发没发请求 / 状态可区分」，
 *   不涉及布局与像素；
 * - 真 React 的并发调度会让「点一下 → 断言」变成竞态，这里每次 `flush()`
 *   同步跑完渲染与副作用，测试可重复。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import url from 'node:url'

export type PropsRecord = Record<string, unknown>

export interface VNode {
  __vnode: true
  type: unknown
  props: PropsRecord
  children: unknown[]
}

interface EffectSlot {
  deps: unknown[] | null
  cleanup: (() => void) | undefined
  queued: boolean
  effect: (() => unknown) | undefined
}

interface StateSlot {
  value: unknown
  set: (next: unknown) => void
}

interface RefSlot {
  current: unknown
}

interface MemoSlot {
  deps: unknown[] | null
  value: unknown
}

type HookSlot = StateSlot | RefSlot | MemoSlot | EffectSlot

interface ComponentClassInstance {
  props: PropsRecord
  state: PropsRecord
  setState: (patch: PropsRecord | ((prev: PropsRecord) => PropsRecord)) => void
  forceUpdate: () => void
  render: () => unknown
}

type ComponentCtor = (new (props: PropsRecord) => ComponentClassInstance) & {
  state?: PropsRecord
  prototype: { render?: () => unknown; isReactComponent?: boolean }
}

type FunctionComponent = (props: PropsRecord) => unknown

export interface ComponentInstance {
  type: unknown
  component: ComponentClassInstance | null
  hooks: HookSlot[]
  index: number
  effects: unknown[]
  path: string
}

export interface HarnessLogEntry {
  kind: 'cleanup-error' | 'effect-error'
  error: unknown
}

export interface HarnessReact {
  createElement: (type: unknown, props: PropsRecord | null, ...children: unknown[]) => VNode
  Fragment: string
  Component: ComponentCtor
  useState: <T = unknown>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void]
  useRef: <T = unknown>(initial: T) => { current: T }
  useMemo: <T = unknown>(factory: () => T, deps?: unknown[] | null) => T
  useCallback: <T extends (...args: never[]) => unknown>(callback: T, deps?: unknown[] | null) => T
  useEffect: (effect: () => unknown, deps?: unknown[] | null) => void
  createPortal: (element: unknown, container?: unknown) => unknown
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function isVNode(value: unknown): value is VNode {
  return (
    value !== null && typeof value === 'object' && (value as { __vnode?: unknown }).__vnode === true
  )
}

function flatten(children: unknown[], out: unknown[]): unknown[] {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue
    if (Array.isArray(child)) flatten(child, out)
    else out.push(child)
  }
  return out
}

function sameDeps(
  previous: unknown[] | null | undefined,
  next: unknown[] | null | undefined,
): boolean {
  if (previous === null || previous === undefined) return false
  if (next === null || next === undefined) return false
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (Object.is(previous[index], next[index]) !== true) return false
  }
  return true
}

/** 元素树里的一个已渲染节点：测试靠它读属性、点按钮。 */
export class UiNode {
  kind: 'root' | 'component' | 'host' | 'text'
  type: unknown
  props: PropsRecord
  children: UiNode[]
  parent: UiNode | null
  instance?: ComponentInstance

  constructor(
    kind: 'root' | 'component' | 'host' | 'text',
    type: unknown,
    props: PropsRecord | null | undefined,
    children: UiNode[],
  ) {
    this.kind = kind
    this.type = type
    this.props = props === null || props === undefined ? {} : props
    this.children = children
    this.parent = null
  }

  /** 自身文本（不含子树）。 */
  get ownText(): string {
    if (this.kind === 'text') return String(this.type)
    return ''
  }

  /** 含子树的可见文本，按渲染顺序拼接。 */
  get text(): string {
    if (this.kind === 'text') return String(this.type)
    const parts: string[] = []
    for (const child of this.children) {
      const value = child.text
      if (value !== '') parts.push(value)
    }
    return parts.join(' ')
  }

  /** 该节点的所有后代（含自身）。 */
  all(): UiNode[] {
    const out: UiNode[] = []
    const walk = (node: UiNode): void => {
      out.push(node)
      for (const child of node.children) walk(child)
    }
    walk(this)
    return out
  }

  find(predicate: (node: UiNode) => boolean): UiNode | null {
    for (const node of this.all()) if (predicate(node) === true) return node
    return null
  }

  findAll(predicate: (node: UiNode) => boolean): UiNode[] {
    return this.all().filter((node) => predicate(node) === true)
  }

  /** 按 data-* 钩子找节点（测试里的稳定定位器）。 */
  byAttr(name: string, value?: unknown): UiNode | null {
    return this.find(
      (node) =>
        node.props[name] !== undefined && (value === undefined || node.props[name] === value),
    )
  }

  hasText(needle: string): boolean {
    return this.all().some((node) => node.kind === 'text' && String(node.type).includes(needle))
  }

  /** 该 subtree 里所有失效（disabled）控件的文本集合，用于「整组禁用」类断言。 */
  disabledTexts(): string[] {
    return this.findAll((node) => node.props.disabled === true).map((node) => node.text)
  }
}

export interface Harness {
  React: HarnessReact
  Component: ComponentCtor
  UiNode: typeof UiNode
  readonly tree: UiNode | null
  readonly passes: number
  readonly log: HarnessLogEntry[]
  instances: Map<string, ComponentInstance>
  mount: (element: unknown) => UiNode
  render: (element: unknown) => UiNode
  flush: (rounds?: number) => Promise<UiNode | null>
  fire: (node: UiNode | null | undefined, name: string, argument?: unknown) => Promise<unknown>
  type: (node: UiNode, value: string) => Promise<void>
}

export function createHarness(): Harness {
  const roots = new Map<string, { element: unknown }>()
  const instances = new Map<string, ComponentInstance>()
  const log: HarnessLogEntry[] = []
  let pass = 0
  let dirty = false
  let flushing = false
  let current: ComponentInstance | null = null
  let currentPath = ''

  class Component implements ComponentClassInstance {
    static state?: PropsRecord
    props: PropsRecord
    state: PropsRecord

    constructor(props: PropsRecord) {
      this.props = props
      const ctor = this.constructor as typeof Component
      this.state = ctor.state === undefined ? {} : ctor.state
    }

    setState(patch: PropsRecord | ((prev: PropsRecord) => PropsRecord)): void {
      const next = typeof patch === 'function' ? patch(this.state) : patch
      this.state = Object.assign({}, this.state, next)
      markDirty()
    }

    forceUpdate(): void {
      markDirty()
    }

    render(): unknown {
      return null
    }
  }

  function markDirty(): void {
    dirty = true
  }

  function hookSlot<T extends HookSlot>(
    initial: unknown,
    factory: (value: unknown, instance: ComponentInstance) => T,
  ): T {
    const instance = current
    if (instance === null) {
      throw new Error('hooks must run while a component renders')
    }
    const index = instance.index
    instance.index += 1
    if (instance.hooks[index] === undefined) instance.hooks[index] = factory(initial, instance)
    return instance.hooks[index] as T
  }

  function useState<T = unknown>(
    initial: T | (() => T),
  ): [T, (next: T | ((prev: T) => T)) => void] {
    const slot = hookSlot<StateSlot>(initial, (value) => {
      const state: StateSlot = {
        value: typeof value === 'function' ? (value as () => unknown)() : value,
        set: () => {},
      }
      state.set = (next) => {
        const resolved =
          typeof next === 'function' ? (next as (prev: unknown) => unknown)(state.value) : next
        if (Object.is(resolved, state.value)) return
        state.value = resolved
        markDirty()
      }
      return state
    })
    return [slot.value as T, slot.set as (next: T | ((prev: T) => T)) => void]
  }

  function useRef<T = unknown>(initial: T): { current: T } {
    return hookSlot<RefSlot>(initial, (value) => ({ current: value })) as { current: T }
  }

  function useMemo<T = unknown>(factory: () => T, deps?: unknown[] | null): T {
    const slot = hookSlot<MemoSlot>(deps, () => ({ deps: null, value: undefined }))
    if (slot.deps === null || sameDeps(slot.deps, deps) !== true) {
      slot.deps = deps === null || deps === undefined ? null : deps.slice()
      slot.value = factory()
    }
    return slot.value as T
  }

  function useCallback<T extends (...args: never[]) => unknown>(
    callback: T,
    deps?: unknown[] | null,
  ): T {
    const slot = hookSlot<MemoSlot>(deps, () => ({ deps: null, value: callback }))
    if (slot.deps === null || sameDeps(slot.deps, deps) !== true) {
      slot.deps = deps === null || deps === undefined ? null : deps.slice()
      slot.value = callback
    }
    return slot.value as T
  }

  function useEffect(effect: () => unknown, deps?: unknown[] | null): void {
    const slot = hookSlot<EffectSlot>(deps, () => ({
      deps: null,
      cleanup: undefined,
      queued: false,
      effect: undefined,
    }))
    const changed = slot.deps === null || sameDeps(slot.deps, deps) !== true
    slot.effect = effect
    if (changed) {
      slot.deps = deps === null || deps === undefined ? null : deps.slice()
      slot.queued = true
    }
  }

  function createElement(
    type: unknown,
    props: PropsRecord | null,
    ...rawChildren: unknown[]
  ): VNode {
    const children = flatten(rawChildren, [])
    const nextProps: PropsRecord = Object.assign(
      {},
      props === null || props === undefined ? {} : props,
    )
    if (children.length === 1) nextProps.children = children[0]
    else if (children.length > 1) nextProps.children = children
    return { __vnode: true, type, props: nextProps, children }
  }

  const React: HarnessReact = {
    createElement,
    Fragment: '__fragment__',
    Component: Component as unknown as ComponentCtor,
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    createPortal: (element) => element,
  }

  function toNodes(vnode: unknown, nodePath: string): UiNode[] {
    if (vnode === null || vnode === undefined || vnode === false || vnode === true) return []
    if (Array.isArray(vnode)) {
      const out: UiNode[] = []
      vnode.forEach((child, index) => {
        out.push(...toNodes(child, nodePath + '$' + String(index)))
      })
      return out
    }
    if (typeof vnode === 'string' || typeof vnode === 'number') {
      return [new UiNode('text', String(vnode), {}, [])]
    }
    if (!isVNode(vnode)) {
      return toNodes(vnode, nodePath)
    }
    const type = vnode.type
    if (typeof type === 'function') {
      const proto = (type as { prototype?: { render?: unknown; isReactComponent?: unknown } })
        .prototype
      const isClass =
        proto !== undefined &&
        (typeof proto.render === 'function' || proto.isReactComponent === true)
      let instance = instances.get(nodePath)
      if (instance === undefined || instance.type !== type) {
        instance = {
          type,
          component: null,
          hooks: [],
          index: 0,
          effects: [],
          path: nodePath,
        }
        instances.set(nodePath, instance)
      }
      instance.index = 0
      instance.effects = []
      let rendered: unknown
      if (isClass) {
        const Ctor = type as ComponentCtor
        if (instance.component === null) {
          instance.component = new Ctor(vnode.props)
          instance.component.props = vnode.props
        } else {
          instance.component.props = vnode.props
        }
        rendered = instance.component.render()
        instance.type = type
      } else {
        const previous = current
        const previousPath = currentPath
        current = instance
        currentPath = nodePath
        try {
          rendered = (type as FunctionComponent)(vnode.props)
        } finally {
          current = previous
          currentPath = previousPath
        }
      }
      const children = toNodes(rendered, nodePath + '/r')
      const node = new UiNode('component', type, vnode.props, children)
      for (const child of children) child.parent = node
      node.instance = instance
      return [node]
    }
    const children: UiNode[] = []
    vnode.children.forEach((child, index) => {
      children.push(...toNodes(child, nodePath + '/' + String(index)))
    })
    const node = new UiNode('host', type, vnode.props, children)
    for (const child of children) child.parent = node
    return [node]
  }

  function runEffects(): void {
    for (const instance of instances.values()) {
      for (const rawSlot of instance.hooks) {
        if (rawSlot === null || typeof rawSlot !== 'object') continue
        const slot = rawSlot as Partial<EffectSlot>
        if (slot.queued !== true) continue
        slot.queued = false
        if (typeof slot.cleanup === 'function') {
          try {
            slot.cleanup()
          } catch (error) {
            log.push({ kind: 'cleanup-error', error })
          }
        }
        slot.cleanup = undefined
        const effect = slot.effect
        if (typeof effect !== 'function') continue
        try {
          const cleanup = effect()
          slot.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined
        } catch (error) {
          log.push({ kind: 'effect-error', error })
          throw error
        }
      }
    }
  }

  function renderPass(element: unknown): UiNode {
    pass += 1
    const previous = current
    current = null
    try {
      const nodes = toNodes(element, 'root')
      const harnessRoot = new UiNode('root', null, {}, nodes)
      for (const node of nodes) node.parent = harnessRoot
      return harnessRoot
    } finally {
      current = previous
    }
  }

  let tree: UiNode | null = null

  function render(element: unknown): UiNode {
    dirty = false
    tree = renderPass(element)
    runEffects()
    return tree
  }

  /** 跑完所有微任务 + 重渲染 + 新产生的副作用，直到稳定。 */
  async function flush(rounds?: number): Promise<UiNode | null> {
    const limit = rounds === undefined ? 24 : rounds
    if (flushing === true) return tree
    flushing = true
    try {
      for (let round = 0; round < limit; round += 1) {
        const root = roots.get('main')
        await Promise.resolve()
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (root !== undefined) tree = renderPass(root.element)
        runEffects()
        if (dirty !== true) break
        dirty = false
      }
    } finally {
      flushing = false
    }
    return tree
  }

  function mount(element: unknown): UiNode {
    roots.set('main', { element })
    dirty = false
    tree = renderPass(element)
    runEffects()
    return tree
  }

  return {
    React,
    Component: Component as unknown as ComponentCtor,
    UiNode,
    get tree() {
      return tree
    },
    get passes() {
      return pass
    },
    get log() {
      return log
    },
    instances,
    mount,
    render,
    flush,
    async fire(node, name, argument) {
      const handler = node === null || node === undefined ? undefined : node.props[name]
      if (typeof handler !== 'function') {
        throw new Error(
          'node has no ' +
            name +
            ' handler: ' +
            (node === null || node === undefined ? 'null' : node.kind + ' ' + String(node.type)),
        )
      }
      const result = (handler as (arg: unknown) => unknown)(argument)
      if (isThenable(result) === true) await result
      await flush()
      return result
    },
    async type(node, value) {
      const handler = node.props.onChange
      if (typeof handler !== 'function') throw new Error('node has no onChange handler')
      const result = (handler as (event: unknown) => unknown)({
        target: { value },
        currentTarget: { value },
      })
      if (isThenable(result) === true) await result
      await flush()
    },
  }
}

export interface ClientModuleExports {
  inject?: string[]
  apply: (ctx: unknown) => void
  __internals: Record<string, unknown>
}

export interface TestWindow {
  document: TestDocument | null
  loaded?: unknown
  __ModuleLoader__?: {
    loaded: unknown
    load: (definition: unknown) => unknown
  }
  [key: string]: unknown
}

export interface TestStyleNode {
  tagName: string
  id: string
  textContent: string
}

export interface TestDocument {
  baseURI: string
  getElementById: (id: string) => TestStyleNode | null
  createElement: (tag: string) => TestStyleNode
  querySelector: (selector: string) => unknown
  querySelectorAll: (selector?: string) => unknown[]
  __registerFocusable: (selector: string, node: unknown) => void
  readonly head: { appendChild: (node: TestStyleNode) => number }
  body: { appendChild: () => void }
  addEventListener: (...args: unknown[]) => void
  removeEventListener: (...args: unknown[]) => void
}

/**
 * 把 `dist/client.js` 的工厂体切出来，在受控环境里跑一遍，拿到它的 exports。
 */
export async function loadClientModule(
  harness: Harness,
  env: { window?: Record<string, unknown>; document?: unknown },
): Promise<{ exports: ClientModuleExports; harness: Harness }> {
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const source = await fs.readFile(path.join(here, '..', 'dist', 'client.js'), 'utf8')
  const marker = 'factory: function (require) {'
  const start = source.indexOf(marker)
  if (start === -1) throw new Error('client factory marker not found')
  const end = source.lastIndexOf('\n  },\n})')
  if (end === -1) throw new Error('client factory terminator not found')
  const body = source.slice(start + marker.length, end)
  const factory = new Function('require', 'window', 'document', body) as (
    req: (name: string) => unknown,
    win: Record<string, unknown>,
    doc: unknown,
  ) => ClientModuleExports
  const requireImpl = (name: string): unknown => {
    if (name === 'react') return harness.React
    if (name === 'react-dom') return { createPortal: harness.React.createPortal }
    throw new Error('unexpected require: ' + name)
  }
  const win = env.window === undefined ? {} : env.window
  const exports = factory(requireImpl, win, env.document)
  return { exports, harness }
}

/** 造一个最小的 `window`：client 的工厂只写 `window.__ModuleLoader__.load`，测试里不需要更多。 */
export function createWindow(): TestWindow {
  const win: TestWindow = { document: null }
  win.__ModuleLoader__ = {
    loaded: null,
    load(definition) {
      win.loaded = definition
      return definition
    },
  }
  return win
}

/** 造一个能骗过 `installStyles()`、`apiUrl()` 与焦点管理的 document。 */
export function createDocument(baseURI: string): TestDocument {
  const head: TestStyleNode[] = []
  const focusable = new Map<string, unknown>()
  return {
    baseURI,
    getElementById(id) {
      return head.find((style) => style.id === id) ?? null
    },
    createElement(tag) {
      return { tagName: String(tag).toUpperCase(), id: '', textContent: '' }
    },
    querySelector(selector) {
      const value = focusable.get(selector)
      return value === undefined ? null : value
    },
    querySelectorAll() {
      return []
    },
    __registerFocusable(selector, node) {
      focusable.set(selector, node)
    },
    get head() {
      return { appendChild: (node: TestStyleNode) => head.push(node) }
    },
    body: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {},
  }
}
