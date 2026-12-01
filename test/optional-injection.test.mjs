import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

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

async function loadOptional() {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const internals = loaded.exports.__internals
  assert.equal(typeof internals.optional, 'function', 'optional 应该被导出')
  return internals.optional
}

test('给了函数就原样返回，不包壳、不丢 this', async () => {
  const optional = await loadOptional()
  const fn = function () {
    return 'called'
  }
  const picked = optional({ refresh: fn }, 'refresh')
  assert.equal(picked, fn, '必须同一个引用，包一层会丢掉调用方的闭包与 identity')
  assert.equal(picked(), 'called')
})

test('没给、给 null、给非函数：一律降级成空实现，不抛', async () => {
  const optional = await loadOptional()
  // 反向控制：先证明「不归一」真的会炸——拿 undefined 直接调用是 TypeError。
  const missing = {}
  assert.throws(function () {
    missing.refresh()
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
  assert.equal(optional({ getCurrent: function () {} }, 'getCurrent', null)(), undefined)
  // 反向控制：默认值只在「没注入」时生效，注入的返回值不许被替换掉。
  const truthy = optional(
    {
      getCurrent: function () {
        return 'mine'
      },
    },
    'getCurrent',
    null,
  )
  assert.equal(truthy(), 'mine')
})

test('两个 auth kit 都走同一处归一，没有第二份 typeof 三元（含反向控制）', async () => {
  const read = function (name) {
    return fs.readFileSync(new URL('../lib/client/' + name, import.meta.url), 'utf8')
  }
  const sources = {
    '25-connector-auth.js': read('25-connector-auth.js'),
    '27-inline-auth.js': read('27-inline-auth.js'),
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
    assert.ok(source.includes('optional(settings'), name + ' 必须经 optional() 归一')
  }
  // 条数钉住：两个 kit 一共七处（连接器五个 + 内联两个）。少一处就是漏归一。
  const total = Object.values(sources).reduce(function (sum, source) {
    return sum + source.split('optional(settings').length - 1
  }, 0)
  assert.equal(total, 7, '两个 kit 的注入点共七处，少一处就是漏归一')
})
