import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

/**
 * 跨库冲突徽标的两个判据：`providerNameOf` / `conflictOwnerNameOf`。
 *
 * 这组用例守的是一个**已经发生过的不一致**：工作台与胶囊此前各抄一份
 * `displayNameOf`，工作台先查已启用列表再退回全量列表，胶囊只查已启用列表，
 * 于是同一个 providerId 在两屏可能显示成不同的名字（一边是「WorkBuddy」，
 * 一边是裸 id `workbuddy`）——同一个技能在两屏的冲突徽标说法不一样。
 *
 * 判据收敛到 `lib/client/20-utils.js` 之后，调用方只负责按自己的语义排好候选列表，
 * 名字怎么取只有一处。用例分三层：
 *   1. 正向：按列表顺序取第一个命中项，`displayName` 为空时退回 id。
 *   2. 反向控制：空列表 / 空 id 必须退回 id 本身，不能返回 `undefined` 或空串
 *      ——徽标里写空串等于「谁装过」这个信息丢了。
 *   3. 冲突判据：自家装的、`installedBy` 缺失、空串都不算冲突；只有指向别家才算。
 */

/** 从产物里取两个 helper：它们住在 `lib/client/20-utils.js`，由 90-exports 暴露。 */
async function loadHelpers() {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  globalThis.document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.providerNameOf, 'function', 'providerNameOf 应该被导出')
  assert.equal(typeof internals.conflictOwnerNameOf, 'function', 'conflictOwnerNameOf 应该被导出')
  return internals
}

const PROVIDERS = [
  { id: 'workbuddy', displayName: 'WorkBuddy' },
  { id: 'doubao', displayName: '豆包' },
  { id: 'blank', displayName: '' },
]

test('providerNameOf：按候选列表顺序取第一个命中项', async () => {
  const { providerNameOf } = await loadHelpers()
  assert.equal(providerNameOf(PROVIDERS, 'doubao'), '豆包')
  // 顺序即优先级：同一个 id 在两份列表里名字不同时，靠前的说了算。调用方就是这样
  // 让「已启用列表」压过「全量列表」的。
  const shadowed = [{ id: 'workbuddy', displayName: '已启用名' }, ...PROVIDERS]
  assert.equal(providerNameOf(shadowed, 'workbuddy'), '已启用名')
})

test('providerNameOf：displayName 为空串时退回 id，不许把徽标写成空白（反向控制）', async () => {
  const { providerNameOf } = await loadHelpers()
  assert.equal(providerNameOf(PROVIDERS, 'blank'), 'blank')
  // 找不到就退回 id 本身，绝不返回 undefined —— 徽标里 undefined 会渲染成字面量。
  assert.equal(providerNameOf(PROVIDERS, 'unknown'), 'unknown')
  // 空列表与坏入参同样退回 id，不是抛错：这两处都在渲染路径上。
  assert.equal(providerNameOf([], 'workbuddy'), 'workbuddy')
  assert.equal(providerNameOf(null, 'workbuddy'), 'workbuddy')
  assert.equal(providerNameOf(PROVIDERS, null), '')
  // 列表里混进 null 不该炸。
  assert.equal(providerNameOf([null, ...PROVIDERS], 'doubao'), '豆包')
})

test('conflictOwnerNameOf：自家装的与缺字段都不算冲突', async () => {
  const { conflictOwnerNameOf } = await loadHelpers()
  const nameOf = (id) => id.toUpperCase()

  assert.equal(
    conflictOwnerNameOf({ providerId: 'workbuddy', installedBy: 'workbuddy' }, nameOf),
    '',
  )
  assert.equal(conflictOwnerNameOf({ providerId: 'workbuddy' }, nameOf), '')
  assert.equal(conflictOwnerNameOf({ providerId: 'workbuddy', installedBy: '' }, nameOf), '')
  assert.equal(conflictOwnerNameOf({ providerId: 'workbuddy', installedBy: null }, nameOf), '')
  // 反向控制：指向别家才算冲突，且必须过 nameOf 换成显示名，不能直接吐 id。
  assert.equal(
    conflictOwnerNameOf({ providerId: 'workbuddy', installedBy: 'doubao' }, nameOf),
    'DOUBAO',
  )
  // 行本身缺失时返回空串而不是抛错（渲染路径上会传 undefined）。
  assert.equal(conflictOwnerNameOf(null, nameOf), '')
  // 不给 nameOf 就退回 id，保持「至少说清是谁」。
  assert.equal(conflictOwnerNameOf({ providerId: 'workbuddy', installedBy: 'doubao' }), 'doubao')
})
