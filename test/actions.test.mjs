/**
 * 模型工具面的动作层单测（lib/actions.js）。
 *
 * 这层以前住在 lib/index.js 的 apply() 里，只能靠起宿主、注册工具、再让假模型发一次调用来间接
 * 验证；抽出来之后依赖全部显式传入，于是这里可以只回答两个问题：
 * 1) 每个 action 到底读到了什么、返回体的形状是否就是面板/模型要的；
 * 2) 错误输入会不会静默落到别的分支——「拼错的 provider 被当成没传」这类事故必须由用例挡住。
 *
 * 反向控制：每条正向断言旁边都跟一条「违规会被抓到」的断言（未知 action 必须报错、非法
 * provider 必须短路），否则把分支表改坏也可能全绿。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createActionRunner } from '../lib/actions.js'

function fakeDeps(overrides = {}) {
  const calls = []
  const deps = {
    calls,
    activeProviders: {
      resolveProvider: async (agentId, providerId) => {
        calls.push(['resolveProvider', agentId, providerId])
        if (providerId === 'nope')
          return { ok: false, code: 'BAZAAR_PROVIDER_UNKNOWN', message: 'no such provider' }
        return { ok: true, providerId: providerId ?? 'workbuddy' }
      },
      describeProviders: async (agentId) => {
        calls.push(['describeProviders', agentId])
        return { active: ['workbuddy'], registered: [{ id: 'workbuddy' }] }
      },
    },
    sessions: {
      view: (agentId) => {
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
    connectors: {},
    settings: { marketMode: 'auto' },
    mnemonState: async () => ({ available: false }),
    getViews: () => ({}),
    describeAuth: async () => ({ mode: 'none' }),
    ...overrides,
  }
  return deps
}

const agent = { id: 'sess-1', session: { header: { cwd: process.cwd() } } }

test('action=providers 走活跃集，不碰内置库私有服务', async () => {
  const deps = fakeDeps()
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'providers', {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.data, { active: ['workbuddy'], registered: [{ id: 'workbuddy' }] })
  // 反向控制：没有 provider 参数时不该发生一次 resolveProvider（那会把「没指定」当成一次查询）。
  assert.equal(
    deps.calls.some(([name]) => name === 'resolveProvider'),
    false,
  )
})

test('action=status 只暴露账号的白名单计数，不透出目录与票据', async () => {
  const deps = fakeDeps()
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'status', {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.data.accounts, { count: 2, ownCount: 1, usableCount: 1, pending: 1 })
  assert.equal(result.data.connector.source, 'dsh-mcp-connector')
  assert.equal(result.data.market.mode, 'auto')
  assert.deepEqual(result.data.mnemon, { available: false })
  const text = JSON.stringify(result.data)
  for (const forbidden of ['C:\\\\secret', '123456', 'nickname', 'uid']) {
    assert.equal(text.includes(forbidden), false, `工具结果不得包含 ${forbidden}`)
  }
})

test('非法的 provider 参数在进 action 之前就短路，不落回默认库', async () => {
  const deps = fakeDeps()
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'providers', { provider: 'nope' })
  assert.equal(result.ok, false)
  assert.match(result.text, /BAZAAR_PROVIDER_UNKNOWN/)
  // 反向控制：短路要发生在分支执行前——describeProviders 不能被调到。
  assert.equal(
    deps.calls.some(([name]) => name === 'describeProviders'),
    false,
  )
})

test('未知 action 回帮助文本而不是静默成功', async () => {
  const deps = fakeDeps()
  const { run } = createActionRunner(deps)
  const result = await run(agent, 'no-such-action', {})
  assert.equal(result.ok, false)
  assert.match(result.text, /bazaar_helper actions:/)
  // 帮助文本必须列出实际存在的分支，否则模型照着它编参数。
  assert.match(result.text, /providers/)
  assert.match(result.text, /skill-market/)
})
