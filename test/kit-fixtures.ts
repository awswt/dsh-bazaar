/**
 * 客户端动作 kit 测试的共享夹具。
 *
 * - `withFetchScript`（索引式）：第 N 次请求取 `script[N]`，脚本用尽回退 `{ body: { ok: true } }`；
 * - `withFetchQueue`（队列式）：每次请求 `shift` 一步，脚本用尽直接抛错并带 `remaining()`。
 */
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

export interface ScriptStep {
  status?: number
  body: unknown
}

export interface RecordedFetchCall {
  url: string
  method: string | undefined
  payload: unknown
}

export interface FetchScriptHandle {
  calls: RecordedFetchCall[]
  restore: () => void
}

export interface FetchQueueHandle extends FetchScriptHandle {
  remaining: () => number
}

/** 索引式脚本回放：第 N 次请求取 script[N]，用尽回退默认成功响应。 */
export function withFetchScript(script: ScriptStep[]): FetchScriptHandle {
  const realFetch = globalThis.fetch
  const calls: RecordedFetchCall[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const index = calls.length
    const payload =
      init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url: String(input), method: init === undefined ? 'GET' : init.method, payload })
    const step = script[index] ?? { body: { ok: true } }
    return {
      ok: step.status === undefined ? true : step.status < 400,
      status: step.status === undefined ? 200 : step.status,
      headers: { get: () => 'application/json' },
      json: async () => step.body,
      text: async () => JSON.stringify(step.body),
    } as unknown as Response
  }) as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = realFetch
    },
  }
}

/** 队列式脚本回放：每请求 shift 一步，用尽抛错；`remaining()` 断言恰好用完。 */
export function withFetchQueue(script: ScriptStep[]): FetchQueueHandle {
  const realFetch = globalThis.fetch
  const steps = script.slice()
  const calls: RecordedFetchCall[] = []
  globalThis.fetch = async function scriptedFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ) {
    const payload =
      init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url: String(input), method: init?.method ?? 'GET', payload })
    const step = steps.shift()
    if (step === undefined) throw new Error('脚本用尽：' + String(input))
    const status = step.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return step.body
      },
    } as unknown as Response
  } as typeof fetch
  return {
    calls,
    remaining: () => steps.length,
    restore() {
      globalThis.fetch = realFetch
    },
  }
}

/** 装载一个动作 kit 工厂并断言它已导出。 */
export async function loadActionKit<
  T extends (...args: never[]) => unknown = (
    opts: Record<string, unknown>,
  ) => Record<string, unknown>,
>(name: string, label: string): Promise<T> {
  const harness = createHarness()
  const doc = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = doc
  const loaded = await loadClientModule(harness, { document: doc, window: {} })
  const kit = loaded.exports.__internals[name]
  assert.equal(typeof kit, 'function', name + ' 应该被导出到 __internals：' + label)
  return kit as T
}

/** url 形状：handler(String(url))，calls 记 url 字符串。 */
export function stubFetch(handler: (url: string) => unknown): {
  calls: string[]
  restore: () => void
} {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = async function (input: string | URL | Request) {
    const url = String(input)
    calls.push(url)
    return (await handler(url)) as Response
  } as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

/** payload 形状：handler(String(url), payload)，calls 记 {url, payload}。 */
export function stubFetchPayload(handler: (url: string, payload: unknown) => unknown): {
  calls: Array<{ url: string; payload: unknown }>
  restore: () => void
} {
  const original = globalThis.fetch
  const calls: Array<{ url: string; payload: unknown }> = []
  globalThis.fetch = async function (input: string | URL | Request, init?: RequestInit) {
    const payload =
      init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : null
    const url = String(input)
    calls.push({ url, payload })
    return (await handler(url, payload)) as Response
  } as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

/** init 形状：handler(String(url), init)，calls 记 {url, init}。 */
export function stubFetchInit(handler: (url: string, init: RequestInit | undefined) => unknown): {
  calls: Array<{ url: string; init: RequestInit | undefined }>
  restore: () => void
} {
  const original = globalThis.fetch
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  globalThis.fetch = async function (input: string | URL | Request, init?: RequestInit) {
    const url = String(input)
    calls.push({ url, init })
    return (await handler(url, init)) as Response
  } as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

export interface KitFixtureState {
  busy: unknown[]
  notices: Array<{ text: string; kind: string }>
  refreshes: number
}

/** 动作 kit 的标准夹具实例。 */
export function makeKit<TResult = Record<string, unknown>>(
  kit: (options: Record<string, unknown>) => TResult,
  overrides?: Record<string, unknown>,
): { kit: TResult; state: KitFixtureState } {
  const state: KitFixtureState = { busy: [], notices: [], refreshes: 0 }
  const instance = kit(
    Object.assign(
      {
        sessionId: 'sess-1',
        setBusy(value: unknown) {
          state.busy.push(value)
        },
        showNotice(text: string, kind?: string) {
          state.notices.push({ text, kind: kind === undefined ? 'ok' : kind })
        },
        async refresh() {
          state.refreshes += 1
        },
      },
      overrides,
    ),
  )
  return { kit: instance, state }
}

export interface VNodeLike {
  type?: unknown
  props?: Record<string, unknown>
}

/** 把渲染结果摊平成节点数组。 */
export function flatten(node: unknown, out: unknown[]): unknown[] {
  if (node === null || node === undefined || node === true || node === false) return out
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
    return out
  }
  out.push(node)
  if (typeof node === 'object') {
    const props = (node as VNodeLike).props
    if (props !== undefined && props.children !== undefined) {
      flatten(props.children, out)
    }
  }
  return out
}

/** 树上所有可见文本（拼成一串），断言文案时用。 */
export function textOfTree(node: unknown): string {
  const parts: string[] = []
  for (const child of flatten(node, [])) {
    if (typeof child === 'string' || typeof child === 'number') parts.push(String(child))
  }
  return parts.join(' ')
}

/** 按函数名找组件节点。 */
export function findAllByName(node: unknown, name: string): VNodeLike[] {
  return flatten(node, []).filter((child): child is VNodeLike => {
    if (child === null || typeof child !== 'object') return false
    const type = (child as VNodeLike).type
    return typeof type === 'function' && type.name === name
  })
}

/** 按 DOM 标签名找节点（原生 `button` / `input` 这类）。 */
export function findAllByType(node: unknown, type: string): VNodeLike[] {
  return flatten(node, []).filter(
    (child): child is VNodeLike =>
      child !== null && typeof child === 'object' && (child as VNodeLike).type === type,
  )
}

/** 按 props 属性找节点（data-* / aria-* 断言用）。 */
export function findAllByAttr(node: unknown, attr: string, value: unknown): VNodeLike[] {
  return flatten(node, []).filter((child): child is VNodeLike => {
    if (child === null || typeof child !== 'object') return false
    const props = (child as VNodeLike).props
    return props !== undefined && props[attr] === value
  })
}

/** 树上所有 `Tag` 的文字（卡头的「已启用 / 本会话未启用」用它判）。 */
export function tagsOf(node: unknown): string[] {
  return findAllByName(node, 'Tag').map((child) => textOfTree(child))
}

/** 树上所有 `StateBlock` 的标题（空态 / 加载 / 出错三态都用它承载文案）。 */
export function stateTitles(node: unknown): unknown[] {
  return findAllByName(node, 'StateBlock').map((child) => child.props?.title)
}
