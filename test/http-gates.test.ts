/**
 * 两条路由树共用的前置闸（`src/core/http.ts` 的 `requireMethod` / `requireWrite` /
 * `acceptBody`）。
 *
 * 这三件此前在 `src/core/webui.ts` 抄了 15 处、`src/provider/routes.ts` 抄了 7 处，
 * 文案与状态码只能靠人工同步——其中一处 400 信封连 `code` 字段都漏了。抽成公共件
 * 之后，「405/403/400 长什么样」只有一处实现，所以这里守的是**形状**：
 * 状态码、信封、以及「失败时调用方拿到 false 而不是抛错」。
 *
 * 每条用例都带反向控制：先证明错误输入确实被拦（不是无脑放行），再证明正确输入
 * 确实被放行（不是无脑拦截）。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  type HttpRequest,
  acceptBody,
  requireMethod,
  requireSessionId,
  requireWrite,
  send,
} from '../dist/core/http.js'
import type { HttpResponseLike } from '../dist/types/dsh-host.js'

interface FakeRequestOptions {
  body?: string
  headers?: Record<string, string | string[] | undefined>
}

/** 造一个只够 `readBody` 用的请求：`data`/`end`/`error` 三事件按序触发。 */
function fakeRequest(method: string, options?: FakeRequestOptions): HttpRequest {
  const settings = options ?? {}
  const body = settings.body
  const chunks = body === undefined ? [] : [Buffer.from(body, 'utf8')]
  const stream = Readable.from(chunks)
  return Object.assign(stream, {
    method: method,
    headers: settings.headers ?? {},
  }) as unknown as HttpRequest
}

interface WrittenEntry {
  status: number | undefined
  body: Record<string, unknown> | null
}

interface FakeRes extends HttpResponseLike {
  written: WrittenEntry[]
  status?: number
  headers?: Record<string, string | number | readonly string[]>
}

/** 记录 `send()` 写了什么；`send` 只碰 writeHead/end 两个方法。 */
function fakeResponse(): FakeRes {
  const written: WrittenEntry[] = []
  const res: FakeRes = {
    written,
    writeHead(status: number, headers?: Record<string, string | number | readonly string[]>) {
      res.status = status
      res.headers = headers
    },
    end(payload?: string | Buffer | Uint8Array) {
      written.push({
        status: res.status,
        body: JSON.parse(String(payload ?? 'null')) as Record<string, unknown> | null,
      })
    },
  }
  return res
}

test('requireMethod 只放行指定方法，其余回 405 且不抛错', async () => {
  const okResponse = fakeResponse()
  assert.equal(requireMethod(fakeRequest('POST'), okResponse, 'POST'), true)
  assert.deepEqual(okResponse.written, [])

  // 反向控制：GET 打到 POST 闸上必须被拦，且拦得体面（返回 false 而不是抛）。
  const deniedResponse = fakeResponse()
  assert.equal(requireMethod(fakeRequest('GET'), deniedResponse, 'POST'), false)
  assert.equal(deniedResponse.written.length, 1)
  assert.equal(deniedResponse.written[0]?.status, 405)
  assert.deepEqual(deniedResponse.written[0]?.body, { ok: false, error: 'method not allowed' })
})

test('requireWrite 拦跨源 POST，同源与无 Origin 放行', async () => {
  const crossOrigin = fakeResponse()
  const crossRequest = fakeRequest('POST', {
    headers: { origin: 'https://evil.example', host: '127.0.0.1:8110' },
  })
  assert.equal(requireWrite(crossRequest, crossOrigin), false)
  assert.equal(crossOrigin.written[0]?.status, 403)
  assert.deepEqual(crossOrigin.written[0]?.body, {
    ok: false,
    error: 'cross-origin request rejected',
  })

  const sameOrigin = fakeResponse()
  const sameRequest = fakeRequest('POST', {
    headers: { origin: 'http://127.0.0.1:8110', host: '127.0.0.1:8110' },
  })
  assert.equal(requireWrite(sameRequest, sameOrigin), true)
  assert.deepEqual(sameOrigin.written, [])

  // 反向控制：无 Origin 的脚本/CLI 请求不能因为「没有 Origin」被当成跨源拦掉。
  const noOrigin = fakeResponse()
  assert.equal(requireWrite(fakeRequest('POST'), noOrigin), true)
  assert.deepEqual(noOrigin.written, [])
})

test('acceptBody 三道闸按序生效：方法 → 同源 → 读体', async () => {
  const wrongMethod = fakeResponse()
  const wrongResult = await acceptBody(fakeRequest('GET', { body: '{"a":1}' }), wrongMethod, {})
  assert.equal(wrongResult.ok, false)
  assert.equal(wrongMethod.written[0]?.status, 405)

  const crossOrigin = fakeResponse()
  const crossResult = await acceptBody(
    fakeRequest('POST', {
      body: '{"a":1}',
      headers: { origin: 'https://evil.example', host: '127.0.0.1:8110' },
    }),
    crossOrigin,
    {},
  )
  assert.equal(crossResult.ok, false)
  assert.equal(crossOrigin.written[0]?.status, 403)

  // 解析失败与空体都落到 invalidBody，状态码 400。
  const brokenJson = fakeResponse()
  const brokenResult = await acceptBody(fakeRequest('POST', { body: '{oops' }), brokenJson, {})
  assert.equal(brokenResult.ok, false)
  assert.equal(brokenJson.written[0]?.status, 400)
  assert.deepEqual(brokenJson.written[0]?.body, { ok: false, error: 'invalid JSON body' })

  const emptyBody = fakeResponse()
  const emptyResult = await acceptBody(fakeRequest('POST'), emptyBody, {})
  assert.equal(emptyResult.ok, false)
  assert.equal(emptyBody.written[0]?.status, 400)

  // 反向控制：合法 JSON 必须放行并原样交出解析结果。
  const goodResponse = fakeResponse()
  const goodResult = await acceptBody(fakeRequest('POST', { body: '{"a":1}' }), goodResponse, {})
  assert.equal(goodResult.ok, true)
  assert.deepEqual(goodResult.body, { a: 1 })
  assert.deepEqual(goodResponse.written, [])
})

test('acceptBody 的 empty 让「空体」不再是错误，且不影响解析失败', async () => {
  const emptyResponse = fakeResponse()
  const emptyResult = await acceptBody(fakeRequest('POST'), emptyResponse, { empty: {} })
  assert.equal(emptyResult.ok, true)
  assert.deepEqual(emptyResult.body, {})
  assert.deepEqual(emptyResponse.written, [])

  // 反向控制：传了 empty 之后，坏 JSON 仍然是 400——empty 只接管「空」，不接管「坏」。
  const brokenResponse = fakeResponse()
  const brokenResult = await acceptBody(fakeRequest('POST', { body: '{oops' }), brokenResponse, {
    empty: {},
  })
  assert.equal(brokenResult.ok, false)
  assert.equal(brokenResponse.written[0]?.status, 400)
})

test('acceptBody 的 invalidBody 与 sameOrigin 由调用方定制（两条树的策略差异）', async () => {
  const customResponse = fakeResponse()
  const customResult = await acceptBody(fakeRequest('POST', { body: '{oops' }), customResponse, {
    invalidBody: { ok: false, code: 'BAZAAR_PARAM_INVALID', error: 'invalid JSON body' },
  })
  assert.equal(customResult.ok, false)
  assert.equal(customResponse.written[0]?.body?.code, 'BAZAAR_PARAM_INVALID')

  // OAuth 回调那条路由不带 Origin，靠 state 防 CSRF：sameOrigin:false 时不得被 403。
  const callbackResponse = fakeResponse()
  const callbackResult = await acceptBody(
    fakeRequest('POST', {
      body: '{"state":"abc"}',
      headers: { origin: 'https://accounts.example', host: '127.0.0.1:8110' },
    }),
    callbackResponse,
    { sameOrigin: false },
  )
  assert.equal(callbackResult.ok, true)
  assert.deepEqual(callbackResult.body, { state: 'abc' })
  assert.deepEqual(callbackResponse.written, [])

  // 反向控制：同一请求在默认（sameOrigin 未关）下必须被 403。
  const guardedResponse = fakeResponse()
  const guardedResult = await acceptBody(
    fakeRequest('POST', {
      body: '{"state":"abc"}',
      headers: { origin: 'https://accounts.example', host: '127.0.0.1:8110' },
    }),
    guardedResponse,
    {},
  )
  assert.equal(guardedResult.ok, false)
  assert.equal(guardedResponse.written[0]?.status, 403)
})

test('acceptBody 的 method 可改：GET 路由也能复用读体闸', async () => {
  const response = fakeResponse()
  const result = await acceptBody(fakeRequest('GET', { body: '{"q":1}' }), response, {
    method: 'GET',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.body, { q: 1 })

  // 反向控制：换成 POST 打进来必须 405。
  const denied = fakeResponse()
  const deniedResult = await acceptBody(fakeRequest('POST', { body: '{"q":1}' }), denied, {
    method: 'GET',
  })
  assert.equal(deniedResult.ok, false)
  assert.equal(denied.written[0]?.status, 405)
})

test('requireSessionId 放行合法会话，缺/空/超长/非字符串一律 400', async () => {
  const passed = fakeResponse()
  assert.equal(requireSessionId(passed, 'sess-abc'), 'sess-abc')
  assert.deepEqual(passed.written, [])
  // 两头空白不算「没带」：真实调用方常把 URL 参数原样递进来。
  assert.equal(requireSessionId(fakeResponse(), '  padded  '), 'padded')

  // 反向控制：四种「等于没带」的输入都必须被拦，信封形状与文案要与手写版一致
  // （既有前端按 `error` 字段展示，改文案等于改契约）。
  for (const raw of [undefined, null, '', '   ', 'x'.repeat(257), 42]) {
    const denied = fakeResponse()
    assert.equal(requireSessionId(denied, raw), undefined, `expected ${String(raw)} to be rejected`)
    assert.equal(denied.written.length, 1)
    assert.equal(denied.written[0]?.status, 400)
    assert.deepEqual(denied.written[0]?.body, { ok: false, error: 'sessionId is required' })
  }
})

test('requireSessionId 的错误信封可定制：provider 树要带 code，扁平树不带', async () => {
  // 默认（扁平路由）：只有 ok + error，客户端 requestJson 的兜底码是 HTTP_400。
  const flat = fakeResponse()
  requireSessionId(flat, '')
  assert.ok(flat.written[0]?.body !== null && flat.written[0]?.body !== undefined)
  assert.deepEqual(Object.keys(flat.written[0].body).sort(), ['error', 'ok'])

  // provider 路由：额外带 code，客户端能拿到 BAZAAR_PARAM_INVALID 而不是 HTTP_400。
  const provider = fakeResponse()
  requireSessionId(provider, '', { extra: { code: 'BAZAAR_PARAM_INVALID' } })
  assert.deepEqual(provider.written[0]?.body, {
    code: 'BAZAAR_PARAM_INVALID',
    ok: false,
    error: 'sessionId is required',
  })

  // 反向控制：extra 里的 ok/error 不许覆盖信封本体——否则一次笔误就能让闸门回 ok:true。
  const guarded = fakeResponse()
  requireSessionId(guarded, '', {
    extra: { ok: true, error: 'nope', code: 'BAZAAR_PARAM_INVALID' },
  })
  assert.equal(guarded.written[0]?.body?.ok, false)
  assert.equal(guarded.written[0]?.body?.error, 'sessionId is required')
})

test('send 收到 undefined 也必须写出一条完整响应，不能把连接挂住', async () => {
  // 真实事故形态：`JSON.stringify(undefined)` 返回 undefined（不是字符串），
  // `Buffer.byteLength(undefined)` 随即抛 TypeError，被 send 的 catch 吞掉 ——
  // 于是 writeHead/end 一次都没调用，客户端只能等自己的超时，零字节返回。
  // 反向控制先证明旧写法确实什么都不写，再证明现在写了。
  const broken = fakeResponse()
  const legacy = (response: FakeRes, status: number, body: unknown): void => {
    try {
      const payload = JSON.stringify(body) as unknown as string
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
      })
      response.end(payload)
    } catch {
      // 旧实现就是这里静默吞掉
    }
  }
  legacy(broken, 200, undefined)
  assert.deepEqual(broken.written, [], '旧写法在 undefined 上一个字节都不写')

  const fixed = fakeResponse()
  send(fixed, 200, undefined)
  assert.equal(fixed.written.length, 1, '现在必须写出一条响应')
  assert.equal(fixed.written[0]?.status, 200)
  assert.equal(fixed.written[0]?.body, null)
})

test('send 对真 socket 写 undefined 时，客户端能立刻拿到响应而不是超时', async () => {
  const server = http.createServer((_request, response) => {
    send(response, 200, undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo | null
  assert.ok(address !== null && typeof address === 'object')
  const port = address.port
  try {
    const response = await fetch('http://127.0.0.1:' + String(port) + '/', {
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'null')
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
