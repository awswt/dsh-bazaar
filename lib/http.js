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
 * 套了 try/catch：URL 参数非法、socket 已断这类情况下 `writeHead` 会抛，
 * 而路由层抛出去只会让宿主 fiber 记一条无上下文的错误——这里吞掉即可，
 * 没有任何有意义的补救动作。
 */
export function send(response, status, body) {
  try {
    const payload = JSON.stringify(body)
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
 * 收敛 sessionId：空串、超长、非字符串一律当「没传」，由调用方决定是 400 还是走默认。
 * 上限 256 是为了挡住把整段 JSON 塞进查询串的用法，不是业务约束。
 */
export function sessionIdOf(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.length > 256) return undefined
  return text
}
