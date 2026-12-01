/**
 * 客户端动作 kit 测试的共享夹具（第二十一刀，v1.2.81）。
 *
 * `withFetchScript` / `withFetchQueue` 之前在四个 kit 测试文件里各写一份，
 * 且分成两种语义（find-dups 报的 48L / 31L 两块极大重复）：
 *
 * - `withFetchScript`（索引式）：第 N 次请求取 `script[N]`，脚本用尽回退
 *   `{ body: { ok: true } }`——适合「每个用例自带完整脚本」的写法；
 * - `withFetchQueue`（队列式）：每次请求 `shift` 一步，脚本用尽直接抛错并带
 *   `remaining()` 供断言「脚本恰好用完」——适合「多一步就是 bug」的严格写法。
 *
 * 两种语义刻意不合并：强行统一要么把严格版放松成回退版（测试强度下降），
 * 要么把回退版收紧成抛错（既有用例全要重写）。
 */

/** 索引式脚本回放：第 N 次请求取 script[N]，用尽回退默认成功响应。 */
export function withFetchScript(script) {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const index = calls.length
    const payload = init !== undefined && init.body !== undefined ? JSON.parse(init.body) : null
    calls.push({ url: String(url), method: init === undefined ? 'GET' : init.method, payload })
    const step = script[index] === undefined ? { body: { ok: true } } : script[index]
    return {
      ok: step.status === undefined ? true : step.status < 400,
      status: step.status === undefined ? 200 : step.status,
      headers: { get: () => 'application/json' },
      json: async () => step.body,
      text: async () => JSON.stringify(step.body),
    }
  }
  return {
    calls,
    restore() {
      globalThis.fetch = realFetch
    },
  }
}

/** 队列式脚本回放：每请求 shift 一步，用尽抛错；`remaining()` 断言恰好用完。 */
export function withFetchQueue(script) {
  const realFetch = globalThis.fetch
  const steps = script.slice()
  const calls = []
  globalThis.fetch = async function scriptedFetch(url, init) {
    const payload =
      init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url: String(url), method: init?.method ?? 'GET', payload: payload })
    const step = steps.shift()
    if (step === undefined) throw new Error('脚本用尽：' + String(url))
    const status = step.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status: status,
      async json() {
        return step.body
      },
    }
  }
  return {
    calls: calls,
    remaining: () => steps.length,
    restore() {
      globalThis.fetch = realFetch
    },
  }
}

/**
 * 装载一个动作 kit 工厂并断言它已导出（`client-expert-actions` /
 * `client-skill-actions` 两份逐字相同的 `loadKit` 只差工厂名）。
 */
export async function loadActionKit(name, label) {
  const { createHarness, createDocument, loadClientModule } = await import('./ui-harness.mjs')
  const assert = (await import('node:assert/strict')).default
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  globalThis.document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const kit = loaded.exports.__internals[name]
  assert.equal(typeof kit, 'function', name + ' 应该被导出到 __internals：' + label)
  return kit
}
/**
 * `stubFetch` 的三个形状（handler 合同不同，刻意不合并成一个）：
 *
 * - `stubFetch(handler)`：handler 只收 `url`，`calls` 记 url 字符串——域取数
 *   线的用例只关心请求发到哪；
 * - `stubFetchPayload(handler)`：handler 收解析后的 `payload`，`calls` 记
 *   `{url, payload}`——动作 kit 的用例要断言请求体字段；
 * - `stubFetchInit(handler)`：handler 收原始 `init`，`calls` 记
 *   `{url, init}`——loader 的用例要断言 method 与头。
 *
 * 三者的 handler 签名是各自断言写法的一部分，统一签名会把 A 类用例的
 * `calls` 断言全部重写；按 §2 判成「同名真差异」，归一的是「装回原
 * fetch + 收集 + restore」这层壳。
 */

/** url 形状：handler(String(url))，calls 记 url 字符串。 */
export function stubFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async function (url) {
    calls.push(String(url))
    return handler(String(url))
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

/** payload 形状：handler(String(url), payload)，calls 记 {url, payload}。 */
export function stubFetchPayload(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async function (url, init) {
    const payload =
      init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url: String(url), payload: payload })
    return handler(String(url), payload)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

/** init 形状：handler(String(url), init)，calls 记 {url, init}。 */
export function stubFetchInit(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async function (url, init) {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}
/**
 * 动作 kit 的标准夹具实例（`client-expert-actions` / `client-skill-actions`
 * 两份逐字同的 `makeKit`）：给 kit 注入会话 id + 收集型 setBusy / showNotice /
 * refresh，断言读 `state.busy` / `state.notices` / `state.refreshes`。
 */
export function makeKit(kit, overrides) {
  const state = { busy: [], notices: [], refreshes: 0 }
  const instance = kit(
    Object.assign(
      {
        sessionId: 'sess-1',
        setBusy(value) {
          state.busy.push(value)
        },
        showNotice(text, kind) {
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

// ---- vnode 遍历辅助（第二十三刀）----
// `h(...)` 返回的是普通对象（`{__vnode:true, type, props, children}`），不是 DOM
// 节点，所以按 `props.children` 递归即可——不需要跑 harness 的渲染管线。
// 原先 panel-renderers / picker-renderers 各抄一份遍历辅助，现收进这份夹具。

/** 把渲染结果摊平成节点数组。 */
export function flatten(node, out) {
  if (node === null || node === undefined || node === true || node === false) return out
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
    return out
  }
  out.push(node)
  if (node.props !== undefined && node.props.children !== undefined) {
    flatten(node.props.children, out)
  }
  return out
}

/** 树上所有可见文本（拼成一串），断言文案时用。 */
export function textOfTree(node) {
  const parts = []
  for (const child of flatten(node, [])) {
    if (typeof child === 'string' || typeof child === 'number') parts.push(String(child))
  }
  return parts.join(' ')
}

/**
 * 按**函数名**找组件节点。
 *
 * 不按 `internals.RowActions` 之类的引用比对：那些组件没进 `__internals`，而为了
 * 让用例好写就往导出面加只被测试读的符号，正好是 `test/dead-exports.test.mjs` 想
 * 拦住的那类「看起来能用」的假接口。`h()` 的 `type` 就是组件函数本身，`name` 足够定位。
 */
export function findAllByName(node, name) {
  return flatten(node, []).filter(function (child) {
    return child !== null && typeof child === 'object' && typeof child.type === 'function'
      ? child.type.name === name
      : false
  })
}

/** 按 DOM 标签名找节点（原生 `button` / `input` 这类）。 */
export function findAllByType(node, type) {
  return flatten(node, []).filter(function (child) {
    return child !== null && typeof child === 'object' && child.type === type
  })
}

/** 按 props 属性找节点（data-* / aria-* 断言用）。 */
export function findAllByAttr(node, attr, value) {
  return flatten(node, []).filter(function (child) {
    return child !== null && typeof child === 'object' && child.props !== undefined
      ? child.props[attr] === value
      : false
  })
}

/** 树上所有 `Tag` 的文字（卡头的「已启用 / 本会话未启用」用它判）。 */
export function tagsOf(node) {
  return findAllByName(node, 'Tag').map(function (child) {
    return textOfTree(child)
  })
}

/** 树上所有 `StateBlock` 的标题（空态 / 加载 / 出错三态都用它承载文案）。 */
export function stateTitles(node) {
  return findAllByName(node, 'StateBlock').map(function (child) {
    return child.props.title
  })
}
