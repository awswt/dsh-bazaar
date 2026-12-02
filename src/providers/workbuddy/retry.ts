/**
 * src/providers/workbuddy/retry.ts — 上游重试语义的唯一实现。
 *
 * `market.ts`（公开快照 + 在线市场）与 `portal.ts`（portal 网关）各自曾写过同一套
 * 重试循环：`attempts` 的计算、`AbortController` + 超时定时器、可重试判定
 * （`RetryableError` / `AbortError` / `TypeError`）、指数退避加抖动、
 * `retry-after` 的秒→毫秒换算、`finally` 里清定时器、失败抛 lastError。
 * 两份逐字相同，唯一的真实差异是 `portal.ts` 在 `AuthError` 上多一条「换号重试」，
 * 而 `market.ts` 直接抛。
 *
 * 为什么值得抽：这段代码的三处细节，任一处抄错都只会在生产网络抖动时才显形——
 *
 *   1. **`RetryableError` 必须是同一个类**。两个文件各声明一个同名类，`instanceof`
 *      在跨文件时恒为 false。哪天有人把 portal 的错误对象递给 market 的重试判定，
 *      可重试会被判成不可重试，一次 429 直接变成用户可见的失败。
 *   2. **`retry-after` 的单位是秒**。漏乘 1000 就让上游要求的「等 30 秒」被读成
 *      30 毫秒，重试风暴正好撞在限流窗口上。
 *   3. **`finally` 里的 `clearTimeout`**。漏了会让已完成的请求在 20 秒后仍触发一次
 *      abort，而此时该 signal 可能已被下一次 attempt 复用。
 *
 * 所以这里不只抽循环，也把 `RetryableError` 与「状态码 → 错误类型」的映射一并收口：
 * 三处一起改才不会再长出第二套。
 */

import { AuthError } from '../../core/auth.js'
import { sleep } from '../../core/util.js'

export interface BackoffOptions {
  baseDelayMs?: number
  maxDelayMs?: number
}

export interface StatusResponseLike {
  readonly status: number
  readonly ok: boolean
  readonly headers: { get: (name: string) => string | null }
}

export interface ThrowForStatusOptions {
  authMessage: string
}

export interface RequestWithRetryOptions<T> extends BackoffOptions {
  run: (signal: AbortSignal) => Promise<T>
  retries?: number
  timeoutMs?: number
  onAuthError?: (error: AuthError) => Promise<{ value: T } | undefined>
}

/**
 * 上游明确要求「稍后再来」的失败。
 *
 * `retryAfterMs` 是上游 `Retry-After` 头换算出来的毫秒数（0 表示没给），
 * 退避时取「指数退避」与它的较大值——上游说等 30 秒就等 30 秒，不要自作聪明提前。
 */
export class RetryableError extends Error {
  readonly code: string
  readonly retryAfterMs: number

  constructor(code: string, message: string, retryAfterMs = 0) {
    super(message)
    this.name = 'RetryableError'
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * 这个错误值不值得再试一次。
 *
 * `AbortError` 是超时（我们自己的 `AbortController` 触发的），`TypeError` 是
 * undici 在连接层失败时抛的那一类。两者都是「网络层面的暂时问题」，重试有意义；
 * `AuthError` 单独处理——重试解决不了凭证失效。
 */
export function isRetryableError(error: unknown): boolean {
  const isAbort =
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  return error instanceof RetryableError || isAbort || error instanceof TypeError
}

/**
 * 下一次尝试前等多久（毫秒）。
 *
 * 指数退避 `base * 2^attempt` 封顶 `maxDelayMs`，再乘 0.8–1.2 的抖动避免多客户端同步
 * 打点；最后与上游给的 `retryAfterMs` 取较大值。
 */
export function backoffDelayMs(
  error: unknown,
  attempt: number,
  options: BackoffOptions = {},
): number {
  const baseDelayMs = options.baseDelayMs ?? 400
  const maxDelayMs = options.maxDelayMs ?? 4000
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt)
  const jittered = Math.round(cap * (0.8 + Math.random() * 0.4))
  const required = error instanceof RetryableError ? Number(error.retryAfterMs) || 0 : 0
  return Math.max(required, jittered)
}

/**
 * 把 HTTP 状态码翻成该抛的错误。
 *
 * 两个客户端的差异只有 401/403 的文案（一个说「凭证被拒」，一个让人去重新登录），
 * 其余（429 带 `retry-after`、5xx 可重试、其它非 2xx 不可重试）必须一模一样——
 * 否则同一台上游在两条路径上会给出不同结论，而排查时看到的错误类型取决于走了哪条。
 */
export function throwForStatus(response: StatusResponseLike, options: ThrowForStatusOptions): void {
  const status = response.status
  if (status === 401 || status === 403) {
    throw new AuthError('BAZAAR_MARKET_AUTH_REQUIRED', options.authMessage)
  }
  if (status === 429) {
    const retryAfter = Number(response.headers.get('retry-after') ?? 0) * 1000
    throw new RetryableError(
      'BAZAAR_MARKET_RATE_LIMITED',
      'market rate limited',
      Number.isFinite(retryAfter) ? retryAfter : 0,
    )
  }
  if (status >= 500) {
    throw new RetryableError('BAZAAR_MARKET_UNAVAILABLE', `market returned ${status}`)
  }
  if (!response.ok) {
    throw new Error(`market returned ${status}`)
  }
}

/**
 * 带超时与退避地执行一次请求。
 *
 * `onAuthError` 是凭证类失败的兜底：返回 `{ value }` 表示已处理（例如换了个账号重发成功），
 * `undefined` 表示没辙、照常抛。**不要**让它返回裸值：`undefined` 本身是合法的
 * 上游返回，用裸值判断「处理没处理」会把一次成功的空响应当成未处理再抛一次。
 */
export async function requestWithRetry<T>(options: RequestWithRetryOptions<T>): Promise<T> {
  const attempts = Math.max(0, Number(options.retries ?? 0)) + 1
  const timeoutMs = options.timeoutMs ?? 20000
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await options.run(controller.signal)
    } catch (error) {
      lastError = error
      if (error instanceof AuthError) {
        const handled =
          typeof options.onAuthError === 'function' ? await options.onAuthError(error) : undefined
        if (handled !== undefined) return handled.value
        throw error
      }
      if (!isRetryableError(error) || attempt + 1 >= attempts) break
      await sleep(backoffDelayMs(error, attempt, options))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError
}
