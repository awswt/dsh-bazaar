import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { messageOf } from '../dist/core/util.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

test('messageOf：Error 取 message，空 message 退回 name', () => {
  assert.equal(messageOf(new Error('上游 503')), '上游 503')
  assert.equal(messageOf(new TypeError('bad')), 'bad')
  // `new Error('')` 不该产出空串——界面上「保存失败：」比「保存失败：Error」更难查。
  assert.equal(messageOf(new Error('')), 'Error')
})

test('messageOf：null / undefined 给 fallback，不再产出 "null" / "undefined"', () => {
  assert.equal(messageOf(null), 'unknown error')
  assert.equal(messageOf(undefined), 'unknown error')
  assert.equal(messageOf(null, ''), '')
  assert.equal(messageOf(undefined, '连接失败'), '连接失败')
  // 反向控制：旧实现正是这两条会产出下面这种字面量，而 `test/connector-credentials.test.mjs:66`
  // 把 'null' 与 '[object Object]' 列进了「六类真实事故值」的拒绝清单。
  const legacy = (error: unknown): string =>
    error instanceof Error ? error.message : String(error)
  assert.equal(legacy(null), 'null')
  assert.equal(String(null), 'null')
})

test('messageOf：字符串原样返回，不做二次包装', () => {
  assert.equal(messageOf('boom'), 'boom')
  assert.equal(messageOf(''), '')
})

test('messageOf：0 与 false 是值不是空值', () => {
  assert.equal(messageOf(0), '0')
  assert.equal(messageOf(false), 'false')
  // 反向控制：`String(value || fallback)` 那种写法会把合法的 0 换成 fallback（`0 || 'x'` 是 'x'）。
  // 用变量而不是字面量，否则 eslint 的 no-constant-binary-expression 会把它当死代码。
  const zero: number = 0
  assert.equal(String(zero || 'fallback'), 'fallback', '用 `||` 兜底会把合法的 0 换成 fallback')
})

test('messageOf：裸对象不产出 [object Object]，先看 message 再看 code', () => {
  assert.equal(messageOf({ message: 'm', code: 'C' }), 'm')
  assert.equal(messageOf({ code: 'BAZAAR_HOST_DENIED' }), 'BAZAAR_HOST_DENIED')
  const bare = messageOf({ a: 1 })
  assert.match(bare, /"a":1/, '没有 message/code 的对象应尽量给出可读内容')
  assert.doesNotMatch(bare, /\[object Object\]/)
})

test('messageOf：循环引用不许抛，退回键名列表', () => {
  const cyclic: { stage: string; self?: unknown } = { stage: 'connect' }
  cyclic.self = cyclic
  const text = messageOf(cyclic)
  assert.equal(typeof text, 'string')
  assert.notEqual(text, '[object Object]')
  assert.match(text, /stage/, '至少要说出有哪些字段，否则日志里等于没有信息')
})

test('messageOf：超长错误对象截断，不把日志刷满', () => {
  const huge = { payload: 'x'.repeat(1000) }
  const text = messageOf(huge)
  assert.ok(text.length <= 201, `截断后长度应 ≤201，实际 ${text.length}`)
  assert.match(text, /…$/)
})

/**
 * 反向控制的第二种形态：静态扫描。归一函数抽出来之后，只要还有一处本地 `messageOf`
 * 或者一处内联三元，同一个入参就还能得到不同文案——而这类重复不会自己报错。
 */
test('仓库里不再有第二份错误文案归一实现', () => {
  const legacyInline = 'error instanceof Error ? error.message : String(error)'
  const targets = [
    'src/core/bundle.ts',
    'src/core/connector-credentials.ts',
    'src/core/connector-flow.ts',
    'src/core/connector.ts',
    'src/core/connectors.ts',
    'src/index.ts',
    'src/core/session.ts',
    'src/core/skill-install.ts',
    'src/core/util.ts',
    'src/core/wb-accounts.ts',
    'src/core/wb-login.ts',
    'src/core/webui.ts',
    'src/providers/workbuddy/connector-catalog.ts',
    'src/providers/workbuddy/connector-plugins.ts',
    'src/providers/workbuddy/index.ts',
    'src/providers/workbuddy/market.ts',
  ]
  const offenders: string[] = []
  for (const rel of targets) {
    const lines = readFileSync(path.join(root, rel), 'utf8').split('\n')
    lines.forEach((line, index) => {
      // 注释里可以引用旧写法（`src/core/util.ts` 的 JSDoc 就用表格列出过它），只判真代码。
      const trimmed = line.trim()
      if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return
      if (line.includes(legacyInline)) offenders.push(`${rel}:${index + 1} 内联错误三元`)
      if (/^function messageOf\s*\(/.test(line) && rel !== 'src/core/util.ts') {
        offenders.push(`${rel}:${index + 1} 本地又定义了一份 messageOf`)
      }
      if (/String\(error \?\? ''\)/.test(line)) offenders.push(`${rel}:${index + 1} 第三种空值口径`)
    })
  }
  assert.deepEqual(
    offenders,
    [],
    `错误文案归一必须只有 src/core/util.ts 一处：\n${offenders.join('\n')}`,
  )

  // 反向控制的另一半：拿真违规文本跑同一套判据，确认扫描器抓得住。
  const probe = [
    'const m = error instanceof Error ? error.message : String(error)',
    'function messageOf(error) {',
    "const m2 = String(error ?? '')",
  ]
  const caught = probe.filter(
    (line) =>
      line.includes(legacyInline) ||
      /^function messageOf\s*\(/.test(line) ||
      /String\(error \?\? ''\)/.test(line),
  )
  assert.equal(caught.length, 3, '扫描器抓不到真违规，这条用例就是空转')
})
