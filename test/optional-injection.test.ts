import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

/**
 * 注入点归一：`typeof settings.x === 'function' ? settings.x : function () { return … }`。
 *
 * 这条判据抽之前在两个 auth kit 里各写一遍，共七处（`createConnectorAuthKit` 五个可选
 * 注入点 + `createInlineAuthKit` 两个）。抄多份的代价不是行数，是**漏一处的后果不对称**：
 * 漏归一处，调用方那侧拿到的是 `undefined`，一次 `settings.refresh()` 就是 `TypeError`，
 * 而正确形态应该是「没注入就不刷新」——静默降级，不是崩。
 *
 * 还有个更细的口径：`getCurrent` 的默认值必须是 `null` 而不是 `undefined`。
 * 调用方会 `current[providerId]` 直接下标，两者在「有没有值」上等价，但如果默认值写成
 * `undefined`，`String(undefined)` 之类的下游处理就会打印出 `'undefined'` 字面量。
 */

type OptionalFn = (
  target: Record<string, unknown>,
  key: string,
  fallback?: unknown,
) => (...args: unknown[]) => unknown

async function loadOptional(): Promise<OptionalFn> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.optional, 'function', 'optional 应该被导出')
  return internals.optional as OptionalFn
}

test('给了函数就原样返回，不包壳、不丢 this', async () => {
  const optional = await loadOptional()
  const fn = () => 'called'
  const picked = optional({ refresh: fn }, 'refresh')
  assert.equal(picked, fn, '必须同一个引用，包一层会丢掉调用方的闭包与 identity')
  assert.equal(picked(), 'called')
})

test('没给、给 null、给非函数：一律降级成空实现，不抛', async () => {
  const optional = await loadOptional()
  // 反向控制：先证明「不归一」真的会炸——拿 undefined 直接调用是 TypeError。
  const missing: Record<string, unknown> = {}
  assert.throws(() => {
    ;(missing.refresh as () => void)()
  }, TypeError)
  // 归一之后同一个位置就只是「没做事」。
  const emptyRefresh = optional(missing, 'refresh')
  assert.equal(typeof emptyRefresh, 'function')
  assert.equal(emptyRefresh(), undefined)
  for (const bad of [null, 42, 'not-a-function', {}, []]) {
    const picked = optional({ refresh: bad }, 'refresh')
    assert.equal(typeof picked, 'function', '非函数也必须降级成可调用的空实现')
    assert.equal(picked(), undefined)
  }
})

test('默认返回值由调用方指定：getCurrent 要 null，其余要 undefined', async () => {
  const optional = await loadOptional()
  assert.equal(optional({}, 'getCurrent', null)(), null, 'getCurrent 的下游直接下标，默认要 null')
  assert.equal(optional({}, 'getCurrent')(), undefined, '不传默认值时就是 undefined')
  assert.equal(optional({ getCurrent: () => {} }, 'getCurrent', null)(), undefined)
  // 反向控制：默认值只在「没注入」时生效，注入的返回值不许被替换掉。
  const truthy = optional(
    {
      getCurrent: () => 'mine',
    },
    'getCurrent',
    null,
  )
  assert.equal(truthy(), 'mine')
})

test('两个 auth kit 都走同一处归一，没有第二份 typeof 三元（含反向控制）', async () => {
  const read = (rel: string): string =>
    fs.readFileSync(new URL('../src/client/' + rel, import.meta.url), 'utf8')
  const sources = {
    'kits/connector-auth.ts': read('kits/connector-auth.ts'),
    'kits/inline-auth.ts': read('kits/inline-auth.ts'),
  }
  // 反向控制：抽之前那七处的形状就是这个三元，扫描器必须能抓到它。
  const OLD = "typeof settings.refresh === 'function'\n          ? settings.refresh"
  assert.equal(OLD.split('typeof settings.').length - 1, 1)
  for (const [name, source] of Object.entries(sources)) {
    assert.equal(
      source.split('typeof settings.').length - 1,
      0,
      name + ' 不该再有手写的 typeof 三元 —— 那是第二份注入点判据',
    )
    assert.ok(source.includes('optional(rawSettings'), name + ' 必须经 optional() 归一')
  }
  // 条数钉住：两个 kit 一共七处（连接器五个 + 内联两个）。少一处就是漏归一。
  const total = Object.values(sources).reduce(
    (sum, source) => sum + source.split('optional(rawSettings').length - 1,
    0,
  )
  assert.equal(total, 7, '两个 kit 的注入点共七处，少一处就是漏归一')
})

/**
 * 动作 kit 与域取数里的同一处判据（第二轮）。
 *
 * 第一轮只清了两个 auth kit。动作 kit（`kits/skill-actions.ts` / `kits/expert-actions.ts`）与
 * `domain/market-state.ts` 的 `createDomainPager` 里还留着同一形状的手写三元，共八处：
 * 技能四个（`setBusy` / `showNotice` / `refresh` / `setConfirm`）、专家三个、
 * 分页器一个（`onError`）。
 *
 * 两处**刻意不换**，换成 `optional()` 就是改语义而不是归一：
 *   - `kits/expert-actions.ts` 的 `labelOf`：缺省值带真实逻辑（`textOf(row.name)`），
 *     `optional()` 只能表达「缺省返回常量」。
 *   - `domain/market-state.ts` 的 `onError` 原先是 `null` 缺省 + 下游 `if (onError !== null)`；
 *     本轮连下游判据一起去掉，因为归一后它恒为函数，留着 `!== null` 才是恒真死代码。
 */
test('动作 kit 与分页器也走 optional()，八处手写三元归零（含反向控制）', async () => {
  const read = (rel: string): string =>
    fs.readFileSync(new URL('../src/client/' + rel, import.meta.url), 'utf8')
  const sources = {
    'kits/skill-actions.ts': read('kits/skill-actions.ts'),
    'kits/expert-actions.ts': read('kits/expert-actions.ts'),
    'domain/market-state.ts': read('domain/market-state.ts'),
  }

  // 反向控制：先证明扫描器抓得住「抽之前」的形状，否则下面全绿是空转。
  const OLD_SHAPES = [
    "typeof opts.setBusy === 'function' ? opts.setBusy : function () {}",
    "typeof opts.showNotice === 'function' ? opts.showNotice : function () {}",
    "typeof opts.refresh === 'function' ? opts.refresh : function () {}",
    "typeof opts.setConfirm === 'function' ? opts.setConfirm : function () {}",
    "typeof opts.onError === 'function' ? opts.onError : null",
  ]
  const scanner = (source: string): number => source.split('typeof opts.').length - 1
  for (const shape of OLD_SHAPES) {
    assert.equal(scanner('var x = ' + shape), 1, '扫描器必须认得出这种旧形状：' + shape)
  }

  // 正向：三个文件里手写 typeof 三元只剩 `labelOf` 这一处例外。
  assert.equal(
    scanner(sources['kits/skill-actions.ts']),
    0,
    'kits/skill-actions.ts 的四个注入点应全部经 optional() 归一',
  )
  assert.equal(
    scanner(sources['kits/expert-actions.ts']),
    1,
    'kits/expert-actions.ts 只许剩 labelOf 一处——它的缺省值带逻辑，optional() 表达不了',
  )
  assert.ok(
    sources['kits/expert-actions.ts'].includes('typeof opts.labelOf'),
    '剩下的那一处必须就是 labelOf',
  )
  assert.equal(
    scanner(sources['domain/market-state.ts']),
    0,
    'domain/market-state.ts 的 onError 应经 optional() 归一',
  )

  // 条数钉住：三个文件共七处 `optional(rawOpts|opts ...)`（技能卸载已取消确认框，不再注入 setConfirm）。
  const total = Object.values(sources).reduce(
    (sum, source) => sum + (source.match(/optional\((?:rawOpts|opts\b)/g)?.length ?? 0),
    0,
  )
  assert.equal(total, 7, '技能三个 + 专家三个 + 分页器一个，共七处')

  // 分页器的下游判据必须一起去掉：归一后 `onError` 恒为函数，`!== null` 是恒真死代码，
  // 留着会让后来的人以为「onError 可能为 null」，于是又在别处补一份三元。
  assert.equal(
    sources['domain/market-state.ts'].split('onError !== null').length - 1,
    0,
    'onError 归一后下游不许再判 null —— 那是恒真判据，也是第二份「有没有注入」的口径',
  )
  assert.ok(
    sources['domain/market-state.ts'].includes('onError(error)'),
    '失败出口要真的调用 onError',
  )
})

test('onError 归一后「没注入」与「注入了」在行为上等价：都只返回 false，都不抛', async () => {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const createDomainPager = loaded.exports.__internals.createDomainPager as (
    options: Record<string, unknown>,
  ) => { loadMore: (kind: string) => Promise<boolean> }

  const make = (onError: ((error: Error) => void) | undefined) => {
    const state = { loading: false, pages: 0 }
    const options: Record<string, unknown> = {
      readDomain: () => ({ phase: 'ready', groups: [], hasMore: true, page: 1 }),
      readProviderIds: () => ['a'],
      readLoading: () => state.loading,
      setLoading: (value: boolean) => {
        state.loading = value
      },
      loadPage: async () => {
        state.pages += 1
        throw new Error('boom')
      },
    }
    if (onError !== undefined) options.onError = onError
    return { pager: createDomainPager(options), state }
  }

  // 没注入：不抛、返回 false、loading 收干净。
  const silent = make(undefined)
  assert.equal(await silent.pager.loadMore('expert'), false)
  assert.equal(silent.state.loading, false)

  // 注入了：同样返回 false，但错误真的交到调用方手上。
  const seen: string[] = []
  const noisy = make((error) => {
    seen.push(error.message)
  })
  assert.equal(await noisy.pager.loadMore('expert'), false)
  assert.deepEqual(seen, ['boom'], '注入了就必须收到，归一不许把回调吞掉')
  assert.equal(noisy.state.loading, false)
})
