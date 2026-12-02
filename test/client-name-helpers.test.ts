import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 跨库冲突徽标的两个判据：`providerNameOf` / `conflictOwnerNameOf`。
 *
 * 这组用例守的是一个**已经发生过的不一致**：工作台与胶囊此前各抄一份
 * `displayNameOf`，工作台先查已启用列表再退回全量列表，胶囊只查已启用列表，
 * 于是同一个 providerId 在两屏可能显示成不同的名字（一边是「WorkBuddy」，
 * 一边是裸 id `workbuddy`）——同一个技能在两屏的冲突徽标说法不一样。
 *
 * 判据收敛到 `src/client/domain/provider-selection.ts` 之后，调用方只负责按自己的语义排好候选列表，
 * 名字怎么取只有一处。用例分三层：
 *   1. 正向：按列表顺序取第一个命中项，`displayName` 为空时退回 id。
 *   2. 反向控制：空列表 / 空 id 必须退回 id 本身，不能返回 `undefined` 或空串
 *      ——徽标里写空串等于「谁装过」这个信息丢了。
 *   3. 冲突判据：自家装的、`installedBy` 缺失、空串都不算冲突；只有指向别家才算。
 */

interface ProviderItem {
  id: string
  displayName?: string
}

interface ConflictRow {
  providerId?: string
  installedBy?: string | null
}

interface NameHelpers {
  providerNameOf: (
    list: readonly (ProviderItem | null)[] | null | undefined,
    id: string | null,
  ) => string
  conflictOwnerNameOf: (
    row: ConflictRow | null | undefined,
    nameOf?: (id: string) => string,
  ) => string
  providerNamer: (
    enabled: readonly (ProviderItem | null)[] | null | undefined,
    all: readonly (ProviderItem | null)[] | null | undefined,
  ) => (id: string) => string
}

/** 从产物里取两个 helper：它们住在 `src/client/domain/provider-selection.ts`，由 `src/client/index.ts` 暴露。 */
async function loadHelpers(): Promise<NameHelpers> {
  const harness = createHarness()
  const doc = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = doc
  const loaded = await loadClientModule(harness, { document: doc, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.providerNameOf, 'function', 'providerNameOf 应该被导出')
  assert.equal(typeof internals.conflictOwnerNameOf, 'function', 'conflictOwnerNameOf 应该被导出')
  return internals as unknown as NameHelpers
}

const PROVIDERS: ProviderItem[] = [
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
  const nameOf = (id: string) => id.toUpperCase()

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

/**
 * 候选列表策略（会话第六刀）。
 *
 * `client-name-helpers` 上面记的那个「同一技能两屏徽标不一样」的分叉，在 v1.2.15 只
 * 收敛了**取名动作**（`providerNameOf`），**候选列表**仍是两屏各自手拼：工作台写了
 * `enabledProviders.concat(providers.items)`、胶囊只传已启用列表。于是「装过某技能、
 * 之后被禁用」的库在工作台显示成「豆包」、在胶囊显示成裸 id `doubao`——分叉只是挪了
 * 个位置，没被消除。这一刀把它收成 `providerNamer(enabled, all)` 一处。
 */
const ENABLED: ProviderItem[] = [
  { id: 'workbuddy', displayName: 'WorkBuddy' },
  { id: 'blank', displayName: '' },
]
// 全量里多出一家**已禁用**的库（胶囊此前正是漏了这一档）。
const ALL: ProviderItem[] = [...ENABLED, { id: 'doubao', displayName: '豆包' }]

test('providerNamer：已启用优先，未命中退回全量列表，坏入参不抛（含反向控制）', async () => {
  const internals = await loadHelpers()
  assert.equal(typeof internals.providerNamer, 'function', 'providerNamer 应该被导出')
  const nameOf = internals.providerNamer(ENABLED, ALL)

  // ① 已启用命中。
  assert.equal(nameOf('workbuddy'), 'WorkBuddy')
  // ② 关键：只在**全量**列表里的库（已禁用）也必须给出显示名，不能吐裸 id——
  //    这正是胶囊此前的错法。
  assert.equal(nameOf('doubao'), '豆包', '已禁用但注册过的冲突来源要显示名字，不是 id')
  // ③ displayName 为空仍退回 id，不返回空串。
  assert.equal(nameOf('blank'), 'blank')
  // ④ 两边都没有 → 退回 id 本身。
  assert.equal(nameOf('ghost'), 'ghost')

  // 反向控制：只喂已启用列表（胶囊旧写法）时，doubao 会退化成裸 id——证明退回档
  // 真的在起作用，而不是 `providerNameOf` 碰巧认得它。
  const enabledOnly = internals.providerNamer(ENABLED, [])
  assert.equal(
    enabledOnly('doubao'),
    'doubao',
    '少了退回档就吐裸 id——这正是两屏曾经分叉出来的那一面',
  )
  assert.notEqual(nameOf('doubao'), enabledOnly('doubao'), '同一来源两屏不该给出不同名字')

  // 坏入参不许抛（渲染路径上会传 undefined）。
  assert.equal(internals.providerNamer(null, null)('workbuddy'), 'workbuddy')
  assert.equal(internals.providerNamer(undefined, ALL)('doubao'), '豆包')
})

test('providerNamer：已启用列表压过全量列表里同 id 的不同名字', async () => {
  const internals = await loadHelpers()
  const shadowEnabled = [{ id: 'workbuddy', displayName: '已启用名' }]
  const shadowAll = [{ id: 'workbuddy', displayName: '全量名' }]
  // 顺序即优先级：先查已启用，所以它说了算（与 `providerNameOf` 的取首个命中一致）。
  assert.equal(internals.providerNamer(shadowEnabled, shadowAll)('workbuddy'), '已启用名')
})

test('候选列表策略只写一处：两屏不许再手拼 concat（静态守卫 + 反向控制）', () => {
  const read = function (relPath: string): string {
    return readFileSync(new URL('../src/client/' + relPath, import.meta.url), 'utf8')
  }
  const panel = read('session/panel-renderers.ts') + '\n' + read('session/session-panel.ts')
  const composer = read('composer/market-popover.ts') + '\n' + read('composer/composer-entry.ts')

  // 反向控制：扫描器必须认得「手拼候选列表」这个旧形状。
  const legacy = 'providerNameOf(enabledProviders.concat(allProviders), providerId)'
  assert.equal(legacy.includes('.concat(allProviders)'), true, '旧形状样本本身要成立')

  for (const [where, source] of [
    ['会话面板', panel],
    ['胶囊', composer],
  ] as const) {
    assert.equal(
      source.includes('.concat(allProviders)'),
      false,
      where + ' 不该再手拼候选列表——那是第二处「先查哪份、退回落哪份」',
    )
    assert.equal(
      source.split('providerNamer(').length - 1,
      1,
      where + ' 应经 providerNamer 取名一次',
    )
  }
  // 胶囊必须真的拿到退回档，否则分叉又回来了。
  assert.equal(composer.includes('allProviders: providers.items'), true, '胶囊要传全量列表作退回档')
})
