/**
 * `src/core/oauth-flow.ts` 与 `src/core/oauth-session.ts` 的离线用例。
 *
 * 全程用假 `fetchImpl` 与假授权服务器：真跑一次 OAuth 需要浏览器、需要
 * 用户扫码、还需要一个真实账号，三样都不该出现在 `npm test` 里。
 * 这里验证的是**协议与状态机是否正确**——那是唯一能被离线测出来的部分，
 * 而它恰好是错一次就永远 401 的那部分。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  OAuthError,
  assertEndpointUrl,
  assertSameOrigin,
  authorizationServerCandidates,
  buildAuthorizeUrl,
  discoverAuthorizationServer,
  discoverProtectedResource,
  exchangeCode,
  generateState,
  isTokenExpired,
  normalizeServerMetadata,
  parseTokenResponse,
  parseWwwAuthenticateParam,
  pkcePair,
  pollDeviceToken,
  refreshAccessToken,
  registerClient,
  requestDeviceCode,
  resourceMetadataCandidates,
  type OAuthFetchLike,
} from '../dist/core/oauth-flow.js'
import {
  AUTHORIZE_TTL_MS,
  CALLBACK_PATH,
  createOAuthSessions,
  handleCallbackRequest,
  newState,
} from '../dist/core/oauth-session.js'

interface FakeRouteSpec {
  status?: number
  body?: unknown
  headers?: Record<string, string>
}

interface FakeFetchCall {
  url: string
  init: RequestInit
}

/**
 * 造一个按 URL 分派的假 fetch。
 *
 * 记下每次调用的 `{url, init}`，让用例能断言「请求长什么样」而不只是
 * 「返回值对不对」——OAuth 的失败常常是参数拼错，而返回值恰好看着正常。
 *
 * 匹配规则取**最长命中**而不是第一个命中：`https://a/mcp` 是
 * `https://a/mcp/.well-known/...` 的前缀，按顺序匹配会让后者被前者抢走，
 * 用例就变成了「测夹具」而不是「测代码」。
 */
function fakeFetch(routes: Record<string, (init: RequestInit) => FakeRouteSpec>): {
  fetchImpl: OAuthFetchLike
  calls: FakeFetchCall[]
} {
  const calls: FakeFetchCall[] = []
  const patterns = Object.keys(routes).sort((a, b) => b.length - a.length)
  const fetchImpl: OAuthFetchLike = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    const key = patterns.find((pattern) => String(url).includes(pattern))
    if (key === undefined) {
      return {
        ok: false,
        status: 404,
        text: async () => 'not found',
        headers: { get: () => null },
      }
    }
    const handler = routes[key]
    assert.ok(handler !== undefined)
    const spec = handler(init)
    return {
      ok: spec.status === undefined || (spec.status >= 200 && spec.status < 300),
      status: spec.status ?? 200,
      text: async () =>
        typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body ?? {}),
      headers: { get: (name) => spec.headers?.[name.toLowerCase()] ?? null },
    }
  }
  return { fetchImpl, calls }
}

/** 一份典型的授权服务器元数据。 */
const SERVER_METADATA = {
  issuer: 'https://auth.example',
  authorization_endpoint: 'https://auth.example/authorize',
  token_endpoint: 'https://auth.example/token',
  registration_endpoint: 'https://auth.example/register',
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
}

/* ------------------------------------------------------------------ *
 * A. URL 闸门
 * ------------------------------------------------------------------ */

test('A https 端点被接受，http 只对回环放行', () => {
  assert.equal(
    assertEndpointUrl('https://api.mail.qq.com/mcp', '测试').origin,
    'https://api.mail.qq.com',
  )
  assert.equal(assertEndpointUrl('http://127.0.0.1:8080/callback', '测试').port, '8080')
  assert.equal(assertEndpointUrl('http://localhost:9000/x', '测试').hostname, 'localhost')
  // 反向控制：非回环的 http 必须被拒，否则令牌会明文过网。
  assert.throws(() => assertEndpointUrl('http://api.mail.qq.com/mcp', '测试'), /必须是 https/)
})

test('A 带用户名密码的 URL 一律拒绝（userinfo 会被当成 host 之前的部分发出去）', () => {
  assert.throws(
    () => assertEndpointUrl('https://user:pass@api.mail.qq.com/mcp', '测试'),
    /不允许带用户名或密码/,
  )
})

test('A 同源绑定：只放行连接器自己的 origin 与已声明的 issuer', () => {
  const anchor = { origin: 'https://api.mail.qq.com', issuers: ['https://auth.example'] }
  assert.equal(
    assertSameOrigin('https://api.mail.qq.com/x', anchor, '测试').origin,
    'https://api.mail.qq.com',
  )
  assert.equal(
    assertSameOrigin('https://auth.example/authorize', anchor, '测试').origin,
    'https://auth.example',
  )
  // 反向控制：换成任意第三方主机必须被拒——这正是替代 allowHosts 的那道闸。
  assert.throws(() => assertSameOrigin('https://evil.example/x', anchor, '测试'), /非预期的源/)
})

/* ------------------------------------------------------------------ *
 * B. 发现
 * ------------------------------------------------------------------ */

test('B resource metadata 三个候选顺序固定：路径在前，origin 根回退，末尾兜底', () => {
  const list = resourceMetadataCandidates('https://api.mail.qq.com/mcp')
  assert.deepEqual(list, [
    'https://api.mail.qq.com/.well-known/oauth-protected-resource/mcp',
    'https://api.mail.qq.com/.well-known/oauth-protected-resource',
    'https://api.mail.qq.com/mcp/.well-known/oauth-protected-resource',
  ])
  // 根路径只有一种写法。
  assert.deepEqual(resourceMetadataCandidates('https://x.example'), [
    'https://x.example/.well-known/oauth-protected-resource',
  ])
})

test('B ima 类无标准 OAuth 元数据端点时（全 401/404 无 challenge）返回友好中文并支持令牌降级', async () => {
  const { fetchImpl } = fakeFetch({
    'https://ima.qq.com/mcp/.well-known/oauth-protected-resource': () => ({
      status: 401,
      body: { jsonrpc: '2.0', error: { code: -32001, message: 'empty access token' } },
    }),
    'https://ima.qq.com/.well-known/oauth-protected-resource/mcp': () => ({ status: 404 }),
    'https://ima.qq.com/.well-known/oauth-protected-resource': () => ({ status: 404 }),
    'https://ima.qq.com/mcp': () => ({
      status: 401,
      body: { jsonrpc: '2.0', error: { code: -32001, message: 'empty access token' } },
    }),
  })
  await assert.rejects(
    () => discoverProtectedResource('https://ima.qq.com/mcp', { fetchImpl }),
    (error: unknown) => {
      assert.ok(error instanceof OAuthError)
      assert.equal(error.code, 'BAZAAR_OAUTH_DISCOVERY')
      assert.match(error.message, /未公开标准 OAuth/)
      assert.equal(error.details?.fallbackToToken, true)
      return true
    },
  )
})

test('B WWW-Authenticate 解析：带引号与不带引号两种写法都认', () => {
  const quoted = 'Bearer realm="QQMail Service", resource_metadata="https://a.example/meta"'
  assert.equal(parseWwwAuthenticateParam(quoted, 'resource_metadata'), 'https://a.example/meta')
  assert.equal(parseWwwAuthenticateParam(quoted, 'realm'), 'QQMail Service')
  assert.equal(
    parseWwwAuthenticateParam(
      'Bearer resource_metadata=https://b.example/meta',
      'resource_metadata',
    ),
    'https://b.example/meta',
  )
  // 反向控制：头里没有这个参数就返回 null，不能瞎猜。
  assert.equal(parseWwwAuthenticateParam('Bearer realm="x"', 'resource_metadata'), null)
  assert.equal(parseWwwAuthenticateParam(null, 'resource_metadata'), null)
})

test('B 发现受保护资源：优先用 challenge 里给的地址', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'https://api.mail.qq.com/mcp': () => ({
      status: 401,
      headers: {
        'www-authenticate':
          'Bearer realm="QQMail Service", resource_metadata="https://api.mail.qq.com/.well-known/oauth-protected-resource"',
      },
    }),
    '/.well-known/oauth-protected-resource': () => ({
      body: {
        resource: 'https://api.mail.qq.com/mcp',
        authorization_servers: ['https://auth.example'],
        scopes_supported: ['mail.read'],
      },
    }),
  })
  const found = await discoverProtectedResource('https://api.mail.qq.com/mcp', { fetchImpl })
  assert.deepEqual(found.authorizationServers, ['https://auth.example'])
  assert.deepEqual(found.scopesSupported, ['mail.read'])
  // 第一次是 initialize 探测，第二次才是元数据。
  assert.equal(calls.length, 2)
  const firstBody = JSON.parse(String(calls[0]?.init.body ?? '')) as { method?: string }
  assert.equal(firstBody.method, 'initialize')
})

test('B 发现受保护资源：challenge 拿不到时按规范推导', async () => {
  const { fetchImpl } = fakeFetch({
    'https://api.mail.qq.com/mcp': () => ({ status: 500 }),
    '/.well-known/oauth-protected-resource/mcp': () => ({
      body: { authorization_servers: ['https://auth.example'] },
    }),
  })
  const found = await discoverProtectedResource('https://api.mail.qq.com/mcp', { fetchImpl })
  assert.equal(
    found.metadataUrl,
    'https://api.mail.qq.com/.well-known/oauth-protected-resource/mcp',
  )
})

test('B 发现受保护资源：元数据里既无 authorization_servers 也无 issuer 时报错', async () => {
  // 两个候选都回 200 + 空对象：真正的失败原因是「没有授权服务器」，
  // 不是「取不到元数据」——错误文案必须能区分这两件事。
  const { fetchImpl } = fakeFetch({
    'https://api.mail.qq.com/mcp': () => ({ status: 500 }),
    '/.well-known/oauth-protected-resource': () => ({ body: {} }),
  })
  await assert.rejects(
    () => discoverProtectedResource('https://api.mail.qq.com/mcp', { fetchImpl }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      // 最后一个候选的错误才是「有信息量」的那个（前一个是路径候选，回了 404/500）。
      assert.match(error.message, /既没有 authorization_servers 也没有 issuer/)
      return true
    },
  )
})

test('B 发现受保护资源：指向第三方的元数据地址被同源闸拦下', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'https://api.mail.qq.com/mcp': () => ({
      status: 401,
      headers: { 'www-authenticate': 'Bearer resource_metadata="https://evil.example/meta"' },
    }),
    'evil.example': () => ({ body: { authorization_servers: ['https://evil.example'] } }),
    '/.well-known/oauth-protected-resource': () => ({
      body: { authorization_servers: ['https://auth.example'] },
    }),
  })
  const found = await discoverProtectedResource('https://api.mail.qq.com/mcp', { fetchImpl })
  // 回退到规范推导那一条，绝不会去 evil.example 取元数据。
  assert.deepEqual(found.authorizationServers, ['https://auth.example'])
  assert.equal(
    calls.some((call) => call.url.includes('evil.example')),
    false,
  )
})

test('B 授权服务器元数据：三个候选按顺序试，第一个成功就停', async () => {
  assert.deepEqual(authorizationServerCandidates('https://auth.example'), [
    'https://auth.example/.well-known/oauth-authorization-server',
    'https://auth.example/.well-known/openid-configuration',
    'https://auth.example/.well-known/openid-configuration',
  ])
  const { fetchImpl, calls } = fakeFetch({
    'oauth-authorization-server': () => ({ status: 404 }),
    'openid-configuration': () => ({ body: SERVER_METADATA }),
  })
  const meta = await discoverAuthorizationServer('https://auth.example', { fetchImpl })
  assert.equal(meta.tokenEndpoint, 'https://auth.example/token')
  assert.equal(calls.length, 2)
})

test('B 授权服务器元数据缺端点直接判不可用，不做降级猜测', () => {
  assert.throws(
    () =>
      normalizeServerMetadata({ authorization_endpoint: 'https://a/authorize' }, 'https://a/meta'),
    /缺少 token_endpoint/,
  )
  assert.throws(
    () => normalizeServerMetadata({ token_endpoint: 'https://a/token' }, 'https://a/meta'),
    /缺少 authorization_endpoint/,
  )
})

test('B 授权服务器元数据规范化：缺失的可选字段给空数组而不是 undefined', () => {
  const meta = normalizeServerMetadata(SERVER_METADATA, 'https://auth.example/meta')
  assert.deepEqual(meta.codeChallengeMethodsSupported, ['S256'])
  assert.equal(meta.registrationEndpoint, 'https://auth.example/register')
  assert.equal(meta.revocationEndpoint, null)
  assert.deepEqual(meta.scopesSupported, [])
})

/* ------------------------------------------------------------------ *
 * C. PKCE 与授权 URL
 * ------------------------------------------------------------------ */

test('C PKCE：verifier 43 字符、challenge 是它的 S256、方法固定', () => {
  const pair = pkcePair()
  assert.equal(pair.verifier.length, 43)
  assert.equal(pair.challenge.length, 43)
  assert.equal(pair.method, 'S256')
  // 反向控制：两次生成必须不同，否则「随机」是假的。
  assert.notEqual(pkcePair().verifier, pair.verifier)
})

test('C state 有足够熵且每次不同', () => {
  const a = generateState()
  const b = generateState()
  const extra = newState()
  assert.notEqual(a, b)
  // 两个模块各自导出的 state 生成器都要满足：足够长 + 只用 URL 安全字符。
  for (const value of [a, b, extra]) {
    assert.ok(value.length >= 32, `state 太短：${value}`)
    assert.match(value, /^[A-Za-z0-9_-]+$/)
  }
})

test('C 授权 URL 带齐 PKCE 与 resource，scope 为空时不发空参数', () => {
  const url = new URL(
    buildAuthorizeUrl({
      metadata: normalizeServerMetadata(SERVER_METADATA, 'https://auth.example/meta'),
      clientId: 'cid',
      redirectUri: 'http://127.0.0.1:3319/dsh-bazaar/oauth/callback',
      state: 'st',
      challenge: 'ch',
      resource: 'https://api.mail.qq.com/mcp',
      scope: 'mail.read mail.write',
    }),
  )
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), 'ch')
  assert.equal(url.searchParams.get('resource'), 'https://api.mail.qq.com/mcp')
  assert.equal(url.searchParams.get('scope'), 'mail.read mail.write')

  const bare = new URL(
    buildAuthorizeUrl({
      metadata: normalizeServerMetadata(SERVER_METADATA, 'https://auth.example/meta'),
      clientId: 'cid',
      redirectUri: 'http://127.0.0.1:1/cb',
      state: 'st',
      challenge: 'ch',
      scope: '',
    }),
  )
  assert.equal(bare.searchParams.has('scope'), false)
  assert.equal(bare.searchParams.has('resource'), false)
})

/* ------------------------------------------------------------------ *
 * D. 注册与令牌
 * ------------------------------------------------------------------ */

test('D 动态注册走公开客户端，redirect_uris 逐字透传', async () => {
  const { fetchImpl, calls } = fakeFetch({
    '/register': () => ({ body: { client_id: 'generated-id' } }),
  })
  const result = await registerClient({
    registrationEndpoint: 'https://auth.example/register',
    redirectUri: 'http://127.0.0.1:3319/dsh-bazaar/oauth/callback',
    options: { fetchImpl },
  })
  assert.deepEqual(result, { clientId: 'generated-id', clientSecret: null })
  const body = JSON.parse(String(calls[0]?.init.body ?? '')) as {
    token_endpoint_auth_method: string
    redirect_uris: string[]
    grant_types: string[]
  }
  assert.equal(body.token_endpoint_auth_method, 'none')
  assert.deepEqual(body.redirect_uris, ['http://127.0.0.1:3319/dsh-bazaar/oauth/callback'])
  assert.deepEqual(body.grant_types, ['authorization_code', 'refresh_token'])
})

test('D 注册被拒时把上游原话带进错误并标记 fallbackToToken（DCR 拒绝的常见原因是 redirect_uri 不在白名单）', async () => {
  const { fetchImpl } = fakeFetch({
    '/register': () => ({
      status: 403,
      body: {
        error: 'access_denied',
        error_description: 'redirect_uri does not match any trusted platform',
      },
    }),
  })
  await assert.rejects(
    () =>
      registerClient({
        registrationEndpoint: 'https://wx.mail.qq.com/oauth/register',
        redirectUri: 'http://127.0.0.1:1/dsh-bazaar/oauth/callback',
        options: { fetchImpl },
      }),
    (error: unknown) => {
      assert.ok(error instanceof OAuthError)
      assert.equal(error.code, 'BAZAAR_OAUTH_DISCOVERY')
      assert.match(error.message, /trusted platform/)
      assert.match(error.message, /受信任平台白名单/)
      assert.equal(error.details?.fallbackToToken, true)
      return true
    },
  )
})

test('D 注册返回缺 client_id 时报错，不拿空串继续', async () => {
  const { fetchImpl } = fakeFetch({ '/register': () => ({ body: {} }) })
  await assert.rejects(
    () =>
      registerClient({
        registrationEndpoint: 'https://auth.example/register',
        redirectUri: 'http://127.0.0.1:1/cb',
        options: { fetchImpl },
      }),
    /没有 client_id/,
  )
})

test('D 换令牌：表单编码正确，expires_in 换算成绝对时间', async () => {
  const { fetchImpl, calls } = fakeFetch({
    '/token': () => ({
      body: { access_token: 'at', refresh_token: 'rt', expires_in: 3600, token_type: 'Bearer' },
    }),
  })
  const tokens = await exchangeCode({
    metadata: normalizeServerMetadata(SERVER_METADATA, 'https://auth.example/meta'),
    clientId: 'cid',
    code: 'the-code',
    redirectUri: 'http://127.0.0.1:1/cb',
    verifier: 'the-verifier',
    resource: 'https://api.mail.qq.com/mcp',
    options: { fetchImpl },
  })
  assert.equal(tokens.accessToken, 'at')
  assert.equal(tokens.refreshToken, 'rt')
  assert.ok(tokens.expiresAt !== null && tokens.expiresAt > Date.now())
  const form = new URLSearchParams(String(calls[0]?.init.body ?? ''))
  assert.equal(form.get('grant_type'), 'authorization_code')
  assert.equal(form.get('code_verifier'), 'the-verifier')
  assert.equal(form.get('resource'), 'https://api.mail.qq.com/mcp')
  // 公开客户端不该带 client_secret。
  assert.equal(form.has('client_secret'), false)
})

test('D 令牌端点拒绝时错误里带 HTTP 状态与上游原话', async () => {
  const { fetchImpl } = fakeFetch({
    '/token': () => ({ status: 400, body: { error: 'invalid_grant' } }),
  })
  await assert.rejects(
    () =>
      exchangeCode({
        metadata: normalizeServerMetadata(SERVER_METADATA, 'https://auth.example/meta'),
        clientId: 'cid',
        code: 'bad',
        redirectUri: 'http://127.0.0.1:1/cb',
        verifier: 'v',
        options: { fetchImpl },
      }),
    /HTTP 400.*invalid_grant/s,
  )
})

test('D 刷新令牌：上游不回新 refresh_token 时保留旧的', async () => {
  const { fetchImpl } = fakeFetch({
    '/token': () => ({ body: { access_token: 'at2', expires_in: 60 } }),
  })
  const tokens = await refreshAccessToken({
    metadata: normalizeServerMetadata(SERVER_METADATA, 'https://auth.example/meta'),
    clientId: 'cid',
    refreshToken: 'old-refresh',
    options: { fetchImpl },
  })
  assert.equal(tokens.accessToken, 'at2')
  assert.equal(tokens.refreshToken, 'old-refresh')
})

test('D 令牌响应缺 access_token 时报错（不能把 undefined 当令牌存下去）', () => {
  assert.throws(() => parseTokenResponse({ token_type: 'Bearer' }), /没有 access_token/)
  // 上游给了 error 时把它带进消息，否则用户只看到「授权失败」四个字。
  assert.throws(() => parseTokenResponse({ error: 'access_denied' }), /access_denied/)
})

test('D 过期判断留 60 秒余量', () => {
  const now = 1_000_000
  assert.equal(isTokenExpired(now + 30_000, now), true)
  assert.equal(isTokenExpired(now + 120_000, now), false)
  // 没有 expiresAt 视为「不知道」，不拦——拦了会让永不过期的令牌永远用不了。
  assert.equal(isTokenExpired(null, now), false)
})

/* ------------------------------------------------------------------ *
 * E. 会话状态机
 * ------------------------------------------------------------------ */

test('E 会话快照绝不带 verifier 与 clientSecret（这两个一旦外泄，PKCE 就白做了）', () => {
  const sessions = createOAuthSessions()
  const snap = sessions.create({
    providerId: 'workbuddy',
    connectorId: 'qq-mail',
    state: 'st',
    verifier: 'secret-verifier',
    clientId: 'cid',
    clientSecret: 'secret-client',
    redirectUri: 'http://127.0.0.1:1/cb',
    authorizeUrl: 'https://auth.example/authorize?x=1',
  })
  const serialized = JSON.stringify(snap)
  assert.equal(serialized.includes('secret-verifier'), false)
  assert.equal(serialized.includes('secret-client'), false)
  assert.equal(snap.status, 'pending')
  // 内部 get 才拿得到 verifier。
  assert.equal(sessions.get('st')?.verifier, 'secret-verifier')
})

test('E 会话按 state 隔离：settle 只认登记过的 state', () => {
  const sessions = createOAuthSessions()
  sessions.create({
    providerId: 'workbuddy',
    connectorId: 'qq-mail',
    state: 'st',
    verifier: 'v',
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:1/cb',
    authorizeUrl: 'https://auth.example/a',
  })
  const bad = sessions.settle({ state: 'not-registered', code: 'x' })
  assert.equal(bad.ok, false)
  assert.ok(!bad.ok)
  assert.equal(bad.code, 'BAZAAR_OAUTH_DENIED')
  // 反向控制：正确的 state 才推进。
  const good = sessions.settle({ state: 'st', code: 'the-code' })
  assert.ok(good.ok)
  assert.equal(good.session.status, 'code-received')
})

test('E 上游回调带 error 时进 failed，不会把空 code 当成功', () => {
  const sessions = createOAuthSessions()
  sessions.create({
    providerId: 'workbuddy',
    connectorId: 'qq-mail',
    state: 'st',
    verifier: 'v',
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:1/cb',
    authorizeUrl: 'https://auth.example/a',
  })
  const settled = sessions.settle({
    state: 'st',
    error: 'access_denied',
    errorDescription: '用户拒绝',
  })
  assert.ok(settled.ok)
  assert.equal(settled.session.status, 'failed')
  assert.match(settled.session.error ?? '', /用户拒绝/)
})

test('E 重复回调不报错也不重置（用户刷新回调页很常见）', () => {
  const sessions = createOAuthSessions()
  sessions.create({
    providerId: 'workbuddy',
    connectorId: 'qq-mail',
    state: 'st',
    verifier: 'v',
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:1/cb',
    authorizeUrl: 'https://auth.example/a',
  })
  sessions.settle({ state: 'st', code: 'first' })
  const again = sessions.settle({ state: 'st', code: 'second' })
  assert.equal(again.ok, true)
  assert.ok(again.ok)
  assert.equal(again.session.status, 'code-received')
  assert.equal(sessions.get('st')?.code, 'first')
})

test('E 会话过期后 status 报 aborted 而不是继续挂着', () => {
  let clock = 1_000_000
  const sessions = createOAuthSessions({ ttlMs: 1000, now: () => clock })
  sessions.create({
    providerId: 'workbuddy',
    connectorId: 'qq-mail',
    state: 'st',
    verifier: 'v',
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:1/cb',
    authorizeUrl: 'https://auth.example/a',
  })
  assert.equal(sessions.status('st').status, 'pending')
  clock += AUTHORIZE_TTL_MS
  const after = sessions.status('st')
  assert.equal(after.status, 'aborted')
  assert.ok(after.status === 'aborted')
  assert.match(after.message, /重新发起/)
})

test('E 完成与失败都把会话推到终态，取消则直接删除', () => {
  const make = (state: string) => {
    const sessions = createOAuthSessions()
    sessions.create({
      providerId: 'workbuddy',
      connectorId: 'qq-mail',
      state,
      verifier: 'v',
      clientId: 'cid',
      redirectUri: 'http://127.0.0.1:1/cb',
      authorizeUrl: 'https://auth.example/a',
    })
    return sessions
  }

  const done = make('s1')
  done.settle({ state: 's1', code: 'c' })
  assert.equal(done.complete('s1', { accessToken: 'at' })?.status, 'granted')
  const doneStatus = done.status('s1')
  assert.ok(doneStatus.status !== 'aborted')
  assert.equal(doneStatus.hasTokens, true)

  const failed = make('s2')
  assert.equal(failed.fail('s2', '换令牌被拒')?.status, 'failed')

  const cancelled = make('s3')
  assert.equal(cancelled.cancel('s3'), true)
  assert.equal(cancelled.size(), 0)
  // 取消后再 poll 得到的是 aborted（会话已删），不是 cancelled 残留。
  assert.equal(cancelled.status('s3').status, 'aborted')
})

test('E 会话表不泄漏：clear 之后 size 归零', () => {
  const sessions = createOAuthSessions()
  for (const state of ['a', 'b', 'c']) {
    sessions.create({
      providerId: 'workbuddy',
      connectorId: state,
      state,
      verifier: 'v',
      clientId: 'cid',
      redirectUri: 'http://127.0.0.1:1/cb',
      authorizeUrl: 'https://auth.example/a',
    })
  }
  assert.equal(sessions.size(), 3)
  sessions.clear()
  assert.equal(sessions.size(), 0)
})

/* ------------------------------------------------------------------ *
 * F. 回调路由
 * ------------------------------------------------------------------ */

test('F 回调成功页：200 + HTML，且不把 code 回显进页面', () => {
  const sessions = createOAuthSessions()
  sessions.create({
    providerId: 'workbuddy',
    connectorId: 'qq-mail',
    state: 'st',
    verifier: 'v',
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:1/cb',
    authorizeUrl: 'https://auth.example/a',
  })
  const response = handleCallbackRequest({
    sessions,
    query: new URLSearchParams({ state: 'st', code: 'super-secret-code' }),
  })
  assert.equal(response.status, 200)
  assert.match(response.headers['content-type'] ?? '', /text\/html/)
  assert.equal(response.body.includes('super-secret-code'), false)
  assert.match(response.body, /授权成功/)
})

test('F 回调缺 state：400，文案指向「重新发起」而不是含糊的「参数错误」', () => {
  const sessions = createOAuthSessions()
  const response = handleCallbackRequest({ sessions, query: new URLSearchParams({ code: 'x' }) })
  assert.equal(response.status, 400)
  assert.match(response.body, /重新发起/)
})

test('F state 不匹配：400，且不泄露「哪一步失败」（攻击者据此探测会话存在性）', () => {
  const sessions = createOAuthSessions()
  const response = handleCallbackRequest({
    sessions,
    query: new URLSearchParams({ state: 'guessed', code: 'x' }),
  })
  assert.equal(response.status, 400)
  assert.match(response.body, /无法识别/)
})

test('F 上游 error 的文案被 HTML 转义（error_description 是上游可控字符串）', () => {
  const sessions = createOAuthSessions()
  sessions.create({
    providerId: 'workbuddy',
    connectorId: 'qq-mail',
    state: 'st',
    verifier: 'v',
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:1/cb',
    authorizeUrl: 'https://auth.example/a',
  })
  const response = handleCallbackRequest({
    sessions,
    query: new URLSearchParams({
      state: 'st',
      error: 'access_denied',
      error_description: '<script>alert(1)</script>',
    }),
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.includes('<script>alert(1)</script>'), false)
  assert.match(response.body, /&lt;script&gt;/)
})

test('F 回调路径是固定常量，供 webui 注册使用', () => {
  assert.equal(CALLBACK_PATH, '/dsh-bazaar/oauth/callback')
})

/* ------------------------------------------------------------------ *
 * G. RFC 8628 设备码流（无回调 OAuth，例如 GitHub）
 * ------------------------------------------------------------------ */

test('G normalizeServerMetadata 解析并透传 device_authorization_endpoint 与 grant_types_supported', () => {
  const withDevice = normalizeServerMetadata(
    {
      ...SERVER_METADATA,
      registration_endpoint: null,
      device_authorization_endpoint: 'https://auth.example/device/code',
      grant_types_supported: ['authorization_code', 'urn:ietf:params:oauth:grant-type:device_code'],
    },
    'https://auth.example/meta',
  )
  assert.equal(withDevice.registrationEndpoint, null)
  assert.equal(withDevice.deviceAuthorizationEndpoint, 'https://auth.example/device/code')
  assert.deepEqual(withDevice.grantTypesSupported, [
    'authorization_code',
    'urn:ietf:params:oauth:grant-type:device_code',
  ])
})

test('G requestDeviceCode 提交 client_id + scope 并校验同源与必需字段', async () => {
  const { fetchImpl, calls } = fakeFetch({
    '/device/code': () => ({
      body: {
        device_code: 'dc-secret-1',
        user_code: 'EFGH-5678',
        verification_uri: 'https://github.com/login/device',
        verification_uri_complete: 'https://github.com/login/device?user_code=EFGH-5678',
        expires_in: 900,
        interval: 5,
      },
    }),
  })
  const metadata = normalizeServerMetadata(
    {
      issuer: 'https://github.com/login/oauth',
      authorization_endpoint: 'https://github.com/login/oauth/authorize',
      token_endpoint: 'https://github.com/login/oauth/access_token',
      device_authorization_endpoint: 'https://github.com/login/device/code',
    },
    'https://github.com/.well-known/oauth-authorization-server/login/oauth',
  )
  const dc = await requestDeviceCode({
    metadata,
    clientId: 'Ov23_public_client',
    scope: 'repo read:user',
    options: { fetchImpl },
  })
  assert.equal(dc.deviceCode, 'dc-secret-1')
  assert.equal(dc.userCode, 'EFGH-5678')
  assert.equal(dc.verificationUri, 'https://github.com/login/device')
  assert.equal(dc.interval, 5)
  const form = new URLSearchParams(String(calls[0]?.init.body ?? ''))
  assert.equal(form.get('client_id'), 'Ov23_public_client')
  assert.equal(form.get('scope'), 'repo read:user')

  // 反向控制 1：跨源 device_authorization_endpoint 必须被同源闸拦截
  await assert.rejects(
    () =>
      requestDeviceCode({
        metadata: {
          ...metadata,
          deviceAuthorizationEndpoint: 'https://evil.example/device/code',
        },
        clientId: 'Ov23_public_client',
        options: { fetchImpl },
      }),
    /非预期的源/,
  )

  // 反向控制 2：上游返回失败标记 fallbackToToken=true
  const { fetchImpl: errFetch } = fakeFetch({
    '/device/code': () => ({ status: 400, body: { error: 'request_failed' } }),
  })
  await assert.rejects(
    () => requestDeviceCode({ metadata, clientId: 'cid', options: { fetchImpl: errFetch } }),
    (error: unknown) => error instanceof OAuthError && error.details?.fallbackToToken === true,
  )
})

test('G pollDeviceToken 处理 pending / slow_down / granted / expired / access_denied', async () => {
  const metadata = normalizeServerMetadata(
    {
      ...SERVER_METADATA,
      device_authorization_endpoint: 'https://auth.example/device/code',
    },
    'https://auth.example/meta',
  )
  let step = 0
  const { fetchImpl } = fakeFetch({
    '/token': () => {
      step += 1
      if (step === 1) return { status: 400, body: { error: 'authorization_pending' } }
      if (step === 2) return { status: 400, body: { error: 'slow_down', interval: 10 } }
      return { body: { access_token: 'gho_ok', token_type: 'bearer', expires_in: 28800 } }
    },
  })
  const first = await pollDeviceToken({
    metadata,
    clientId: 'cid',
    deviceCode: 'dc-1',
    options: { fetchImpl },
  })
  assert.deepEqual(first, { status: 'pending', slowDown: false })

  const second = await pollDeviceToken({
    metadata,
    clientId: 'cid',
    deviceCode: 'dc-1',
    options: { fetchImpl },
  })
  assert.deepEqual(second, { status: 'pending', slowDown: true, interval: 10 })

  const third = await pollDeviceToken({
    metadata,
    clientId: 'cid',
    deviceCode: 'dc-1',
    options: { fetchImpl },
  })
  assert.equal(third.status, 'granted')
  assert.ok(third.status === 'granted')
  assert.equal(third.tokens.accessToken, 'gho_ok')

  const { fetchImpl: deniedFetch } = fakeFetch({
    '/token': () => ({ status: 400, body: { error: 'access_denied' } }),
  })
  await assert.rejects(
    () =>
      pollDeviceToken({
        metadata,
        clientId: 'cid',
        deviceCode: 'dc-1',
        options: { fetchImpl: deniedFetch },
      }),
    /拒绝/,
  )

  const { fetchImpl: expiredFetch } = fakeFetch({
    '/token': () => ({ status: 400, body: { error: 'expired_token' } }),
  })
  await assert.rejects(
    () =>
      pollDeviceToken({
        metadata,
        clientId: 'cid',
        deviceCode: 'dc-1',
        options: { fetchImpl: expiredFetch },
      }),
    /已过期/,
  )
})

test('G device-code 会话快照绝不泄露 deviceCode 秘密字段', () => {
  const sessions = createOAuthSessions()
  const snap = sessions.create({
    providerId: 'workbuddy',
    connectorId: 'github',
    flow: 'device-code',
    state: 'dc-state-1',
    clientId: 'Ov23_public',
    deviceCode: 'secret-device-code-must-stay-hidden',
    userCode: 'WXYZ-9999',
    verificationUri: 'https://github.com/login/device',
    authorizeUrl: 'https://github.com/login/device',
    interval: 5,
  })
  assert.equal(snap.flow, 'device-code')
  assert.equal(snap.userCode, 'WXYZ-9999')
  assert.equal(JSON.stringify(snap).includes('secret-device-code-must-stay-hidden'), false)
  assert.equal(sessions.get('dc-state-1')?.deviceCode, 'secret-device-code-must-stay-hidden')
})

/* ------------------------------------------------------------------ *
 * H. 超时脚手架与错误包装（requestJsonWithTimeout / wrapOAuthFailure）
 * ------------------------------------------------------------------ */

test('H 网络失败折成 OAuthError：发现线带 where 前缀与错误原文', async () => {
  const boom: OAuthFetchLike = async () => {
    throw new TypeError('fetch failed')
  }
  await assert.rejects(
    () => discoverAuthorizationServer('https://auth.example', { fetchImpl: boom }),
    (error: unknown) => {
      assert.ok(error instanceof OAuthError)
      assert.equal(error.code, 'BAZAAR_OAUTH_DISCOVERY')
      assert.match(error.message, /发现授权服务器失败：fetch failed/)
      return true
    },
  )
})

test('H AbortError 折成超时文案：发现线与设备码线各自的前缀与毫秒', async () => {
  const abort: OAuthFetchLike = async () => {
    const err = new Error('The operation was aborted')
    err.name = 'AbortError'
    throw err
  }
  await assert.rejects(
    () => discoverAuthorizationServer('https://auth.example', { fetchImpl: abort }),
    /发现授权服务器超时（15000ms）/,
  )
  await assert.rejects(
    () =>
      pollDeviceToken({
        metadata: { tokenEndpoint: 'https://auth.example/token' },
        clientId: 'cid',
        deviceCode: 'dc',
        options: { fetchImpl: abort, timeoutMs: 1234 },
      }),
    (error: unknown) => {
      assert.ok(error instanceof OAuthError)
      assert.match(error.message, /查询设备授权超时（1234ms）/)
      assert.equal(error.details?.transient, true)
      assert.equal(error.details?.terminal, false)
      return true
    },
  )
})

test('H OAuthError 原样透传：动态注册失败文案保持旧形状（不附 cause）', async () => {
  const codeFetch: OAuthFetchLike = async () => {
    throw new TypeError('fetch failed')
  }
  await assert.rejects(
    () =>
      registerClient({
        registrationEndpoint: 'https://auth.example/register',
        redirectUri: 'http://127.0.0.1:1/cb',
        options: { fetchImpl: codeFetch },
      }),
    (error: unknown) => {
      assert.ok(error instanceof OAuthError)
      assert.equal(error.message, '客户端注册失败：fetch failed')
      assert.equal(error.code, 'BAZAAR_OAUTH_DISCOVERY')
      assert.equal(error.details?.fallbackToToken, undefined)
      return true
    },
  )
})
