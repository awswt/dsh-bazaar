import test from 'node:test'
import assert from 'node:assert/strict'

import { createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 域取数状态（`{phase, groups, hasMore, page, total, remoteQuery, remoteCategory, message}`）
 * 的构造点只有一个。
 *
 * 为什么值得一条用例：这套字面量原先在两个屏里手写六次，字段集互不一致。会话面板的
 * 初值只有 `{phase, groups, message}`，`retryGroup` 的 loading 也只写三字段——于是
 * `hasMore` 变成 `undefined`，下游 `current.hasMore !== true` 静默早退，用户看到的是
 * 「点一次单库重试，加载更多按钮就没了」，而代码里没有任何一行会报错。
 */

interface DomainGroupLike {
  providerId: string
  items?: Array<{ slug?: string; id?: string }>
}

interface DomainStateSnapshot {
  phase: string
  groups: DomainGroupLike[]
  hasMore: boolean
  page: number
  total: number
  remoteQuery: string
  remoteCategory: string
  message: string | null
}

interface DomainStateInternals {
  domainState: (phase: string, patch?: Record<string, unknown>) => DomainStateSnapshot
  mergeDomainGroups: (previous: unknown, incoming: unknown) => DomainGroupLike[]
  rowsOf: (kind: string, domain: unknown) => Array<{ id: string; description: string }>
}

async function boot(): Promise<DomainStateInternals> {
  const harness = createHarness()
  const loaded = await loadClientModule(harness, {})
  return loaded.exports.__internals as unknown as DomainStateInternals
}

test('domainState 的缺省值把八个字段全部写全', async () => {
  const { domainState } = await boot()

  const loading = domainState('loading')
  assert.deepEqual(loading, {
    phase: 'loading',
    groups: [],
    hasMore: false,
    page: 1,
    total: 0,
    remoteQuery: '',
    remoteCategory: '',
    message: null,
  })

  // 反向控制：`hasMore` 不能是 undefined。整条用例的存在理由就是这一句——
  // 缺字段时 `current.hasMore !== true` 与 `current.hasMore === false` 走同一个
  // 分支，静态看完全正常，只有点下去才发现分页没了。
  assert.notEqual(loading.hasMore, undefined)
  assert.equal(typeof loading.hasMore, 'boolean')
  assert.equal(typeof loading.page, 'number')
  assert.equal(typeof loading.total, 'number')
  assert.equal(typeof loading.remoteQuery, 'string')
  assert.equal(typeof loading.remoteCategory, 'string')
})

test('domainState 的 patch 覆盖指定字段，其余保持缺省', async () => {
  const { domainState } = await boot()

  const failed = domainState('error', { message: 'boom' })
  assert.equal(failed.phase, 'error')
  assert.equal(failed.message, 'boom')
  // 覆盖一个字段不能把别的字段变成 undefined——这正是原先 `retryGroup` 的毛病。
  assert.equal(failed.hasMore, false)
  assert.equal(failed.page, 1)
  assert.deepEqual(failed.groups, [])

  const ready = domainState('ready', { groups: [{ providerId: 'a', items: [] }], total: 3 })
  assert.equal(ready.groups.length, 1)
  assert.equal(ready.total, 3)
  assert.equal(ready.hasMore, false)

  // 反向控制：patch 传入的 `hasMore: true` 必须生效，不能被缺省值吞掉。
  assert.equal(domainState('ready', { hasMore: true }).hasMore, true)
})

test('domainState 每次返回新对象，不共享 groups 数组', async () => {
  const { domainState } = await boot()

  const first = domainState('ready')
  const second = domainState('ready')
  first.groups.push({ providerId: 'x' })
  // 共享同一个 `groups` 数组会让一个域的写入串到另一个域——两屏各持三域时尤其危险。
  assert.equal(second.groups.length, 0)
  assert.notEqual(first.groups, second.groups)
})

test('mergeDomainGroups 按 providerId 定位、按 slug||id 去重条目', async () => {
  const { mergeDomainGroups } = await boot()

  const previous = [
    { providerId: 'a', items: [{ slug: 's1' }, { slug: 's2' }] },
    { providerId: 'b', items: [{ slug: 'b1' }] },
  ]
  const incoming = [
    { providerId: 'b', items: [{ slug: 'b1' }, { slug: 'b2' }] },
    { providerId: 'c', items: [{ slug: 'c1' }] },
  ]
  const merged = mergeDomainGroups(previous, incoming)

  assert.equal(merged.length, 3)
  // `b` 被替换（不是追加），条目按 slug 去重后是 b1 + b2。
  assert.equal(merged[1]?.providerId, 'b')
  assert.deepEqual(
    (merged[1]?.items ?? []).map((item) => item.slug),
    ['b1', 'b2'],
  )
  // `c` 是新的，追加在尾部；`a` 原样保留。
  assert.equal(merged[0]?.providerId, 'a')
  assert.equal(merged[2]?.providerId, 'c')

  // 反向控制：不去重的实现会得到 `['b1', 'b1', 'b2']`。这一条专门盯着
  // 「retryGroup 里另写了一份只替换不去重的合并」这个曾经的真实缺陷。
  assert.notEqual(merged[1]?.items?.length, 3)

  // 非数组输入退化成空数组而不是抛错：调用点拿的是网络回来的字段。
  assert.deepEqual(mergeDomainGroups(undefined, undefined), [])
})

test('连接器行没有 description 时退回 summary，不再把有简介的条目显示成无描述', async () => {
  const { rowsOf } = await boot()
  const rows = rowsOf('connector', {
    groups: [
      {
        providerId: 'doubao',
        displayName: '豆包',
        status: 'ok',
        items: [
          { id: 'baidu', name: '百度网盘', summary: '百度网盘 MCP 的简介' },
          { id: 'empty', name: '没有简介', description: '   ' },
        ],
      },
    ],
  })
  assert.equal(rows[0]?.description, '百度网盘 MCP 的简介')
  // 反向控制：真正没有描述的条目仍然是空串，交给上层过滤，不能被 summary
  // 的回退逻辑误填成名称。
  assert.equal(rows[1]?.description, '')
})
