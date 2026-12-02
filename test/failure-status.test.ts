/**
 * 码 → HTTP 状态码的对账守卫。
 *
 * 为什么值得单独守：`FAILURE_STATUS` 是「失败信封怎么映射成状态码」的唯一落点，但它
 * 此前只登记了 `CODES` 40 个码里的 28 个，剩下 12 个静默落到 `?? 500`。后果不是
 * 「少一个状态码」这么抽象——`CREDENTIAL_INVALID`（令牌粘成半截）、`CONNECTOR_EXTERNAL`
 * （条目归 dsh-mcp-connector 管）、`OAUTH_DISCOVERY`（授权服务器连不上）三类都能由
 * 用户自己处置，却全被说成「服务端故障」，面板重试按钮点下去还是同一个错。
 *
 * 口径：一张表就是一张表，**键集必须与 `CODES` 的值集完全相等**。不相等就红，不管
 * 差的是「漏登记」还是「登记了已删除的码」。新码想低调混过去这条路被堵死之后，
 * 「这个码该给几」才是个需要当场回答的问题，而不是默认 500。
 *
 * 反向控制：先拿一份缺 12 项的历史表跑同一判据，证明对账器抓得住；再断言当前代码
 * 干净。只会喊「全部通过」的对账器和没有对账器一样危险。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CODES, isAuthRequiredCode } from '../dist/provider/errors.js'
import { FAILURE_STATUS, failureStatus } from '../dist/core/webui.js'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const read = (relative: string): string => readFileSync(path.join(root, relative), 'utf8')

/** 从源码里取出一张 `{ CODE: 200 }` 形状的表，返回 `{键: 数字}`。 */
export function statusTableOf(
  source: string,
  marker = 'FAILURE_STATUS',
): Record<string, number> | undefined {
  const hit = new RegExp(`const\\s+${marker}(?:\\s*:[^=]+)?\\s*=\\s*\\{`).exec(source)
  if (hit === null) return undefined
  const start = hit.index
  const end = source.indexOf('\n}', start)
  const table: Record<string, number> = {}
  for (const match of source.slice(start, end).matchAll(/^\s{2}([A-Z][A-Z_0-9]+):\s*(\d{3}),/gm)) {
    const key = match[1]
    const value = match[2]
    if (key !== undefined && value !== undefined) table[key] = Number(value)
  }
  return table
}

/**
 * 对账：`CODES` 的每个值都必须在这张表里，且表里不许有 `CODES` 之外的键。
 */
export function reconcile(
  table: Record<string, number>,
  codes: readonly string[],
): { missing: string[]; extra: string[] } {
  const recorded = new Set(Object.keys(table))
  const declared = new Set(codes)
  const missing = codes.filter((code) => recorded.has(code) === false)
  const extra = [...recorded].filter((code) => declared.has(code) === false)
  return { missing, extra }
}

test('码 → 状态码：40 个码一个不少，一个不多（含反向控制）', () => {
  const codes = Object.values(CODES)
  // 反向控制：把这一版之前的历史表现场拼一份（缺的是这 12 个），对账器必须报出来。
  const historical: Record<string, number> = {}
  for (const code of codes) {
    if (
      code === CODES.PROVIDER_API_VERSION ||
      code === CODES.PROVIDER_DUPLICATE ||
      code === CODES.PROVIDER_IMPL_MISSING ||
      code === CODES.PROVIDER_THROWN ||
      code === CODES.CONNECTOR_EXTERNAL ||
      code === CODES.CONNECTOR_NOT_INSTALLED ||
      code === CODES.CONNECTOR_HOT_APPLY ||
      code === CODES.CREDENTIAL_INVALID ||
      code === CODES.OAUTH_DISCOVERY ||
      code === CODES.OAUTH_PKCE ||
      code === CODES.OAUTH_DENIED ||
      code === CODES.OAUTH_TIMEOUT
    ) {
      continue
    }
    historical[code] = 500
  }
  const broken = reconcile(historical, codes)
  assert.equal(broken.missing.length, 12, '历史表应缺 12 个码，否则这条反向控制就失效了')

  const clean = reconcile(FAILURE_STATUS, codes)
  assert.deepEqual(clean.missing, [], '有码没登记，会静默落进 500 被说成服务端故障')
  assert.deepEqual(clean.extra, [], '登记了 CODES 里不存在的码，说明码名被改过而这里没跟着改')
})

test('源码里的表与运行时导出的是同一张（防止只为用例造了个假对象）', () => {
  const source = read('src/core/webui-shared.ts')
  const parsed = statusTableOf(source)
  assert.notEqual(parsed, undefined, 'src/core/webui-shared.ts 里找不到 FAILURE_STATUS 表')
  assert.deepEqual(parsed, { ...FAILURE_STATUS })
  // re-export 面必须在：消费方仍从 './webui.js' 取，转发不能断。
  assert.match(
    read('src/core/webui.ts'),
    /export \{ FAILURE_STATUS, failureStatus \} from '\.\/webui-shared\.js'/,
  )
})

test('每个码走一遍 failureStatus()，取回来的就是表里那个数', () => {
  for (const [code, status] of Object.entries(FAILURE_STATUS)) {
    assert.equal(failureStatus(code), status, `${code} 应回 ${status}`)
  }
})

test('能自己处置的失败不许回 500：外部管理 / 未挂载 / 热应用 / 令牌形状', () => {
  // 三条 409 都是「当前状态与你要的改动冲突」，重试同一个请求不会变好，
  // 但也不是服务端故障——面板要显示的是「去别处改」而不是「稍后再试」。
  assert.equal(failureStatus(CODES.CONNECTOR_EXTERNAL), 409)
  assert.equal(failureStatus(CODES.CONNECTOR_NOT_INSTALLED), 409)
  assert.equal(failureStatus(CODES.CONNECTOR_HOT_APPLY), 409)
  // 令牌形状不合格是 400：改一下就能过，不该让用户以为服务端坏了。
  assert.equal(failureStatus(CODES.CREDENTIAL_INVALID), 400)
  // 授权服务器连不上是上游不可用，与 MARKET_UNAVAILABLE / MEMORY_UNAVAILABLE 同类。
  assert.equal(failureStatus(CODES.OAUTH_DISCOVERY), 503)
  assert.equal(failureStatus(CODES.OAUTH_PKCE), 400)
})

test('真正的实现方 bug 才回 500，且是显式登记而不是靠默认值兜底', () => {
  for (const code of [CODES.PROVIDER_API_VERSION, CODES.PROVIDER_THROWN]) {
    assert.equal(failureStatus(code), 500, `${code} 该显式登记成 500`)
    // 显式登记的证据：表里确实有这个键，而不是「查不到所以 ?? 500」。
    assert.equal(Object.hasOwn(FAILURE_STATUS, code), true, `${code} 必须写进表里，不能靠默认值`)
  }
  // 声明了能力、实现却缺席：能力当下不可用，与 routes.ts 同类情形回 503 对齐。
  assert.equal(failureStatus(CODES.PROVIDER_IMPL_MISSING), 503)
  assert.equal(failureStatus(CODES.PROVIDER_DUPLICATE), 409)
})

test('401 那一组是七个码，且与「弹不弹授权入口」的判据不混用', () => {
  const unauthorized = Object.entries(FAILURE_STATUS)
    .filter(([, status]) => status === 401)
    .map(([code]) => code)
  assert.deepEqual(
    unauthorized.sort(),
    [
      CODES.AUTH_MISSING,
      CODES.CREDENTIALS_MISSING,
      CODES.LOGIN_EXPIRED,
      CODES.MARKET_AUTH_REQUIRED,
      CODES.OAUTH_DENIED,
      CODES.OAUTH_TIMEOUT,
      CODES.PORTAL_AUTH_REQUIRED,
    ].sort(),
  )
  // 状态码是 401 但「不该弹授权入口」的那几个，判据仍只在注册层一处：
  // OAUTH_TIMEOUT / OAUTH_DENIED 是「重来一次授权」，CREDENTIALS_MISSING 与
  // LOGIN_EXPIRED 走各自的通道——它们都不进 isAuthRequiredCode。
  assert.equal(isAuthRequiredCode(CODES.OAUTH_DENIED), false)
  assert.equal(isAuthRequiredCode(CODES.OAUTH_TIMEOUT), false)
  assert.equal(isAuthRequiredCode(CODES.CREDENTIALS_MISSING), false)
  assert.equal(isAuthRequiredCode(CODES.LOGIN_EXPIRED), false)
})

test('没登记的码仍回 500，不会被当成成功放过去', () => {
  // 这条不是「允许漏登记」，而是「漏了也只能是 500」：给 2xx 会让失败信封
  // 在 HTTP 面看起来像成功，面板据此刷新会读到半套状态。
  assert.equal(failureStatus('BAZAAR_NOT_A_REAL_CODE'), 500)
  assert.equal(failureStatus(undefined), 500)
  assert.equal(failureStatus(''), 500)
  assert.equal(failureStatus(null), 500)
})
