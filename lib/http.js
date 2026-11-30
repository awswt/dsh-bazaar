/**
 * 宿主 HTTP 面的公共底座。
 *
 * 本插件有两条路由树：`lib/webui.js` 的扁平路由（`/dsh-bazaar/state` 等）与
 * `lib/provider/routes.js` 的按库路由（`/dsh-bazaar/providers/<id>/...`）。
 * 两条树对「怎么写 JSON 响应、怎么读请求体、怎么判同源、怎么收敛 sessionId」
 * 的要求完全一样，此前各自实现一份，口径只能靠人工同步——请求体上限、空体语义、
 * 同源比较任一处改了另一处不会跟着变。
 *
 * 收在这里之后，这些口径只有一处实现；两条树各自保留「错误怎么映射成状态码」
 * 这类策略差异（那是策略，不是管道）。
 */

/** 请求体上限。两条树共用同一个数字，避免一条路由能收 64KB、另一条收 1MB。 */
export const MAX_BODY_BYTES = 64 * 1024

/**
 * 写一个 JSON 响应。
 *
 * 空体必须在这里折成 `null`，不能让 `undefined` 一路走下去：`JSON.stringify(undefined)`
 * 返回的是 `undefined`（不是字符串），紧接着 `Buffer.byteLength(undefined)` 抛
 * `TypeError`，被下面的 catch 吞掉——于是 `writeHead` 与 `end` 一次都没调用，客户端
 * 只能干等自己的超时。实测：`send(res, 200, undefined)` 后 `fetch` 1503ms 拿到
 * `TimeoutError`，零字节返回。那不是「socket 已断」，是「调用方没给体」，两者必须分开。
 *
 * 兜底放在这里而不是让八个调用点各自记得 `?? ok({})`：有的记得、有的忘了，
 * 「请求会不会挂住」就取决于走到哪个分支，这正是判定散在多处的老毛病。
 *
 * 剩下的 try/catch 只覆盖真正的传输失败（socket 已断、头部已发出）：那种情况路由层
 * 抛出去只会让宿主 fiber 记一条无上下文的错误，吞掉即可，没有有意义的补救动作。
 */
export function send(response, status, body) {
  try {
    const payload = JSON.stringify(body === undefined ? null : body)
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
    })
    response.end(payload)
  } catch {
    // The socket may already be gone; there is nothing useful to do.
  }
}

/**
 * 读一个 JSON 请求体。
 *
 * 三种「没有可用体」都折成 `options.empty`（默认 undefined）：超限、解析失败、
 * 空体。调用方按自己的语义决定裸空体算什么——设置页把空体当 `{}`（全字段缺省的
 * 补丁），provider 写路由把空体当「没提交任何东西」。
 *
 * 超限时直接 `request.destroy()`：继续读下去等于让任意调用方把内存打满。
 */
export function readBody(request, options) {
  const empty = options?.empty
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let failed = false
    request.on('data', (chunk) => {
      if (failed) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        failed = true
        request.destroy()
        resolve(empty)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (failed) return
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        resolve(empty)
        return
      }
      try {
        const parsed = JSON.parse(text)
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : undefined)
      } catch {
        resolve(undefined)
      }
    })
    request.on('error', () => {
      if (!failed) {
        failed = true
        resolve(undefined)
      }
    })
  })
}

/**
 * 同源校验。
 *
 * 浏览器跨站 POST 必带 `Origin`，比对 `Host` 即可，不依赖会话 cookie
 * （headless 宿主不铸 cookie）。没有 `Origin` 的请求放行：命令行、脚本、
 * 宿主自身都不会带它，拦下来只会让测试与 CLI 用不了。
 *
 * 例外是 OAuth 回调：那条路由是浏览器从授权页跳回来的 GET，同样不带 Origin，
 * 由它的 CSRF 防护（`state`）负责，不走这里。
 */
export function sameOrigin(request) {
  const origin = request.headers?.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    return new URL(origin).host === request.headers?.host
  } catch {
    return false
  }
}

/**
 * 方法闸：不是期望的方法就发 405 并返回 false。
 *
 * 两条树此前各有十几处手写这段，文案与状态码只能靠人工对齐。收在这里之后
 * 「405 长什么样」只有一处实现。
 */
export function requireMethod(request, response, method) {
  if (request.method === method) return true
  send(response, 405, { ok: false, error: 'method not allowed' })
  return false
}

/**
 * 写路由的前两道闸：POST + 同源，不读体。
 *
 * 给「请求体无意义」的写路由用（例如触发一次更新：动作本身不带参数）。
 * 读体的路由用 `acceptBody`，别在这里读一半再自己补 400。
 */
export function requireWrite(request, response) {
  if (!requireMethod(request, response, 'POST')) return false
  if (!sameOrigin(request)) {
    send(response, 403, { ok: false, error: 'cross-origin request rejected' })
    return false
  }
  return true
}

/**
 * 写路由的三道前置闸：方法 → 同源 → 读体。
 *
 * 返回 `{ ok: true, body }` 表示可以继续；`{ ok: false }` 表示已经发过错误响应，
 * 调用方直接 return 即可。
 *
 * 策略留给调用方：
 * - `invalidBody`：解析失败/超限时回什么。两条树对「400 信封要不要带 code」
 *   有各自的约定，这里只透传，不替它们决定。
 * - `empty`：空体的语义（设置页当 `{}`，provider 写路由当「没提交」）。透传给
 *   `readBody`，所以传了 `empty` 之后「空体」就不会再落到 `invalidBody` 分支。
 * - `sameOrigin: false`：给 OAuth 回调这类浏览器 302 回来的路由用——它不带
 *   Origin，靠 `state` 防 CSRF，不能走同源闸。
 */
export async function acceptBody(request, response, options) {
  const settings = options ?? {}
  if (!requireMethod(request, response, settings.method ?? 'POST')) return { ok: false }
  if (settings.sameOrigin !== false && !sameOrigin(request)) {
    send(response, 403, { ok: false, error: 'cross-origin request rejected' })
    return { ok: false }
  }
  const body = await readBody(
    request,
    settings.empty === undefined ? undefined : { empty: settings.empty },
  )
  if (body === undefined) {
    send(response, 400, settings.invalidBody ?? { ok: false, error: 'invalid JSON body' })
    return { ok: false }
  }
  return { ok: true, body: body }
}

/**
 * 收敛 sessionId：空串、超长、非字符串一律当「没传」，由调用方决定是 400 还是走默认。
 * 上限 256 是为了挡住把整段 JSON 塞进查询串的用法，不是业务约束。
 */
export function sessionIdOf(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.length > 256) return undefined
  return text
}

/**
 * 「这条路由必须有会话」的闸：缺了就回 400，返回 `undefined` 让调用方直接 return。
 *
 * 和 `sessionIdOf` 分开是有原因的：同一份收敛口径下，有的路由缺会话是常态
 * （列举 Provider 只读声明面、连接器状态允许匿名看全量），有的路由缺了就没法做事。
 * 此前「必须有」这点在两条路由树里手写了 5 遍，于是同一件事出现了两种行为：
 *
 * - `lib/webui.js` 的 `connectors/session` 把「控制器没注入」和「没带 sessionId」
 *   并成一个 `if`，两者都回 `sessionId is required`——请求明明带了合法会话，
 *   却被告知「需要 sessionId」，排查时会往错的参数上找。
 * - `lib/webui.js` 的 `off` 写成 `sessionIdOf(accepted.body?.sessionId)`，其余三处
 *   是 `body.sessionId`。`?.` 在这里不改变结果（`sessionIdOf` 收到 undefined 一样
 *   回 undefined），但它让「这四处到底是不是同一套判据」变得要靠逐行比对。
 *
 * 所以判据收在这里，`message` 与 `extra` 留给调用方：扁平路由回
 * `{ ok:false, error }`，provider 路由回 `{ ok:false, code, error }`，两个信封
 * 形状的差异属于各自那一层的策略，不搬进来。
 */
export function requireSessionId(response, raw, options) {
  const sessionId = sessionIdOf(raw)
  if (sessionId !== undefined) return sessionId
  const settings = options ?? {}
  send(response, settings.status ?? 400, {
    ...(settings.extra ?? {}),
    ok: false,
    error: settings.message ?? 'sessionId is required',
  })
  return undefined
}
