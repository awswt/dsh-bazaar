import test from 'node:test'
import assert from 'node:assert/strict'

import { createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 「本会话停用了哪些连接器」的读法只有一个：把各分组挂的全量停用表取并集去重。
 *
 * 为什么值得一条用例：`fetchDomain` 会给每一个连接器分组挂同一份全量停用表（来自扁平
 * 路由 `/dsh-bazaar/connectors?view=plugins`，服务端是全量替换语义）。抽之前三处
 * 回填点各写一份，且都只读 `groups[0].disabled`，还都写成「读到数组时才写回」：
 *
 * - 分组为空时（没启用任何库、或该域取数失败）什么都不写，旧表留在 `disabledConnectors`
 *   里。切库之后新库的行会被上一家的停用 id 误标成「本会话停用」，「已停用」分类里还会
 *   列出已经不属于当前集合的条目。
 * - 多库共存时只看得到第一家的表。各家的表本来就相同，所以这条还没出事——但它意味着
 *   「只要有一家的返回体变了，另外几家就跟着错」。
 */

interface DisabledInternals {
  disabledIdsOf: (domain: unknown) => string[]
}

async function boot(): Promise<DisabledInternals> {
  const harness = createHarness()
  const loaded = await loadClientModule(harness, {})
  return loaded.exports.__internals as unknown as DisabledInternals
}

test('disabledIdsOf 把各分组的停用表取并集并去重', async () => {
  const { disabledIdsOf } = await boot()

  const domain = {
    phase: 'ready',
    groups: [
      { providerId: 'workbuddy', items: [], disabled: ['a', 'b'] },
      { providerId: 'doubao', items: [], disabled: ['b', 'c'] },
    ],
  }
  assert.deepEqual(disabledIdsOf(domain), ['a', 'b', 'c'])
  // 反向控制：只读第一家会漏掉 c——这正是抽之前三处 `groups[0].disabled` 的行为。
  assert.notDeepEqual(disabledIdsOf(domain), ['a', 'b'])
})

test('分组为空时返回空数组，而不是让调用方保留旧表', async () => {
  const { disabledIdsOf } = await boot()

  // 空分组 = 当前没有任何连接器域结果。答案必须是「没有停用项」。
  assert.deepEqual(disabledIdsOf({ phase: 'ready', groups: [] }), [])
  // 反向控制：这不是「没有答案」，调用方要把它当真写回。
  assert.notEqual(disabledIdsOf({ phase: 'ready', groups: [] }), null)
  // 载入中同样给空数组：此时行还没到，任何停用标记都是上一轮的残留。
  assert.deepEqual(disabledIdsOf({ phase: 'loading', groups: [] }), [])
})

test('缺失的输入退化成空数组，不抛错', async () => {
  const { disabledIdsOf } = await boot()

  assert.deepEqual(disabledIdsOf(null), [])
  assert.deepEqual(disabledIdsOf(undefined), [])
  assert.deepEqual(disabledIdsOf({}), [])
  // 分组里没有 `disabled` 字段（老形状 provider 或取数失败的分组）跳过即可。
  assert.deepEqual(disabledIdsOf({ groups: [{ providerId: 'x', items: [] }] }), [])
  // 反向控制：跳过不是「整体放弃」——有表的分组仍然要收。
  assert.deepEqual(
    disabledIdsOf({ groups: [{ providerId: 'x' }, { providerId: 'y', disabled: ['z'] }] }),
    ['z'],
  )
})

test('空串与非字符串条目被丢弃，重复 id 只留第一次出现的位置', async () => {
  const { disabledIdsOf } = await boot()

  assert.deepEqual(disabledIdsOf({ groups: [{ disabled: ['', null, 'a', 42] }] }), ['a', '42'])
  // 反向控制：`42` 是数字，转成字符串后应当保留——丢掉它会让「停用」筛选漏一条。
  assert.notDeepEqual(disabledIdsOf({ groups: [{ disabled: ['', null, 'a', 42] }] }), ['a'])
})
