/**
 * 模型工具面的动作层单测（src/core/actions.ts）。
 *
 * 这层以前住在 src/index.ts 的 apply() 里，只能靠起宿主、注册工具、再让假模型发一次调用来间接
 * 验证；抽出来之后依赖全部显式传入，于是这里可以只回答两个问题：
 * 1) 每个 action 到底读到了什么、返回体的形状是否就是面板/模型要的；
 * 2) 错误输入会不会静默落到别的分支——「拼错的 provider 被当成没传」这类事故必须由用例挡住。
 *
 * 反向控制：每条正向断言旁边都跟一条「违规会被抓到」的断言（未知 action 必须报错、非法
 * provider 必须短路），否则把分支表改坏也可能全绿。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  type ActionAgentLike,
  type ActionRunnerDependencies,
  type ActionViewsLike,
  createActionRunner,
  formatActionResult,
} from '../dist/core/actions.js'

interface FakeDepsResult {
  calls: Array<[string, ...unknown[]]>
  deps: ActionRunnerDependencies
}

function fakeDeps(overrides: Partial<ActionRunnerDependencies> = {}): FakeDepsResult {
  const calls: Array<[string, ...unknown[]]> = []
  const deps = {
    activeProviders: {
      resolveProvider: async (agentId: string, providerId?: unknown) => {
        calls.push(['resolveProvider', agentId, providerId])
        if (providerId === 'nope')
          return {
            ok: false as const,
            code: 'BAZAAR_PROVIDER_UNKNOWN',
            message: 'no such provider',
          }
        return {
          ok: true as const,
          providerId: typeof providerId === 'string' ? providerId : 'workbuddy',
        }
      },
      describeProviders: async (agentId: string) => {
        calls.push(['describeProviders', agentId])
        return { active: ['workbuddy'], registered: [{ id: 'workbuddy' }] }
      },
    },
    sessions: {
      view: (agentId: string) => {
        calls.push(['view', agentId])
        return { providerId: 'workbuddy', expert: null, skills: [] }
      },
    },
    connector: { status: async () => ({ available: true, source: 'dsh-mcp-connector' }) },
    accounts: {
      list: async () => ({
        summary: { count: 2, ownCount: 1, usableCount: 1 },
        pending: [{ id: 'p1' }],
        // 下面这些字段绝不能出现在工具结果里：模型不需要，泄露了就是一个「把凭据送进上下文」的洞。
        dir: 'C:\\secret',
        accounts: [{ uid: '123456', nickname: 'someone' }],
      }),
    },
    market: { marketSize: async () => 0, categories: async () => [] },
    portal: { available: async () => false },
    bundles: { listLocal: async () => ({ items: [] }) },
    connectors: {
      states: async () => ({
        'bz_doubao-1': {
          configId: 'bz_doubao-1',
          source: 'catalog',
          bound: true,
          enabled: true,
          connected: true,
          connecting: false,
          pending: false,
          reason: null,
          toolCount: 3,
          tools: ['a', 'b', 'c'],
          authMode: 'none',
          credentialReady: true,
          updatedAt: 0,
          uiOpen: null,
        },
      }),
      disabledOf: () => new Set<string>(),
      connectorViews: async () => ({ items: [], total: 0 }),
      catalog: async () => ({ total: 0, categories: [] }),
      shared: async () => ({
        available: false,
        connections: { size: 0 },
        byConnector: { keys: () => [] },
      }),
      pendingOperations: () => [],
      stateOf: async () => undefined,
    },
    settings: { marketMode: 'auto' },
    mnemonState: async () => ({ available: false }),
    getViews: () => ({}),
    describeAuth: async () => ({ mode: 'none' }),
    ...overrides,
  } as unknown as ActionRunnerDependencies
  return { calls, deps }
}

const agent: ActionAgentLike = { id: 'sess-1', session: { header: { cwd: process.cwd() } } }

test('action=providers 走活跃集，不碰内置库私有服务', async () => {
  const { calls, deps } = fakeDeps()
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'providers', {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.data, { active: ['workbuddy'], registered: [{ id: 'workbuddy' }] })
  // 反向控制：没有 provider 参数时不该发生一次 resolveProvider（那会把「没指定」当成一次查询）。
  assert.equal(
    calls.some(([name]) => name === 'resolveProvider'),
    false,
  )
})

test('action=status 只暴露账号的白名单计数，不透出目录与票据', async () => {
  const { deps } = fakeDeps()
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'status', {})
  assert.equal(result.ok, true)
  const data = result.data as {
    accounts: unknown
    connector: {
      available: boolean
      configuredCount: number
      totalCount: number
      connectedCount: number
      entries: unknown[]
    }
    accountConnector: { source: string }
    market: { mode: string }
    mnemon: unknown
  }
  assert.deepEqual(data.accounts, { count: 2, ownCount: 1, usableCount: 1, pending: 1 })
  // `connector` 必须是宿主连接器实况，而不是 WorkBuddy 账号快照。
  assert.equal(data.connector.available, true)
  assert.equal(data.connector.configuredCount, 1)
  assert.equal(data.connector.totalCount, 1)
  assert.equal(data.connector.connectedCount, 1)
  assert.equal(data.connector.entries.length, 1)
  // 账号快照改名到 accountConnector，语义不再混用。
  assert.equal(data.accountConnector.source, 'dsh-mcp-connector')
  assert.equal(data.market.mode, 'auto')
  assert.deepEqual(data.mnemon, { available: false })
  const text = JSON.stringify(data)
  for (const forbidden of ['C:\\\\secret', '123456', 'nickname', 'uid']) {
    assert.equal(text.includes(forbidden), false, `工具结果不得包含 ${forbidden}`)
  }
})

test('非法的 provider 参数在进 action 之前就短路，不落回默认库', async () => {
  const { calls, deps } = fakeDeps()
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'providers', { provider: 'nope' })
  assert.equal(result.ok, false)
  assert.match(result.text ?? '', /BAZAAR_PROVIDER_UNKNOWN/)
  // 反向控制：短路要发生在分支执行前——describeProviders 不能被调到。
  assert.equal(
    calls.some(([name]) => name === 'describeProviders'),
    false,
  )
})

test('未知 action 回帮助文本而不是静默成功', async () => {
  const { deps } = fakeDeps()
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'no-such-action', {})
  assert.equal(result.ok, false)
  assert.match(result.text ?? '', /bazaar_helper actions:/)
  // 帮助文本必须列出实际存在的分支，否则模型照着它编参数。
  assert.match(result.text ?? '', /providers/)
  assert.match(result.text ?? '', /skill-market/)
})

// ------------------------------------------------------------ 连接器状态的输出面
//
// 宿主对工具输出做「无损 JSON」校验：JSON.stringify(undefined) 返回 undefined
// 而不是字符串，整条调用会被判成 `invalid output: value is not lossless JSON`，
// 模型只看到一条报错。这组用例守住「结果永远能序列化」和「查不到时回落对域」。

function connectorBase(): Record<string, unknown> {
  return fakeDeps().deps.connectors as unknown as Record<string, unknown>
}

test('connector state：核心库有你查的连接器时直接返回，不经 provider 域', async () => {
  const providerCalls: unknown[] = []
  const state = { configId: 'bz_doubao-1', connected: true, toolCount: 26 }
  const views: ActionViewsLike = {
    installSkill: async () => ({ ok: true }),
    listSkills: async () => ({ ok: true }),
    listExperts: async () => ({ ok: true }),
    connectorAction: async (params: unknown) => {
      providerCalls.push(params)
      return { ok: true }
    },
  }
  const { deps } = fakeDeps({
    connectors: {
      ...connectorBase(),
      stateOf: async () => state,
    } as unknown as ActionRunnerDependencies['connectors'],
    getViews: () => views,
  })
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'connector', {
    connectorAction: 'state',
    connectorId: 'bz_doubao-1',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.data, state)
  // 反向控制：核心库应答时不应再调 provider，否则同一个状态有两个来源。
  assert.deepEqual(providerCalls, [])
})

test('connector state：核心库查不到时回落到 provider 域', async () => {
  const providerCalls: unknown[] = []
  const payload = { providerId: 'workbuddy', id: '3607', connection: { state: 'connected' } }
  const views: ActionViewsLike = {
    installSkill: async () => ({ ok: true }),
    listSkills: async () => ({ ok: true }),
    listExperts: async () => ({ ok: true }),
    connectorAction: async (params: unknown) => {
      providerCalls.push(params)
      return { ok: true, ...payload }
    },
  }
  const { deps } = fakeDeps({
    connectors: {
      ...connectorBase(),
      stateOf: async () => undefined,
    } as unknown as ActionRunnerDependencies['connectors'],
    getViews: () => views,
  })
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'connector', {
    connectorAction: 'state',
    connectorId: '3607',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(providerCalls, [
    { providerId: 'workbuddy', action: 'state', id: '3607', sessionId: 'sess-1' },
  ])
  assert.deepEqual(result.data, { ok: true, ...payload })
})

test('connector state：两边都查不到时回明确错误，而不是 undefined', async () => {
  const views: ActionViewsLike = {
    installSkill: async () => ({ ok: true }),
    listSkills: async () => ({ ok: true }),
    listExperts: async () => ({ ok: true }),
    connectorAction: async () => ({
      ok: false,
      code: 'BAZAAR_CONNECTOR_NOT_FOUND',
      message: '连接器市场里没有 id 为 nope 的连接器',
    }),
  }
  const { deps } = fakeDeps({
    connectors: {
      ...connectorBase(),
      stateOf: async () => undefined,
    } as unknown as ActionRunnerDependencies['connectors'],
    getViews: () => views,
  })
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'connector', {
    connectorAction: 'state',
    connectorId: 'nope',
  })
  assert.equal(result.ok, false)
  assert.match(result.text ?? '', /BAZAAR_CONNECTOR_NOT_FOUND/)
  assert.equal(formatActionResult(result), result.text)
})

test('connector list：query 同时检索本机插件与各库目录，并裁掉长描述', async () => {
  const providerCalls: Array<Record<string, unknown>> = []
  const views: ActionViewsLike = {
    installSkill: async () => ({ ok: true }),
    listSkills: async () => ({ ok: true }),
    listExperts: async () => ({ ok: true }),
    listConnectors: async (params: Record<string, unknown>) => {
      providerCalls.push(params)
      return {
        ok: true,
        total: 1,
        matchedTotal: 1,
        hasMore: false,
        items: [
          {
            id: '360760321538',
            providerId: 'doubao',
            name: '百度网盘Oauth',
            stateKey: 'connected',
            enabled: true,
            connected: true,
            toolCount: 26,
            description: 'x'.repeat(4000),
          },
        ],
      }
    },
    connectorAction: async () => ({ ok: true }),
  }
  const { deps } = fakeDeps({
    connectors: {
      ...connectorBase(),
      connectorViews: async () => ({
        items: [
          { id: 'mcp-1', name: '百度网盘 MCP 插件' },
          { id: 'mcp-2', name: 'Context7' },
        ],
        total: 2,
      }),
    } as unknown as ActionRunnerDependencies['connectors'],
    getViews: () => views,
  })
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'connector', { connectorAction: 'list', query: '网盘' })
  assert.equal(result.ok, true)
  const data = result.data as {
    query: string
    pluginTotal: number
    plugins: Array<{ id: string }>
    providerConnectors: {
      ok: true
      total: number
      items: Array<Record<string, unknown>>
    }
  }
  assert.equal(data.query, '网盘')
  assert.equal(data.pluginTotal, 1, '插件连接器也要按 query 过滤，不能回全量')
  assert.equal(data.plugins[0]?.id, 'mcp-1')
  assert.equal(data.providerConnectors.total, 1)
  assert.equal(data.providerConnectors.items[0]?.id, '360760321538')
  assert.equal(data.providerConnectors.items[0]?.providerId, 'doubao')
  assert.equal('description' in (data.providerConnectors.items[0] ?? {}), false)
  assert.equal(providerCalls.length, 1)
  assert.equal(providerCalls[0]?.sessionId, 'sess-1')
  assert.equal(providerCalls[0]?.query, '网盘')
  assert.equal(providerCalls[0]?.pageSize, 12)

  // 反向控制：不带 query 时保持轻量汇总，不替用户预取全库目录。
  await run(agent, 'connector', { connectorAction: 'list' })
  assert.equal(providerCalls.length, 1)
})

test('connector list：目录检索失败时如实带 code，不让整条 list 失败', async () => {
  const views: ActionViewsLike = {
    installSkill: async () => ({ ok: true }),
    listSkills: async () => ({ ok: true }),
    listExperts: async () => ({ ok: true }),
    listConnectors: async () => ({
      ok: false,
      code: 'BAZAAR_PROVIDER_THROWN',
      message: 'doubao listConnectors failed',
    }),
    connectorAction: async () => ({ ok: true }),
  }
  const { deps } = fakeDeps({ getViews: () => views })
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'connector', { connectorAction: 'list', query: '网盘' })
  assert.equal(result.ok, true)
  const data = result.data as {
    providerConnectors: { ok: false; code: string; message: string }
  }
  assert.equal(data.providerConnectors.ok, false)
  assert.equal(data.providerConnectors.code, 'BAZAAR_PROVIDER_THROWN')
})

test('formatActionResult：成功但无数据也落成 null，永远不返回 undefined', () => {
  assert.equal(formatActionResult({ ok: true, data: undefined }), 'null')
  assert.deepEqual(JSON.parse(formatActionResult({ ok: true, data: { a: 1 } })), { a: 1 })
  assert.equal(formatActionResult({ ok: false, text: 'boom' }), 'boom')
  assert.equal(formatActionResult({ ok: false }), 'ERROR: request failed')
})
