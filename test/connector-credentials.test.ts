import assert from 'node:assert/strict'
import test from 'node:test'

import {
  connectorCredentialRef,
  createCredentialChannel,
  tokenProblem,
  type HostCredentialsService,
} from '../dist/core/connector-credentials.js'

type FakeCredentialCall = [method: string, ref: string, value?: string]

/** 假的宿主 credentials 服务：只实现本模块用到的四个方法。 */
function fakeService(
  overrides: Partial<HostCredentialsService> = {},
): HostCredentialsService & { calls: FakeCredentialCall[]; stored: Map<string, string> } {
  const calls: FakeCredentialCall[] = []
  const stored = new Map<string, string>()
  return {
    calls,
    stored,
    async set(ref, value) {
      calls.push(['set', ref, value])
      stored.set(ref, value)
    },
    async unset(ref) {
      calls.push(['unset', ref])
      stored.delete(ref)
    },
    async resolve(ref) {
      calls.push(['resolve', ref])
      return stored.has(ref) ? { value: stored.get(ref), source: 'file' } : undefined
    },
    async describe(ref) {
      calls.push(['describe', ref])
      return { configured: stored.has(ref), source: 'file', writable: true }
    },
    ...overrides,
  }
}

// A —— 命名
test('A ref 命名把连字符与点号压成下划线，全大写', () => {
  assert.equal(connectorCredentialRef('workbuddy', 'qq-mail'), 'BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN')
  assert.equal(
    connectorCredentialRef('workbuddy', 'bazaar.connector'),
    'BAZAAR_WORKBUDDY_BAZAAR_CONNECTOR_TOKEN',
  )
  // 反向控制：不合规输入不能被「静默生成一个合法名字」，
  // 否则两个不同连接器会悄悄共用一个 ref。
  assert.throws(() => connectorCredentialRef('', 'qq-mail'), /非空/)
  assert.throws(() => connectorCredentialRef('workbuddy', ''), /非空/)
})

test('A ref 必须落在宿主接受的 POSIX 环境变量名语法里', () => {
  const pattern = /^[A-Za-z_][A-Za-z0-9_]*$/
  for (const id of ['qq-mail', 'tdx-connector', 'canva', 'oc_101cc1989565d8ad', 'a.b/c']) {
    const ref = connectorCredentialRef('workbuddy', id)
    assert.equal(pattern.test(ref), true, ref)
  }
})

// B —— 形状守卫
test('B 令牌形状守卫拒绝六类真实事故值', () => {
  assert.equal(tokenProblem('sk-real-token-123'), null)
  for (const bad of [
    '',
    'undefined',
    'null',
    'NaN',
    '[object Object]',
    'has-control\u0001char',
    'Bearer ${credential:OTHER}',
    'x'.repeat(8193),
  ]) {
    assert.notEqual(tokenProblem(bad), null, JSON.stringify(bad).slice(0, 40))
  }
})

test('B 非字符串一律拒绝（防「表格里绑了对象」）', () => {
  assert.notEqual(tokenProblem({ token: 'x' }), null)
  assert.notEqual(tokenProblem(undefined), null)
  assert.notEqual(tokenProblem(12345), null)
})

// C —— 通道
test('C 宿主没有 credentials 服务时降级，而不是抛', async () => {
  const channel = createCredentialChannel(undefined)
  assert.equal(channel.available, false)
  const written = await channel.write('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN', 'sk-x')
  assert.equal(written.ok, false)
  assert.ok(!written.ok)
  assert.equal(written.code, 'BAZAAR_CREDENTIALS_MISSING')
  assert.deepEqual(await channel.describe('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN'), {
    configured: false,
    source: 'unavailable',
    writable: false,
  })
  assert.equal(await channel.read('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN'), undefined)
})

test('C 写入真值走 set，清空走 unset（宿主的 set 明确拒绝空串）', async () => {
  const service = fakeService()
  const channel = createCredentialChannel(service)
  const written = await channel.write('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN', 'sk-real')
  assert.equal(written.ok, true)
  assert.ok(written.ok)
  assert.equal(written.removed, false)
  assert.deepEqual(service.calls[0], ['set', 'BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN', 'sk-real'])

  const cleared = await channel.write('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN', null)
  assert.equal(cleared.ok, true)
  assert.ok(cleared.ok)
  assert.equal(cleared.removed, true)
  assert.deepEqual(service.calls[1], ['unset', 'BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN'])
  // 反向控制：清空绝不能走 set('')——那在真实宿主上会抛。
  assert.equal(
    service.calls.some(([name, , value]) => name === 'set' && value === ''),
    false,
  )
})

test('C 非法 ref 与不合格令牌都在触达宿主前被拦下', async () => {
  const service = fakeService()
  const channel = createCredentialChannel(service)
  const badRef = await channel.write('has-dash-and-dot', 'sk-x')
  assert.equal(badRef.ok, false)
  assert.ok(!badRef.ok)
  assert.equal(badRef.code, 'BAZAAR_PARAM_INVALID')

  const badToken = await channel.write('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN', '[object Object]')
  assert.equal(badToken.ok, false)
  assert.ok(!badToken.ok)
  assert.equal(badToken.code, 'BAZAAR_CREDENTIAL_INVALID')
  // 两次都不该产生任何宿主调用。
  assert.deepEqual(service.calls, [])
})

test('C 宿主 set 抛错时折算成失败信封，不把异常顶上去', async () => {
  const service = fakeService({
    async set() {
      throw new Error('credentials-local: disk full')
    },
  })
  const channel = createCredentialChannel(service)
  const written = await channel.write('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN', 'sk-x')
  assert.equal(written.ok, false)
  assert.ok(!written.ok)
  assert.equal(written.code, 'BAZAAR_CREDENTIAL_INVALID')
  assert.match(written.message, /disk full/)
})

test('C describe 只回存在性，永不回值；read 才给明文', async () => {
  const service = fakeService()
  service.stored.set('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN', 'sk-secret-value')
  const channel = createCredentialChannel(service)
  const info = await channel.describe('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN')
  assert.equal(info.configured, true)
  assert.equal(JSON.stringify(info).includes('sk-secret-value'), false)
  assert.equal(await channel.read('BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN'), 'sk-secret-value')
})

test('C 延迟就绪 getter：启动时为 undefined，服务就绪后动态生效且写删正常', async () => {
  // 用持有者对象模拟「宿主服务稍后才就绪」：getter 先被读到 undefined，之后再换成真服务。
  const backing: { current: ReturnType<typeof fakeService> | undefined } = { current: undefined }
  const channel = createCredentialChannel(() => backing.current)
  assert.equal(channel.available, false, '服务未就绪前 available 必须为 false')
  const before = await channel.write('BAZAAR_WORKBUDDY_LEXIANG_TOKEN', 'tok-1')
  assert.equal(before.ok, false)
  assert.ok(!before.ok)
  assert.equal(before.code, 'BAZAAR_CREDENTIALS_MISSING')

  // 宿主 credentials 服务稍后异步就绪
  backing.current = fakeService()
  assert.equal(channel.available, true, '就绪后 available 必须动态翻为 true')
  const after = await channel.write('BAZAAR_WORKBUDDY_LEXIANG_TOKEN', 'tok-1')
  assert.equal(after.ok, true)
  assert.equal(backing.current?.stored.get('BAZAAR_WORKBUDDY_LEXIANG_TOKEN'), 'tok-1')
})
