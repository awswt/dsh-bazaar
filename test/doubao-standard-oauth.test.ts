import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createOAuthSessions } from '../dist/core/oauth-session.js'
import { beginStandardOAuth, pollStandardOAuth } from '../dist/providers/doubao/standard-oauth.js'

const RESOURCE = 'https://mcp.example.com/mcp'
const ISSUER = 'https://auth.example.com'
const PRM = 'https://mcp.example.com/.well-known/oauth-protected-resource'
const AS_METADATA = 'https://auth.example.com/.well-known/oauth-authorization-server'

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function fakeFetch(calls: string[]): typeof globalThis.fetch {
  return async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push(url)
    if (url === RESOURCE) {
      return new Response('', {
        status: 401,
        headers: {
          'www-authenticate': `Bearer resource_metadata="${PRM}"`,
        },
      })
    }
    if (url === PRM) {
      return json({
        resource: RESOURCE,
        authorization_servers: [ISSUER],
        scopes_supported: ['read', 'write'],
      })
    }
    if (url === AS_METADATA) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: ISSUER + '/authorize',
        token_endpoint: ISSUER + '/token',
        registration_endpoint: ISSUER + '/register',
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      })
    }
    if (url === ISSUER + '/register') {
      return json({ client_id: 'client-1', token_endpoint_auth_method: 'none' }, 201)
    }
    if (url === ISSUER + '/token') {
      return json({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        token_type: 'Bearer',
        expires_in: 3600,
      })
    }
    return json({ error: 'not_found', error_description: url }, 404)
  }
}

test('标准 MCP OAuth：发现 PRM/DCR、生成 PKCE，授权码换取 token', async () => {
  const calls: string[] = []
  const sessions = createOAuthSessions()
  const deps = {
    providerId: 'doubao',
    oauthSessions: sessions,
    redirectUri: 'https://host.example/dsh-bazaar/oauth/callback',
    fetchImpl: fakeFetch(calls),
  }
  const started = await beginStandardOAuth(
    { id: 'mcp-one', displayName: '标准 MCP', url: RESOURCE },
    deps,
  )
  assert.equal(started.ok, true, started.ok === false ? started.message : '')
  if (started.ok !== true) return
  const authorize = new URL(started.authorizeUrl)
  assert.equal(authorize.origin, ISSUER)
  assert.equal(authorize.searchParams.get('client_id'), 'client-1')
  assert.equal(authorize.searchParams.get('response_type'), 'code')
  assert.equal(authorize.searchParams.get('redirect_uri'), deps.redirectUri)
  assert.equal(authorize.searchParams.get('resource'), RESOURCE)
  assert.equal(authorize.searchParams.get('scope'), 'read write')
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256')
  assert.notEqual(authorize.searchParams.get('code_challenge'), null)
  assert.notEqual(authorize.searchParams.get('state'), null)
  assert.equal(sessions.get(started.sessionId)?.status, 'pending')

  const pending = await pollStandardOAuth(started.sessionId, deps)
  assert.equal(pending.done, false)
  if (pending.done === false) assert.equal(pending.state, 'pending')

  const settled = sessions.settle({ state: started.sessionId, code: 'code-1' })
  assert.equal(settled.ok, true)
  const exchanged = await pollStandardOAuth(started.sessionId, deps)
  assert.equal(exchanged.done, true)
  assert.equal(
    exchanged.success,
    true,
    exchanged.done === true && exchanged.success === false ? exchanged.message : '',
  )
  if (exchanged.done === true && exchanged.success === true) {
    assert.equal(exchanged.tokens.accessToken, 'access-1')
    assert.equal(exchanged.tokens.refreshToken, 'refresh-1')
  }
  assert.ok(calls.includes(ISSUER + '/token'))
})

test('标准 MCP OAuth：没有 DCR 时明确失败并给出手动令牌退路', async () => {
  const sessions = createOAuthSessions()
  const deps = {
    providerId: 'doubao',
    oauthSessions: sessions,
    redirectUri: 'https://host.example/dsh-bazaar/oauth/callback',
    fetchImpl: async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === RESOURCE) {
        return new Response('', {
          status: 401,
          headers: { 'www-authenticate': `Bearer resource_metadata="${PRM}"` },
        })
      }
      if (url === PRM) {
        return json({ resource: RESOURCE, authorization_servers: [ISSUER], scopes_supported: [] })
      }
      if (url === AS_METADATA) {
        return json({
          issuer: ISSUER,
          authorization_endpoint: ISSUER + '/authorize',
          token_endpoint: ISSUER + '/token',
          code_challenge_methods_supported: ['S256'],
        })
      }
      return json({}, 404)
    },
  }
  const started = await beginStandardOAuth(
    { id: 'no-dcr', displayName: '无 DCR', url: RESOURCE },
    deps,
  )
  assert.equal(started.ok, false)
  if (started.ok === false) {
    assert.equal(started.fallbackToToken, true)
    assert.match(started.message, /动态客户端注册/)
  }
})
