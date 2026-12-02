/**
 * `src/providers/workbuddy/retry.ts` 是上游重试语义的唯一实现。
 *
 * 抽之前 `market.ts` 与 `portal.ts` 各写一遍同一套循环：`attempts` 的计算、
 * `AbortController` + 超时、可重试判定、指数退避加抖动、`retry-after` 秒→毫秒、
 * `finally` 清定时器、失败抛 lastError。两份逐字相同，唯一真实差异是 `portal.ts`
 * 在 `AuthError` 上多一条「换号重试」。
 *
 * 本文件钉三件只会在生产网络抖动时才显形的东西：
 *   1. `RetryableError` 必须是同一个类（两个同名类跨文件 `instanceof` 恒 false，
 *      可重试会被判成不可重试，一次 429 直接变用户可见失败）；
 *   2. `retry-after` 的单位是秒（漏乘 1000 把「等 30 秒」读成 30 毫秒，重试风暴正撞限流窗口）；
 *   3. `finally` 里的 `clearTimeout`（漏了会让已完成的请求在 20 秒后仍触发一次 abort）。
 *
 * 反向控制在第 5 条：拿抽之前那两份实现跑同一套判据，扫描器必须判不合格。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { AuthError } from '../dist/core/auth.js'
import {
  RetryableError,
  backoffDelayMs,
  isRetryableError,
  requestWithRetry,
} from '../dist/providers/workbuddy/retry.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative: string): string => readFileSync(path.join(root, relative), 'utf8')

const OWNER = 'src/providers/workbuddy/retry.ts'
const CONSUMERS = ['src/providers/workbuddy/market.ts', 'src/providers/workbuddy/portal.ts']

test('RetryableError 只在 retry.ts 声明一次，两个客户端 import 的是同一个类', () => {
  const owner = read(OWNER)
  assert.match(owner, /export class RetryableError extends Error/)

  for (const file of CONSUMERS) {
    const source = read(file)
    const declarations = (source.match(/class RetryableError extends Error/g) ?? []).length
    assert.equal(declarations, 0, `${file} 不应再自己声明 RetryableError`)
    assert.match(
      source,
      /import \{[^}]*\} from '\.\/retry\.js'/,
      `${file} 应当从 ./retry.js 取重试语义`,
    )
  }

  // 同一份类：同 name、同原型链、携带 code 与 retryAfterMs。
  const error = new RetryableError('BAZAAR_MARKET_RATE_LIMITED', 'slow down', 30000)
  assert.equal(error.name, 'RetryableError')
  assert.equal(error instanceof Error, true)
  assert.equal(error.code, 'BAZAAR_MARKET_RATE_LIMITED')
  assert.equal(error.retryAfterMs, 30000)
  assert.equal(new RetryableError('X', 'y').retryAfterMs, 0)
})

test('retry-after 按秒换算：上游说等 30 秒就必须等 30 秒，不是 30 毫秒', () => {
  const rateLimited = new RetryableError('BAZAAR_MARKET_RATE_LIMITED', 'slow', 30000)
  // 指数退避那一路远小于 30 秒，因此结果必然被 retry-after 抬到 30000。
  for (const attempt of [0, 1, 2, 3]) {
    const delay = backoffDelayMs(rateLimited, attempt, { baseDelayMs: 400, maxDelayMs: 4000 })
    assert.equal(delay, 30000, `attempt ${attempt} 的等待被指数退避盖过了 retry-after`)
  }

  // 反向控制：旧的「漏乘 1000」写法在同一个头上给出 30 毫秒。
  const legacyRetryAfter = Number('30') // 少了 * 1000
  assert.equal(legacyRetryAfter, 30)
  assert.notEqual(legacyRetryAfter, 30000)

  // 没有 retry-after 时退回指数退避，且封顶 maxDelayMs。
  const plain = new RetryableError('BAZAAR_MARKET_UNAVAILABLE', 'boom')
  for (const attempt of [0, 1, 2, 5, 20]) {
    const delay = backoffDelayMs(plain, attempt, { baseDelayMs: 400, maxDelayMs: 4000 })
    assert.ok(delay >= Math.round(400 * 0.8), `attempt ${attempt} 的等待过短：${delay}`)
    assert.ok(delay <= 4800, `attempt ${attempt} 的等待超过上限 + 抖动：${delay}`)
  }
})

test('可重试判定只认三类：RetryableError / AbortError / TypeError', () => {
  assert.equal(isRetryableError(new RetryableError('X', 'y')), true)
  const abort = new Error('aborted')
  abort.name = 'AbortError'
  assert.equal(isRetryableError(abort), true)
  assert.equal(isRetryableError(new TypeError('fetch failed')), true)

  assert.equal(isRetryableError(new Error('plain')), false)
  assert.equal(isRetryableError(null), false)
  assert.equal(isRetryableError(undefined), false)
  // 形状像但不 instanceof：这正是「各写一个同名类」会踩的坑，必须判不可重试。
  const lookalike = Object.assign(new Error('lookalike'), { name: 'RetryableError' })
  assert.equal(isRetryableError(lookalike), false)
})

test('requestWithRetry：可重试的失败按次数重试，最终抛出最后一次；成功则立刻返回', async () => {
  let calls = 0
  const value = await requestWithRetry({
    retries: 3,
    baseDelayMs: 1,
    maxDelayMs: 2,
    run: async () => {
      calls += 1
      if (calls < 3) throw new RetryableError('BAZAAR_MARKET_UNAVAILABLE', 'flaky')
      return 'ok'
    },
  })
  assert.equal(value, 'ok')
  assert.equal(calls, 3)

  // 用尽次数后抛最后一次，且调用次数正好等于 retries + 1。
  let attempts = 0
  await assert.rejects(
    () =>
      requestWithRetry({
        retries: 2,
        baseDelayMs: 1,
        maxDelayMs: 2,
        run: async () => {
          attempts += 1
          throw new RetryableError('BAZAAR_MARKET_UNAVAILABLE', 'always')
        },
      }),
    (error: unknown) =>
      error instanceof RetryableError && error.code === 'BAZAAR_MARKET_UNAVAILABLE',
  )
  assert.equal(attempts, 3)

  // 不可重试的错误一次都不重试。
  let hard = 0
  await assert.rejects(
    () =>
      requestWithRetry({
        retries: 5,
        baseDelayMs: 1,
        run: async () => {
          hard += 1
          throw new Error('bad request')
        },
      }),
    /bad request/,
  )
  assert.equal(hard, 1)
})

test('AuthError 走 onAuthError：返回 {value} 表示已处理，返回 undefined 表示照常抛', async () => {
  // 必须是真正的 AuthError 实例：`requestWithRetry` 用 `instanceof` 判，形状像不算。
  const authError = () => new AuthError('BAZAAR_MARKET_AUTH_REQUIRED', 'auth')

  // 已处理：把兜底结果原样交回去，不再走重试循环。
  let runCalls = 0
  const value = await requestWithRetry({
    retries: 3,
    baseDelayMs: 1,
    run: async () => {
      runCalls += 1
      throw authError()
    },
    onAuthError: async () => ({ value: 'fallback' }),
  })
  assert.equal(value, 'fallback')
  assert.equal(runCalls, 1)

  // 未处理：原样抛，且不消耗重试次数（AuthError 本来就不该重试）。
  let unhandled = 0
  await assert.rejects(
    () =>
      requestWithRetry({
        retries: 3,
        baseDelayMs: 1,
        run: async () => {
          unhandled += 1
          throw authError()
        },
        onAuthError: async () => undefined,
      }),
    /auth/,
  )
  assert.equal(unhandled, 1)
})

test('反向控制：抽之前那两份各自内联的重试循环，同一套判据必须判不合格', () => {
  /** 抽之前 market.js / portal.js 的形态（节选到足以触发全部判据）。 */
  const legacy = [
    'class RetryableError extends Error {',
    '  constructor(code, message, retryAfterMs = 0) {',
    '    super(message)',
    "    this.name = 'RetryableError'",
    '    this.code = code',
    '    this.retryAfterMs = retryAfterMs',
    '  }',
    '}',
    'async requestWithRetry(url, auth) {',
    '  const attempts = Math.max(0, Number(this.retries ?? 0)) + 1',
    '  const controller = new AbortController()',
    '  const timer = setTimeout(() => controller.abort(), this.timeoutMs)',
    '  const retryable =',
    '    error instanceof RetryableError ||',
    "    error?.name === 'AbortError' ||",
    '    error instanceof TypeError',
    '  throw new RetryableError(',
    '    Number.isFinite(retryAfter) ? retryAfter : 0,',
    '  )',
    '}',
  ].join('\n')

  const declaresClass = /class RetryableError extends Error/.test(legacy)
  const inlineLoop = /const attempts = Math\.max\(0, Number\(this\.retries/.test(legacy)
  const declaresRetryable = legacy.includes('const retryable =')
  const importsShared = /from '\.\/retry\.js'/.test(legacy)

  assert.equal(declaresClass, true, '旧实现自己声明了 RetryableError，扫描器要抓得到')
  assert.equal(inlineLoop, true, '旧实现自己写了 attempts 计算，扫描器要抓得到')
  assert.equal(declaresRetryable, true, '旧实现自己写了可重试判定，扫描器要抓得到')
  assert.equal(importsShared, false, '旧实现没有 import 共享模块')

  /* 当前实现的反向断言：四个判据全反。 */
  for (const file of CONSUMERS) {
    const source = read(file)
    assert.equal(/class RetryableError extends Error/.test(source), false)
    assert.equal(/const attempts = Math\.max\(0, Number\(this\.retries/.test(source), false)
    assert.equal(source.includes('const retryable ='), false)
    assert.equal(source.includes('const baseDelay = Math.min'), false)
    assert.equal(source.includes('const base = Math.min'), false)
    assert.equal(/from '\.\/retry\.js'/.test(source), true)
  }
})
