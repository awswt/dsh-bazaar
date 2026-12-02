import assert from 'node:assert/strict'
import test from 'node:test'

import { hasAilyCredentials } from '../dist/providers/doubao/auth.js'
import { loginInternals } from '../dist/providers/doubao/login.js'

/**
 * 豆包登录判据与 cookie 纯逻辑。
 *
 * 2026-12-02 真机取证：`user_token` 已不再签发，aily 的 play API 只靠
 * `LARK_SUITE_ACCESS_TOKEN` 就返回 200（code 0）。旧判据要求两枚同时存在，
 * 导致浏览器里明明已登录、插件却等 3 分钟后把整份登录态丢掉。
 */

test('hasAilyCredentials：只靠 LARK_SUITE_ACCESS_TOKEN 就算已授权（反向控制：空集合为 false）', () => {
  assert.equal(
    hasAilyCredentials([{ host: '.doubao.com', name: 'LARK_SUITE_ACCESS_TOKEN', value: 'x' }]),
    true,
  )
  assert.equal(hasAilyCredentials([]), false)
})

test('hasAilyCredentials：旧的 user_token 单独出现不再算授权，两枚同时存在仍算', () => {
  assert.equal(hasAilyCredentials([{ host: '.doubao.com', name: 'user_token', value: 'x' }]), false)
  assert.equal(
    hasAilyCredentials([
      { host: '.doubao.com', name: 'user_token', value: 'x' },
      { host: '.doubao.com', name: 'LARK_SUITE_ACCESS_TOKEN', value: 'y' },
    ]),
    true,
  )
})

test('mergeCookies：同 host+name 以新集合为准，种子里的其它 cookie 不被丢掉', () => {
  const seed = [
    { host: '.doubao.com', name: 'sessionid', value: 'old' },
    { host: '.doubao.com', name: 'ttwid', value: 'seed' },
  ]
  const fresh = [
    { host: '.doubao.com', name: 'sessionid', value: 'new' },
    { host: '.doubao.com', name: 'LARK_SUITE_ACCESS_TOKEN', value: 'suite' },
  ]
  const merged = loginInternals.mergeCookies(seed, fresh)
  assert.equal(merged.length, 3)
  assert.equal(merged.find((c) => c.name === 'sessionid')?.value, 'new')
  assert.equal(merged.find((c) => c.name === 'ttwid')?.value, 'seed')
  assert.equal(merged.find((c) => c.name === 'LARK_SUITE_ACCESS_TOKEN')?.value, 'suite')
})

test('mergeCookies：空种子/非数组输入不抛，返回另一侧', () => {
  const fresh = [{ host: '.doubao.com', name: 'sessionid', value: 'x' }]
  assert.deepEqual(loginInternals.mergeCookies(null, fresh), fresh)
  assert.deepEqual(loginInternals.mergeCookies([], null), [])
})

test('hasDoubaoLogin：只认 doubao 域上的 sessionid（反向控制：其它域/其它名不算）', () => {
  assert.equal(
    loginInternals.hasDoubaoLogin([{ host: '.doubao.com', name: 'sessionid', value: 'x' }]),
    true,
  )
  assert.equal(
    loginInternals.hasDoubaoLogin([{ host: 'www.doubao.com', name: 'sessionid', value: 'x' }]),
    true,
  )
  assert.equal(
    loginInternals.hasDoubaoLogin([{ host: '.feishu.cn', name: 'sessionid', value: 'x' }]),
    false,
  )
  assert.equal(
    loginInternals.hasDoubaoLogin([{ host: '.doubao.com', name: 'ttwid', value: 'x' }]),
    false,
  )
})

test('hasCoreDoubaoLogin：四枚核心 cookie 齐全才算可用登录态（反向控制：缺一枚就 false）', () => {
  const core = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt'].map((name) => ({
    host: '.doubao.com',
    name,
    value: 'x',
  }))
  assert.equal(loginInternals.hasCoreDoubaoLogin(core), true)
  assert.equal(loginInternals.hasCoreDoubaoLogin(core.slice(0, 3)), false)
  const firstCore = core[0]
  assert.ok(firstCore !== undefined)
  assert.equal(loginInternals.hasCoreDoubaoLogin([firstCore]), false)
})

test('isRelevantHost：豆包/飞书/字节域保留，其它域拒绝', () => {
  assert.equal(loginInternals.isRelevantHost('.doubao.com'), true)
  assert.equal(loginInternals.isRelevantHost('.feishu.cn'), true)
  assert.equal(loginInternals.isRelevantHost('.bytedance.com'), true)
  assert.equal(loginInternals.isRelevantHost('.example.com'), false)
})

test('toCdpCookie：会话 cookie 不带 expires，持久 cookie 换算成秒', () => {
  const session = loginInternals.toCdpCookie({
    host: '.doubao.com',
    name: 'sessionid',
    value: 'x',
    path: '/',
    expiresAt: 0,
    secure: true,
    httpOnly: true,
  })
  assert.equal(session.expires, undefined)
  assert.equal(session.domain, '.doubao.com')

  const persistent = loginInternals.toCdpCookie({
    host: '.doubao.com',
    name: 'ttwid',
    value: 'y',
    path: '/',
    expiresAt: 1_700_000_000_000,
    secure: true,
    httpOnly: false,
  })
  assert.equal(persistent.expires, 1_700_000_000)
})
