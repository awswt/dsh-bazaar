import test from 'node:test'
import assert from 'node:assert/strict'

import { createHarness, createDocument, loadClientModule } from './ui-harness.ts'

// 三个判定原先在两个屏里各写一份（共四处），而且已经漂移：屏 B 的搜索框那份
// 忘了判域，连接器域的输入也会排一次远端请求。这里直接驱动抽出来的三个函数，
// 不渲染组件——判定逻辑自己变了就会红。
//
// 注意：`loadClientModule` 是 async，且用
// `new Function('require', 'window', 'document', body)` 把 window/document
// 注入成形参，所以 `__internals` 要从 `loaded.exports` 上取。

interface RemoteSearchInternals {
  supportsRemoteSearch: (kind: string, domain: unknown) => boolean
  reloadOnCategory: (kind: string, categoryId: string, domain: unknown) => boolean
  hasRemoteFilter: (domain: unknown) => boolean
}

async function bootHelpers(): Promise<RemoteSearchInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  return loaded.exports.__internals as unknown as RemoteSearchInternals
}

function domain(overrides: Record<string, unknown>): Record<string, unknown> {
  return Object.assign(
    { phase: 'ready', groups: [], hasMore: false, page: 1, total: 0, message: null },
    overrides,
  )
}

test('supportsRemoteSearch：只有专家与技能两域可能走远端', async () => {
  const { supportsRemoteSearch } = await bootHelpers()
  assert.equal(
    typeof supportsRemoteSearch,
    'function',
    'supportsRemoteSearch 应被导出到 __internals',
  )

  // 反向控制：先证明这个判定会拦——连接器域即使带着 hasMore 也不算可远端搜索。
  // 连接器是本地目录 + 授权状态，没有远端检索端点。
  assert.equal(supportsRemoteSearch('connector', domain({ hasMore: true })), false)
  // 专家/技能域带 hasMore 才算可远端。
  assert.equal(supportsRemoteSearch('expert', domain({ hasMore: true })), true)
  assert.equal(supportsRemoteSearch('skill', domain({ hasMore: true })), true)
})

test('supportsRemoteSearch：上次查询打到远端也算可远端，空态一律不算', async () => {
  const { supportsRemoteSearch } = await bootHelpers()

  // 上一次是远端查询（哪怕这一页没有下一页），继续细化时仍应打到远端。
  assert.equal(supportsRemoteSearch('expert', domain({ remoteQuery: 'yaml' })), true)
  assert.equal(supportsRemoteSearch('skill', domain({ remoteCategory: 'doc' })), true)
  // 反向控制：两个远端痕迹都为空且没有下一页 → 说明这家库只做本地过滤。
  assert.equal(supportsRemoteSearch('expert', domain({})), false)
  // 空 domain / null / undefined 一律不算，避免取数前就发请求。
  assert.equal(supportsRemoteSearch('expert', null), false)
  assert.equal(supportsRemoteSearch('expert', undefined), false)
})

test('reloadOnCategory：只有专家域的非 installed 分类要重发', async () => {
  const { reloadOnCategory } = await bootHelpers()
  assert.equal(typeof reloadOnCategory, 'function', 'reloadOnCategory 应被导出到 __internals')

  // installed 是本地筛，不重发。
  assert.equal(reloadOnCategory('expert', 'installed', domain({ hasMore: true })), false)
  // 技能域分类纯本地。
  assert.equal(reloadOnCategory('skill', 'doc', domain({ hasMore: true })), false)
  // 连接器域没有远端分类。
  assert.equal(reloadOnCategory('connector', 'local', domain({ hasMore: true })), false)
  // 专家域的服务端分类要重发。
  assert.equal(reloadOnCategory('expert', 'data', domain({ hasMore: true })), true)
  // 反向控制：专家域但这一家库不支持远端分类（无 hasMore、无 remoteCategory）→ 不重发。
  assert.equal(reloadOnCategory('expert', 'data', domain({})), false)
  assert.equal(reloadOnCategory('expert', 'data', null), false)
})

test('hasRemoteFilter：清空搜索时只有远端筛过才重发', async () => {
  const { hasRemoteFilter } = await bootHelpers()
  assert.equal(typeof hasRemoteFilter, 'function', 'hasRemoteFilter 应被导出到 __internals')

  assert.equal(hasRemoteFilter(domain({ remoteQuery: 'yaml' })), true)
  assert.equal(hasRemoteFilter(domain({ remoteCategory: 'doc' })), true)
  // 反向控制：只有本地筛过（两个远端痕迹都空）→ 重发也是同一个结果，不该发。
  assert.equal(hasRemoteFilter(domain({})), false)
  assert.equal(hasRemoteFilter(null), false)
  assert.equal(hasRemoteFilter(undefined), false)
})
