/**
 * 组 4.1–4.3 连接器 provider 化测试矩阵。
 *
 * 行为面（来自 connector-market/spec.md）：
 *   A 列表按 provider 分组 + 状态与关键词同时筛选（AND）
 *   B 详情双键定位（providerId + id），不返回明文密钥
 *   C 动作集收敛：list/state/authorize/poll/cancel/copy-config/remove，其余不支持
 *   D OAuth 三段式：authorize 单飞 → poll 即时持久化 → cancel 终态
 *   E copy-config 只产文本（written:false/reloaded:false），不写宿主配置
 *   F remove 只删本 provider store 里的记录
 *   G store 落到 providers/<providerId>/connectors.json
 *
 * 每个行为面都给 正常 / 边界 / 异常 三类用例，断言字段级而非流程通过。
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import {
  createConnectorStore,
  type ConnectorCatalogViewItem,
  type ConnectorStoreCredentialsLike,
  type ConnectorStoreProvisionerLike,
  type ResolvedConnectorTarget,
} from '../dist/providers/workbuddy/connector-store.js'
import { tempDirSync } from './temp.ts'

const CATALOG: ConnectorCatalogViewItem[] = [
  {
    id: 'github',
    name: 'GitHub',
    displayName: 'GitHub 连接器',
    vendor: 'GitHub',
    summary: '代码托管',
    category: 'dev',
    tags: ['git', 'code'],
    auth: { mode: 'oauth2-pkce' },
  },
  {
    id: 'slack',
    name: 'Slack',
    displayName: 'Slack 连接器',
    vendor: 'Slack',
    summary: '团队消息',
    category: 'comm',
    tags: ['chat'],
    auth: { mode: 'token' },
  },
  {
    id: 'notion',
    name: 'Notion',
    displayName: 'Notion 连接器',
    vendor: 'Notion',
    summary: '知识库',
    category: 'docs',
    tags: ['wiki'],
    auth: { mode: 'token' },
  },
]

function makeStore() {
  const dir = tempDirSync('bz-connstore-')
  return {
    dir,
    store: createConnectorStore({
      dataDir: dir,
      connectorViews: async () => ({ items: CATALOG, total: CATALOG.length }),
      readCatalog: async () => ({ categories: ['dev', 'comm', 'docs'] }),
    }),
  }
}

function makeFakeProvisioner(): ConnectorStoreProvisionerLike {
  return {
    connect: async () => ({ ok: true, applied: true, persisted: true, created: true }),
    disconnect: async () => ({ ok: true, applied: true, persisted: true, removed: true }),
    setDisabled: async () => ({ ok: true, applied: true }),
  }
}

function makeFakeCredentials(
  writtenCredentials: Map<string, unknown>,
): ConnectorStoreCredentialsLike {
  return {
    write: async (ref, val) => {
      if (val === null) writtenCredentials.delete(ref)
      else writtenCredentials.set(ref, val)
      return { ok: true, ref, removed: val === null }
    },
    describe: async (ref) => ({
      configured: writtenCredentials.has(ref),
      source: 'file',
      writable: true,
    }),
    read: async (ref) => {
      const val = writtenCredentials.get(ref)
      return typeof val === 'string' ? val : undefined
    },
  }
}

// A —— 列表分组与 AND 筛选
test('A 正常：list 返回全部连接器并带分类，落点按 provider 目录', async () => {
  const { store } = makeStore()
  const result = await store.listConnectorsFor('workbuddy')
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.total, 3)
  assert.deepEqual(result.categories, ['dev', 'comm', 'docs'])
  assert.ok(
    store
      .storePathFor('workbuddy')
      .includes(path.join('providers', 'workbuddy', 'connectors.json')),
  )
  assert.ok(result.items.every((item) => !('token' in item) && !('credentials' in item)))
})

test('A 边界：query 与 status 同时生效（AND），只命中交集', async () => {
  const { store } = makeStore()
  await store.connectorActionFor('workbuddy', 'authorize', {
    id: 'github',
    authorizeUrl: 'https://example.test/auth',
  })
  const result = await store.listConnectorsFor('workbuddy', { query: 'git', status: 'connected' })
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  // github 命中 query，但尚未 poll 成功 → connected 为 false，交集为空。
  assert.equal(result.items.length, 0)
})

test('A 异常：非法 providerId 被白名单拒绝', async () => {
  const { store } = makeStore()
  const result = await store.listConnectorsFor('../evil')
  assert.equal(result.ok, false)
  assert.ok(!result.ok)
  assert.ok(result.code.startsWith('BAZAAR_'))
})

// B —— 详情双键定位
test('B 正常：详情按 id 定位，字段齐全且无明文密钥', async () => {
  const { store } = makeStore()
  const result = await store.getConnectorFor('workbuddy', 'github')
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.item.id, 'github')
  assert.equal(result.item.transport, 'oauth2-pkce')
  assert.equal('token' in result.item, false)
  assert.equal('headers' in result.item, false)
})

test('B 边界：id 用 name 也能命中', async () => {
  const { store } = makeStore()
  const result = await store.getConnectorFor('workbuddy', 'GitHub')
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.item.id, 'github')
})

test('B 异常：不存在的 id 返回 BAZAAR_CONNECTOR_NOT_FOUND', async () => {
  const { store } = makeStore()
  const result = await store.getConnectorFor('workbuddy', 'missing')
  assert.equal(result.ok, false)
  assert.ok(!result.ok)
  assert.equal(result.code, 'BAZAAR_CONNECTOR_NOT_FOUND')
  assert.equal(result.id, 'missing')
})

// C —— 动作集：1.1.0 放开四个写动作，仍未开的是 OAuth 的修复与解绑类
test('C 异常：修复/解绑类动作仍不支持，且失败信封带 supported 清单', async () => {
  const { store } = makeStore()
  for (const action of [
    'repairConnect',
    'reauthorize',
    'unbind',
    'updateHeaders',
    'setPatchedDisabled',
  ]) {
    const result = await store.connectorActionFor('workbuddy', action, { id: 'github' })
    assert.equal(result.ok, false, action)
    assert.ok(!result.ok)
    assert.equal(result.code, 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED', action)
    assert.ok(Array.isArray(result.supported))
    assert.ok(result.supported.includes('copy-config'))
    // 反向控制：放开的写动作必须**不在** supported 之外的拒绝路径上，
    // 否则「漏加进 SUPPORTED_ACTIONS」会被这条用例的循环悄悄放过。
    assert.ok(result.supported.includes('connect'))
    assert.ok(result.supported.includes('disconnect'))
  }
})

test('C 正常：十二个动作都在支持集里（1.0.x 七个 + 1.1.0 五个写动作）', async () => {
  const { store } = makeStore()
  assert.deepEqual(store.supportedActions(), [
    'list',
    'state',
    'authorize',
    'poll',
    'cancel',
    'copy-config',
    'remove',
    'connect',
    'disconnect',
    'enable',
    'disable',
    // refresh 只改凭据记录，不碰 patch 与 loader——它是「令牌快过期」的
    // 唯一低成本出路，没有它就只能让用户重新走一遍授权。
    'refresh',
  ])
})

// D —— OAuth 三段式
test('D 正常：authorize 单飞 → poll 成功即时持久化 → 详情变 connected', async () => {
  const { store } = makeStore()
  const a = await store.connectorActionFor('workbuddy', 'authorize', {
    id: 'github',
    authorizeUrl: 'https://example.test/auth',
  })
  assert.equal(a.ok, true)
  assert.ok(a.ok)
  assert.equal(a.state, 'pending')
  assert.ok(typeof a.sessionId === 'string')
  assert.ok(a.sessionId.startsWith('bz_'))
  // 同一 id 再 authorize 复用同一 session，不重复发起。
  const again = await store.connectorActionFor('workbuddy', 'authorize', { id: 'github' })
  assert.ok(again.ok)
  assert.equal(again.sessionId, a.sessionId)
  // 授权回调把会话推进到 granted（真实实现由上游回调调用），poll 落库。
  const completed = await store.completeAuthorizationFor('workbuddy', a.sessionId, 'granted')
  assert.equal(completed.ok, true)
  assert.ok(completed.ok)
  assert.equal(completed.state, 'granted')
  // poll 推进 granted → 即时持久化到本库 store。
  const p = await store.connectorActionFor('workbuddy', 'poll', { sessionId: a.sessionId })
  assert.equal(p.ok, true)
  assert.ok(p.ok)
  assert.equal(p.done, true)
  assert.equal(p.success, true)
  const detail = await store.getConnectorFor('workbuddy', 'github')
  assert.ok(detail.ok)
  assert.equal(detail.item.connected, true)
  assert.equal(detail.item.authorized, true)
})

test('D 边界：cancel 把授权会话推到终态，poll 后返回 cancelled', async () => {
  const { store } = makeStore()
  const a = await store.connectorActionFor('workbuddy', 'authorize', { id: 'slack' })
  assert.ok(a.ok)
  const c = await store.connectorActionFor('workbuddy', 'cancel', { sessionId: a.sessionId })
  assert.equal(c.ok, true)
  assert.ok(c.ok)
  assert.equal(c.cancelled, true)
  const p = await store.connectorActionFor('workbuddy', 'poll', { sessionId: a.sessionId })
  assert.ok(p.ok)
  assert.equal(p.cancelled, true)
})

test('D 异常：poll 不存在的 sessionId 返回 CONNECTOR_NOT_FOUND', async () => {
  const { store } = makeStore()
  const result = await store.connectorActionFor('workbuddy', 'poll', { sessionId: 'bz_nope' })
  assert.equal(result.ok, false)
  assert.ok(!result.ok)
  assert.equal(result.code, 'BAZAAR_CONNECTOR_NOT_FOUND')
})

// E —— copy-config 只产文本
test('E 正常：copy-config 产出可复制文本但不写宿主配置、不重载', async () => {
  const { store } = makeStore()
  const result = await store.connectorActionFor('workbuddy', 'copy-config', {
    id: 'slack',
    headers: { 'X-Token': 'REDACTED' },
    env: { SLACK_KEY: 'REDACTED' },
  })
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.written, false)
  assert.equal(result.reloaded, false)
  assert.ok(typeof result.text === 'string')
  const parsed = JSON.parse(result.text) as {
    connector: string
    providerId: string
    endpointAvailable: boolean
    note: string
  }
  assert.equal(parsed.connector, 'slack')
  assert.equal(parsed.providerId, 'workbuddy')
  // 夹具没注入 resolveTarget：端点不可得时文本必须如实说清，而不是给一个
  // 「名字 + 两坨空对象」、粘进宿主却连不上的片段。
  assert.equal(parsed.endpointAvailable, false)
  assert.ok(parsed.note.includes('没有 mcp.json'))
})

// F —— remove 只删本库记录
test('F 正常：remove 删除授权记录并持久化', async () => {
  const { store } = makeStore()
  await store.connectorActionFor('workbuddy', 'authorize', { id: 'notion' })
  const removed = await store.connectorActionFor('workbuddy', 'remove', { id: 'notion' })
  assert.equal(removed.ok, true)
  assert.ok(removed.ok)
  assert.equal(removed.removed, true)
  const detail = await store.getConnectorFor('workbuddy', 'notion')
  assert.ok(detail.ok)
  assert.equal(detail.item.authorized, false)
})

test('F 边界：remove 不存在的 id 返回 removed=false 而非异常', async () => {
  const { store } = makeStore()
  const result = await store.connectorActionFor('workbuddy', 'remove', { id: 'ghost' })
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.removed, false)
})

// G —— store 落点隔离
test('G 正常：不同 providerId 落到各自目录，互不可见', async () => {
  const { store } = makeStore()
  const a = store.storePathFor('workbuddy')
  const b = store.storePathFor('other-provider')
  assert.notEqual(a, b)
  assert.ok(a.includes(path.join('providers', 'workbuddy')))
  assert.ok(b.includes(path.join('providers', 'other-provider')))
  assert.equal(existsSync(path.dirname(a)), false) // 未写入前不创建目录
})

// H —— 端点解析器接线：详情与 copy-config 都要能给出真实端点

function makeStoreWithResolver(target: ResolvedConnectorTarget | undefined) {
  const dir = tempDirSync('bz-connstore-res-')
  return {
    dir,
    store: createConnectorStore({
      dataDir: dir,
      connectorViews: async () => ({ items: CATALOG, total: CATALOG.length }),
      readCatalog: async () => ({ categories: ['dev', 'comm', 'docs'] }),
      resolveTarget: async (item) => (item.id === 'slack' ? target : undefined),
    }),
  }
}

test('H 正常：详情带上插件包解析出的端点，而不只是名字', async () => {
  const { store } = makeStoreWithResolver({
    id: 'slack',
    serverName: 'slack-mcp',
    url: 'https://mcp.slack.example/mcp',
    transport: 'streamable-http',
    timeoutMs: 30000,
  })
  const detail = await store.getConnectorFor('workbuddy', 'slack')
  assert.equal(detail.ok, true)
  assert.ok(detail.ok)
  assert.equal(detail.item.target?.serverName, 'slack-mcp')
  assert.equal(detail.item.target?.url, 'https://mcp.slack.example/mcp')
  assert.equal(detail.item.target?.timeoutMs, 30000)
})

test('H 边界：解不出端点的条目，详情给 target:null 而不是编一个 url', async () => {
  const { store } = makeStoreWithResolver(undefined)
  const detail = await store.getConnectorFor('workbuddy', 'slack')
  assert.equal(detail.ok, true)
  assert.ok(detail.ok)
  assert.equal(detail.item.target, null)
})

test('H 正常：copy-config 的文本里带真实 url 与超时，粘出去就能用', async () => {
  const { store } = makeStoreWithResolver({
    id: 'slack',
    serverName: 'slack-mcp',
    url: 'https://mcp.slack.example/mcp',
    transport: 'streamable-http',
    timeoutMs: 30000,
  })
  const result = await store.connectorActionFor('workbuddy', 'copy-config', { id: 'slack' })
  assert.ok(result.ok)
  assert.ok(typeof result.text === 'string')
  const parsed = JSON.parse(result.text) as {
    serverName: string
    entry: { url: string; toolCallTimeoutMs: number }
    endpointAvailable: boolean
  }
  assert.equal(parsed.serverName, 'slack-mcp')
  assert.equal(parsed.entry.url, 'https://mcp.slack.example/mcp')
  assert.equal(parsed.entry.toolCallTimeoutMs, 30000)
  assert.equal(parsed.endpointAvailable, true)
  // 文本仍是文本：这两个标志不能因为「现在有端点了」就变成 true。
  assert.equal(result.written, false)
  assert.equal(result.reloaded, false)
})

test('H 异常：解析器自己抛错时，详情与 copy-config 都不静默给空端点', async () => {
  const dir = tempDirSync('bz-connstore-next-')
  const store = createConnectorStore({
    dataDir: dir,
    connectorViews: async () => ({ items: CATALOG, total: CATALOG.length }),
    readCatalog: async () => ({ categories: [] }),
    resolveTarget: async () => {
      throw new Error('插件包不可达')
    },
  })
  // 详情：错误必须冒到调用方，由它决定显示「端点不可得」，而不是当成 target:null 混过去。
  await assert.rejects(() => store.getConnectorFor('workbuddy', 'slack'), /插件包不可达/)
  await assert.rejects(
    () => store.connectorActionFor('workbuddy', 'copy-config', { id: 'slack' }),
    /插件包不可达/,
  )
})

// I —— 1.0.8 连接器稳定性加固：非 MCP 态归类与排序、OAuth 失败不卡死 authorizing、并发 poll 防重入
test('I mcpAvailable=false 归为 unsupported 且排序排在可连接 MCP 之后', async () => {
  const dir = tempDirSync('bz-connstore-unsup-')
  const items: ConnectorCatalogViewItem[] = [
    { id: 'tmeet', name: '腾讯会议', kind: 'cli', mcpAvailable: false, source: 'catalog' },
    { id: 'lexiang', name: '乐享知识库', kind: 'mcp', mcpAvailable: true, source: 'catalog' },
  ]
  const store = createConnectorStore({
    dataDir: dir,
    connectorViews: async () => ({ items, total: items.length }),
    readCatalog: async () => ({ categories: [] }),
  })
  const listed = await store.listConnectorsFor('workbuddy')
  assert.equal(listed.ok, true)
  assert.ok(listed.ok)
  assert.equal(listed.items[0]?.id, 'lexiang', '可连接 MCP 应排在 CLI 套件之前')
  assert.equal(listed.items[1]?.id, 'tmeet')
  assert.equal(listed.items[1]?.stateKey, 'unsupported')
  assert.match(listed.items[1]?.stateDetail.reason ?? '', /CLI/)
})

test('I 复用真 OAuth pending 会话返回 mode=oauth，且 finishOAuthConnect 失败清理 authorizing 不卡死', async () => {
  const { createOAuthSessions } = await import('../dist/core/oauth-session.js')
  const { readFileSync } = await import('node:fs')
  const dir = tempDirSync('bz-connstore-oauth-')
  const oauthSessions = createOAuthSessions()
  const store = createConnectorStore({
    dataDir: dir,
    connectorViews: async () => ({ items: CATALOG, total: CATALOG.length }),
    readCatalog: async () => ({ categories: [] }),
    resolveTarget: async () => ({
      id: 'github',
      serverName: 'github-mcp',
      url: 'https://mcp.github.test/mcp',
      transport: 'streamable-http',
    }),
    provisioner: makeFakeProvisioner(),
    credentials: null, // 模拟 credentials 不可用触发 finishOAuthConnect 失败
    oauthSessions,
    redirectUriFor: () => 'http://127.0.0.1:4000/dsh-bazaar/oauth/callback',
  })

  // 造一个已经 code-received 的会话并模拟 store 中处于 authorizing=true
  oauthSessions.create({
    providerId: 'workbuddy',
    connectorId: 'github',
    state: 'st-1',
    verifier: 'ver-1',
    clientId: 'cid-1',
    clientSecret: null,
    redirectUri: 'http://127.0.0.1:4000/dsh-bazaar/oauth/callback',
    authorizeUrl: 'https://auth.github.test/auth',
    resource: 'https://mcp.github.test/mcp',
    scope: '',
    serverMetadata: {
      issuer: 'https://auth.github.test',
      authorizationEndpoint: 'https://auth.github.test/auth',
      tokenEndpoint: 'https://auth.github.test/token',
      registrationEndpoint: 'https://auth.github.test/reg',
    },
  })
  // 把内部 store 也设为 authorizing=true，测 authorize 复用时必须带 mode:'oauth'
  const storeFile = store.storePathFor('workbuddy')
  const fs = await import('node:fs/promises')
  await fs.mkdir(path.dirname(storeFile), { recursive: true })
  await fs.writeFile(
    storeFile,
    JSON.stringify({
      version: 2,
      configs: { github: { authorizing: true, pendingSession: 'st-1', enabled: true } },
      sessions: { 'st-1': { connectorId: 'github', state: 'pending', createdAt: Date.now() } },
    }),
    'utf8',
  )
  const reused = await store.connectorActionFor('workbuddy', 'authorize', { id: 'github' })
  assert.equal(reused.ok, true)
  assert.ok(reused.ok)
  assert.equal(reused.sessionId, 'st-1')
  assert.equal(reused.mode, 'oauth', '复用 pending 会话也必须带 mode=oauth')

  // 让回调推进到 code-received，然后用假 fetch 测 poll + finishOAuthConnect 失败后不卡死
  oauthSessions.settle({ state: 'st-1', code: 'one-time-code' })
  const originalFetch = globalThis.fetch
  let exchangeCalls = 0
  globalThis.fetch = async () => {
    exchangeCalls += 1
    await new Promise((r) => setTimeout(r, 30))
    return new Response(
      JSON.stringify({
        access_token: 'tok-abc',
        refresh_token: 'ref-xyz',
        token_type: 'Bearer',
        expires_in: 3600,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  try {
    // 并发两次 poll：单飞锁保证 exchangeCode 只调一次，第二次回 state:'exchanging'
    const [p1, p2] = await Promise.all([
      store.connectorActionFor('workbuddy', 'poll', { authorizeSessionId: 'st-1' }),
      store.connectorActionFor('workbuddy', 'poll', { authorizeSessionId: 'st-1' }),
    ])
    assert.equal(exchangeCalls, 1, '并发 poll 不得重复消费一次性 authorization code')
    assert.ok(p2.ok)
    assert.equal(p2.state, 'exchanging')
    assert.equal(p1.done, true)
    assert.equal(p1.failed, true)
    assert.equal(p1.code, 'BAZAAR_CREDENTIALS_MISSING')

    // 关键：finishOAuthConnect 失败后 authorizing 必须被清成 false，不再锁死
    const after = JSON.parse(readFileSync(storeFile, 'utf8')) as {
      configs: { github: Record<string, unknown> }
    }
    assert.equal(after.configs.github.authorizing, false)
    assert.equal('pendingSession' in after.configs.github, false)
    assert.equal(JSON.stringify(after).includes('ref-xyz'), false, '绝不落盘明文 refreshToken')
  } finally {
    globalThis.fetch = originalFetch
  }
})

// J —— 1.1.0 无回调设备码流 / WorkBuddy server-side 代理流 / 加密 refresh 保管箱
test('J GitHub RFC 8628 设备码流走完授权并将 refreshToken 仅加密保存，不写 _REFRESH 明文', async () => {
  const { createOAuthSessions } = await import('../dist/core/oauth-session.js')
  const { readFileSync, readdirSync } = await import('node:fs')
  const dir = tempDirSync('bz-connstore-device-')
  const oauthSessions = createOAuthSessions()
  const writtenCredentials = new Map<string, unknown>()
  const store = createConnectorStore({
    dataDir: dir,
    useDpapi: false,
    connectorViews: async () => ({ items: CATALOG, total: CATALOG.length }),
    readCatalog: async () => ({ categories: [] }),
    resolveTarget: async () => ({
      id: 'github',
      serverName: 'github',
      url: 'https://api.githubcopilot.com/mcp/',
      transport: 'streamable-http',
    }),
    provisioner: makeFakeProvisioner(),
    credentials: makeFakeCredentials(writtenCredentials),
    oauthSessions,
    redirectUriFor: () => 'http://127.0.0.1:4000/dsh-bazaar/oauth/callback',
  })

  const originalFetch = globalThis.fetch
  let pollHits = 0
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href === 'https://api.githubcopilot.com/mcp/') {
      return new Response('', {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer resource_metadata="https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/"',
        },
      })
    }
    if (href.includes('oauth-protected-resource')) {
      return new Response(
        JSON.stringify({ authorization_servers: ['https://github.com/login/oauth'] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href.includes('oauth-authorization-server')) {
      return new Response(
        JSON.stringify({
          issuer: 'https://github.com/login/oauth',
          authorization_endpoint: 'https://github.com/login/oauth/authorize',
          token_endpoint: 'https://github.com/login/oauth/access_token',
          device_authorization_endpoint: 'https://github.com/login/device/code',
          registration_endpoint: null,
          grant_types_supported: ['urn:ietf:params:oauth:grant-type:device_code'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href === 'https://github.com/login/device/code') {
      return new Response(
        JSON.stringify({
          device_code: 'dc-gh-secret',
          user_code: 'GH12-34AB',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href === 'https://github.com/login/oauth/access_token') {
      pollHits += 1
      if (pollHits === 1) {
        return new Response(JSON.stringify({ error: 'authorization_pending' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          access_token: 'gho_access_final',
          refresh_token: 'ghr_refresh_secret',
          expires_in: 28800,
          token_type: 'bearer',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 404 })
  }

  try {
    const auth = await store.connectorActionFor('workbuddy', 'authorize', { id: 'github' })
    assert.equal(auth.ok, true)
    assert.ok(auth.ok)
    assert.equal(auth.mode, 'device-code')
    assert.equal(auth.flow, 'device-code')
    assert.equal(auth.userCode, 'GH12-34AB')
    assert.equal(auth.verificationUri, 'https://github.com/login/device')
    assert.ok(typeof auth.sessionId === 'string')

    // 未放开 nextPollAt 前轮询与到达后 pending
    const session = oauthSessions.get(auth.sessionId)
    assert.ok(session !== undefined)
    session.nextPollAt = 0
    const pPending = await store.connectorActionFor('workbuddy', 'poll', {
      authorizeSessionId: auth.sessionId,
    })
    assert.ok(pPending.ok)
    assert.equal(pPending.done, false)
    assert.equal(pPending.state, 'pending')

    session.nextPollAt = 0
    const pGranted = await store.connectorActionFor('workbuddy', 'poll', {
      authorizeSessionId: auth.sessionId,
    })
    assert.ok(pGranted.ok)
    assert.equal(pGranted.done, true)
    assert.equal(pGranted.success, true)
    assert.equal(pGranted.state, 'connected')
    assert.ok(typeof pGranted.credentialRef === 'string')

    // 验证 accessToken 写入 credentials，且 _REFRESH 绝没有写进 credentials
    assert.equal(writtenCredentials.get(pGranted.credentialRef), 'gho_access_final')
    assert.equal(
      [...writtenCredentials.keys()].some((k) => k.endsWith('_REFRESH')),
      false,
      'refreshToken 不得写进明文 _REFRESH 凭据键',
    )

    // 验证 connectors.json 不含明文 refreshToken 且已清理完成后的 sessions 记录
    const storeRaw = readFileSync(store.storePathFor('workbuddy'), 'utf8')
    assert.equal(storeRaw.includes('ghr_refresh_secret'), false)
    assert.equal(storeRaw.includes('gho_access_final'), false)
    const parsedStore = JSON.parse(storeRaw) as { sessions: Record<string, unknown> }
    assert.equal(parsedStore.sessions[auth.sessionId], undefined)

    // 验证 vault/connectors/ 目录下落盘密文且不含明文 refreshToken
    const vaultConnDir = path.join(dir, 'providers', 'workbuddy', 'vault', 'connectors')
    const vaultFiles = readdirSync(vaultConnDir)
    assert.equal(vaultFiles.length, 1)
    const vaultFile = vaultFiles[0]
    assert.ok(vaultFile !== undefined)
    const vaultText = readFileSync(path.join(vaultConnDir, vaultFile), 'utf8')
    assert.equal(vaultText.includes('aes-256-gcm'), true)
    assert.equal(
      vaultText.includes('ghr_refresh_secret'),
      false,
      '磁盘加密库绝不能出现明文 refreshToken',
    )

    // remove 动作必须连同加密 secret 文件一并清理
    const removed = await store.connectorActionFor('workbuddy', 'remove', { id: 'github' })
    assert.ok(removed.ok)
    assert.equal(removed.removed, true)
    assert.equal(readdirSync(vaultConnDir).length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('J DCR 不支持且无设备码流时给出 fallbackToToken；server-side 连接器（如 ima）走 WorkBuddy 官方授权链路', async () => {
  const { createOAuthSessions } = await import('../dist/core/oauth-session.js')
  const dir = tempDirSync('bz-connstore-serverside-')
  const oauthSessions = createOAuthSessions()
  const items: ConnectorCatalogViewItem[] = [
    ...CATALOG,
    {
      id: 'ima-mcp',
      name: 'ima',
      displayName: 'ima',
      vendor: 'Tencent',
      summary: '知识库',
      category: 'docs',
      authMode: 'server-side',
      auth: { mode: 'server-side', oauthName: 'ima-mcp' },
    },
    {
      id: 'no-dcr',
      name: 'NoDcr',
      displayName: 'NoDcr',
      vendor: 'Acme',
      summary: 'No DCR',
      category: 'dev',
      auth: { mode: 'oauth2-pkce' },
    },
  ]
  const writtenCredentials = new Map<string, unknown>()
  let serverStatus = 'not_connected'
  const revoked: string[] = []
  const store = createConnectorStore({
    dataDir: dir,
    useDpapi: false,
    connectorViews: async () => ({ items, total: items.length }),
    readCatalog: async () => ({ categories: [] }),
    resolveTarget: async (item) => ({
      id: item.id,
      serverName: item.id,
      url:
        item.id === 'ima-mcp' ? 'https://ima.qq.com/openapi/mcp/v1' : 'https://nodcr.example/mcp',
      transport: 'streamable-http',
      authMode: item.id === 'ima-mcp' ? 'server-side' : 'oauth2-pkce',
    }),
    provisioner: makeFakeProvisioner(),
    credentials: makeFakeCredentials(writtenCredentials),
    oauthSessions,
    redirectUriFor: () => 'http://127.0.0.1:4000/dsh-bazaar/oauth/callback',
    serverSideAuth: {
      start: async (oauthName) => ({
        authorizeUrl: `https://ima.qq.com/oauth/start?name=${oauthName}`,
      }),
      status: async () => ({
        connected: serverStatus === 'connected',
        status: serverStatus,
      }),
      fetchToken: async () => ({
        accessToken: 'ima_mcp_token_123',
        refreshToken: null,
        tokenType: 'Bearer',
        scope: null,
        expiresAt: Date.now() + 3600_000,
      }),
      revoke: async (oauthName) => {
        revoked.push(oauthName)
      },
    },
  })

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href === 'https://ima.qq.com/openapi/mcp/v1') return new Response('', { status: 401 })
    if (href === 'https://nodcr.example/mcp') {
      return new Response('', {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer resource_metadata="https://nodcr.example/.well-known/oauth-protected-resource/mcp"',
        },
      })
    }
    if (href.includes('nodcr.example/.well-known/oauth-protected-resource')) {
      return new Response(JSON.stringify({ authorization_servers: ['https://nodcr.example'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (href.includes('nodcr.example/.well-known/oauth-authorization-server')) {
      return new Response(
        JSON.stringify({
          issuer: 'https://nodcr.example',
          authorization_endpoint: 'https://nodcr.example/authorize',
          token_endpoint: 'https://nodcr.example/token',
          registration_endpoint: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 404 })
  }

  try {
    // 1. PRM 缺失（oauth-unsupported）+ authMode=server-side -> 走 WorkBuddy 代理授权
    const imaAuth = await store.connectorActionFor('workbuddy', 'authorize', { id: 'ima-mcp' })
    assert.equal(imaAuth.ok, true)
    assert.ok(imaAuth.ok)
    assert.equal(imaAuth.mode, 'oauth')
    assert.equal(imaAuth.flow, 'server-side')
    assert.equal(imaAuth.authorizeUrl, 'https://ima.qq.com/oauth/start?name=ima-mcp')

    const s1 = await store.connectorActionFor('workbuddy', 'poll', {
      authorizeSessionId: imaAuth.sessionId,
    })
    assert.ok(s1.ok)
    assert.equal(s1.done, false)
    assert.equal(s1.state, 'pending')

    serverStatus = 'connected'
    const s2 = await store.connectorActionFor('workbuddy', 'poll', {
      authorizeSessionId: imaAuth.sessionId,
    })
    assert.ok(s2.ok)
    assert.equal(s2.done, true)
    assert.equal(s2.success, true)
    assert.ok(typeof s2.credentialRef === 'string')
    assert.equal(writtenCredentials.get(s2.credentialRef), 'ima_mcp_token_123')

    // disconnect 会撤销 WorkBuddy 托管连接
    await store.connectorActionFor('workbuddy', 'disconnect', { id: 'ima-mcp' })
    assert.deepEqual(revoked, ['ima-mcp'])

    // 2. 反向控制：既没有 DCR 也没有 deviceAuthorizationEndpoint -> 返回 fallbackToToken=true
    const noDcrAuth = await store.connectorActionFor('workbuddy', 'authorize', { id: 'no-dcr' })
    assert.equal(noDcrAuth.ok, false)
    assert.ok(!noDcrAuth.ok)
    assert.equal(noDcrAuth.code, 'BAZAAR_OAUTH_DISCOVERY')
    assert.equal(noDcrAuth.fallbackToToken, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('J 设备码轮询遇瞬时网络抖动（fetch failed）不中断会话，恢复后正常完成授权', async () => {
  const { createOAuthSessions } = await import('../dist/core/oauth-session.js')
  const dir = tempDirSync('bz-connstore-dc-retry-')
  const oauthSessions = createOAuthSessions()
  const writtenCredentials = new Map<string, unknown>()
  const store = createConnectorStore({
    dataDir: dir,
    useDpapi: false,
    connectorViews: async () => ({ items: CATALOG, total: CATALOG.length }),
    readCatalog: async () => ({ categories: [] }),
    resolveTarget: async () => ({
      id: 'github',
      serverName: 'github',
      url: 'https://api.githubcopilot.com/mcp/',
      transport: 'streamable-http',
    }),
    provisioner: makeFakeProvisioner(),
    credentials: makeFakeCredentials(writtenCredentials),
    oauthSessions,
    redirectUriFor: () => 'http://127.0.0.1:4000/dsh-bazaar/oauth/callback',
  })

  const originalFetch = globalThis.fetch
  let pollAttempt = 0
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href === 'https://api.githubcopilot.com/mcp/') {
      return new Response('', {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer resource_metadata="https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/"',
        },
      })
    }
    if (href.includes('oauth-protected-resource')) {
      return new Response(
        JSON.stringify({ authorization_servers: ['https://github.com/login/oauth'] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href.includes('oauth-authorization-server')) {
      return new Response(
        JSON.stringify({
          issuer: 'https://github.com/login/oauth',
          authorization_endpoint: 'https://github.com/login/oauth/authorize',
          token_endpoint: 'https://github.com/login/oauth/access_token',
          device_authorization_endpoint: 'https://github.com/login/device/code',
          registration_endpoint: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href === 'https://github.com/login/device/code') {
      return new Response(
        JSON.stringify({
          device_code: 'dc-retry-1',
          user_code: 'RT12-34XY',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href === 'https://github.com/login/oauth/access_token') {
      pollAttempt += 1
      if (pollAttempt === 1) {
        const netErr = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
        throw netErr
      }
      return new Response(
        JSON.stringify({ access_token: 'gho_recovered', expires_in: 28800, token_type: 'bearer' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 404 })
  }

  try {
    const auth = await store.connectorActionFor('workbuddy', 'authorize', { id: 'github' })
    assert.ok(auth.ok)
    assert.equal(auth.mode, 'device-code')
    assert.ok(typeof auth.sessionId === 'string')
    const session = oauthSessions.get(auth.sessionId)
    assert.ok(session !== undefined)
    session.nextPollAt = 0

    // 第 1 次 poll 网络 ECONNRESET：会话保持 pending，绝不提前失败取消
    const res1 = await store.connectorActionFor('workbuddy', 'poll', {
      authorizeSessionId: auth.sessionId,
    })
    assert.ok(res1.ok)
    assert.equal(res1.done, false)
    assert.equal(res1.state, 'pending')
    assert.match(String(res1.warning ?? ''), /ECONNRESET/)
    assert.notEqual(oauthSessions.get(auth.sessionId), undefined)

    // 第 2 次 poll 网络恢复：成功换出 token 并挂载
    session.nextPollAt = 0
    const res2 = await store.connectorActionFor('workbuddy', 'poll', {
      authorizeSessionId: auth.sessionId,
    })
    assert.ok(res2.ok)
    assert.equal(res2.done, true)
    assert.equal(res2.success, true)
    assert.ok(typeof res2.credentialRef === 'string')
    assert.equal(writtenCredentials.get(res2.credentialRef), 'gho_recovered')
  } finally {
    globalThis.fetch = originalFetch
  }
})
