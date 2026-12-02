import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CODES, unknownProviderFailure } from '../dist/provider/errors.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(root, rel), 'utf8')

/** 那六个曾经各自拼一遍未注册信封的文件。 */
const CONSUMERS = [
  'src/provider/domains.ts',
  'src/provider/status.ts',
  'src/provider/active-set.ts',
  'src/provider/dispatch.ts',
  'src/provider/routes.ts',
  'src/provider/registry.ts',
]

/**
 * 「谁自己拼了一遍未注册文案」的判据。
 *
 * 钉的是那两句只有手拼才会出现的中文：`未注册（当前已注册：` 与 `，可用 providers 动作重新
 * 列举`。不钉 `未注册` 这个词本身——注释与说明性文案里正常会用到它，钉词会把 JSDoc 判成违规
 * （`src/provider/errors.ts` 自己的说明就会中招）。
 */
function handRolled(source: string): string[] {
  const found: string[] = []
  for (const [index, line] of source.split('\n').entries()) {
    const trimmed = line.trim()
    if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue
    if (line.includes('未注册（当前已注册：')) found.push(`${index + 1} 手拼已注册清单`)
    if (line.includes('，可用 providers 动作重新列举')) found.push(`${index + 1} 手拼动作提示`)
  }
  return found
}

test('未注册信封：码、文案、信封字段由 unknownProviderFailure 一处给出', () => {
  const plain = unknownProviderFailure('ghost', ['workbuddy', 'demo'])
  assert.equal(plain.ok, false)
  assert.equal(plain.code, CODES.PROVIDER_UNKNOWN)
  assert.equal(plain.providerId, 'ghost')
  assert.deepEqual(plain.registered, ['workbuddy', 'demo'])
  // 文案里必须带出可选项，否则工具入口只透出 code + message 时调用方看不到该改成什么。
  assert.match(plain.message, /"ghost"/)
  assert.match(plain.message, /workbuddy, demo/)
  // 没有 hint 的场合不该凭空指路：设置页的 enabled 探询只是问「这家注册了吗」。
  assert.equal(plain.message.includes('可用 providers 动作重新列举'), false, plain.message)

  const hinted = unknownProviderFailure('ghost', ['workbuddy'], { hint: true })
  assert.match(hinted.message, /可用 providers 动作重新列举/)
})

test('未注册信封：三个开关覆盖了此前五处的全部差异', () => {
  // list:false —— 派发与写活跃集的文案已经点了具体字段，再列一串 id 是噪声，但信封要留清单。
  const quiet = unknownProviderFailure('ghost', ['a'], { list: false })
  assert.equal(quiet.message, 'provider "ghost" 未注册')
  assert.deepEqual(quiet.registered, ['a'])

  // subject —— 带下标的场合由调用方给全串，本函数不该知道 activeProviders[1] 这种上下文。
  const indexed = unknownProviderFailure('ghost', ['a'], {
    subject: 'activeProviders[1] = "ghost"',
    list: false,
    details: { field: 'activeProviders[1]' },
  })
  assert.equal(indexed.message, 'activeProviders[1] = "ghost" 未注册')
  assert.equal(indexed.field, 'activeProviders[1]')
  assert.equal(indexed.providerId, 'ghost')

  // 没有清单（注册表的最小形态）：不进文案、不进信封，也不留一个空的 registered。
  const minimal = unknownProviderFailure('ghost')
  assert.equal(minimal.message, 'provider "ghost" 未注册')
  assert.equal(Object.hasOwn(minimal, 'registered'), false)

  // 空清单要写成「无」，不能落成一行空白括号。
  assert.equal(
    unknownProviderFailure('ghost', []).message,
    'provider "ghost" 未注册（当前已注册：无）',
  )
})

test('未注册信封：入参不被改写，清单是副本', () => {
  const ids = ['a', 'b']
  const failure = unknownProviderFailure('ghost', ids)
  ids.push('c')
  assert.deepEqual(failure.registered, ['a', 'b'], '信封不该拿到活引用')
  assert.notEqual(failure.registered, ids)
})

test('未注册信封只有 errors.ts 一处声明，六个消费方都不再手拼', () => {
  const errors = read('src/provider/errors.ts')
  assert.equal(errors.split('export function unknownProviderFailure(').length - 1, 1)

  for (const rel of CONSUMERS) {
    const source = read(rel)
    assert.deepEqual(handRolled(source), [], `${rel} 又自己拼了一遍未注册文案`)
    if (rel === 'src/provider/errors.ts') continue
    // 每个消费方都必须经这个函数，或者根本不产出未注册信封（registry 的 minimum 形态除外）。
    assert.match(source, /unknownProviderFailure/, `${rel} 应该调 unknownProviderFailure`)
  }

  // 反向控制：拿抽之前那几段手拼文本跑同一套判据，扫描器必须抓得住。
  const legacy = ["      ' 未注册（当前已注册：' +", "      '，可用 providers 动作重新列举）',"]
  const caught = legacy.flatMap((line) => handRolled(line))
  assert.equal(caught.length, 2, '扫描器抓不到手拼文案，这条用例就是空转')
})
