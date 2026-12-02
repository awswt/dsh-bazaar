/**
 * `src/core/dpapi.ts` 是 Windows DPAPI 子进程调用的唯一实现。
 *
 * 抽之前 `src/core/secret-seal.ts` 与 `src/providers/doubao/cookies.ts` 各写一遍
 * （powershell 绝对路径 / 环境白名单 / PowerShell 脚本 / spawn / 输出反向扫描），
 * 差一个 `Protect` 与 `Unprotect` 的方法名。这条路径只在 win32 上跑，平时不执行，
 * 所以分叉不会在日常测试里暴露——只会在某台机器上表现为「另一条路径的解密返回垃圾」，
 * 或者更糟：白名单只改了一边，从此一条路径泄宿主环境、另一条不泄。
 *
 * 本文件钉三件事：
 *   1. 五个内部符号只在 `src/core/dpapi.ts` 里声明一次；
 *   2. 两个调用方都从它 import，且没有把脚本/白名单抄回去；
 *   3. 环境白名单是显式列表，不是 `...process.env`（否则整个抽取的意义就没了）。
 *
 * 反向控制在第 4 条：拿抽之前那两份实现跑同一套判据，扫描器必须判不合格。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

const read = (relative: string): string => readFileSync(path.join(root, relative), 'utf8')

const OWNER = 'src/core/dpapi.ts'
const CONSUMERS = ['src/core/secret-seal.ts', 'src/providers/doubao/cookies.ts']

/** DPAPI 的五个内部符号：声明行只该出现在 `src/core/dpapi.ts`。 */
const INTERNAL = [
  'function powershellExe(',
  'function dpapiChildEnv(',
  'function runDpapi(',
  'const DPAPI_OK_PREFIX',
  'const BASE64_PATTERN',
]

/**
 * 一份源码里「自己声明了 DPAPI 内部实现」的证据。
 *
 * 判据是**声明**而不是出现：调用方当然要 import 名字，但那必须是
 * `import { unprotectWithDpapi } from '../../core/dpapi.js'` 这一行，不是 `function …(`。
 */
function inlineDpapi(source: string) {
  const declared = INTERNAL.filter((needle) => source.includes(needle))
  const scripts = (source.match(/DataProtectionScope\]::CurrentUser/g) ?? []).length
  const spawns = (source.match(/-EncodedCommand/g) ?? []).length
  const leakedEnv = source.includes('...process.env')
  return { declared, scripts, spawns, leakedEnv }
}

test('五个 DPAPI 内部符号只在 src/core/dpapi.ts 里声明一次', () => {
  const owner = read(OWNER)
  for (const needle of INTERNAL) {
    assert.equal(owner.includes(needle), true, `${OWNER} 应当声明 ${needle}`)
  }
  for (const file of CONSUMERS) {
    const evidence = inlineDpapi(read(file))
    assert.deepEqual(evidence.declared, [], `${file} 不应再声明 DPAPI 内部实现`)
    assert.equal(evidence.scripts, 0, `${file} 不应再内联 PowerShell DPAPI 脚本`)
    assert.equal(evidence.spawns, 0, `${file} 不应再自己拼 -EncodedCommand`)
  }
})

test('两个调用方都从 src/core/dpapi.ts 取实现，方向是单向的', () => {
  const seal = read('src/core/secret-seal.ts')
  assert.match(seal, /import \{ protectWithDpapi, unprotectWithDpapi \} from '\.\/dpapi\.js'/)
  const cookies = read('src/providers/doubao/cookies.ts')
  assert.match(cookies, /import \{ unprotectWithDpapi \} from '\.\.\/\.\.\/core\/dpapi\.js'/)

  // 反向：dpapi.ts 本身不许反过来 import 任何调用方（成环就等于没抽）。
  const owner = read(OWNER)
  assert.doesNotMatch(owner, /from '\.\/secret-seal\.js'/)
  assert.doesNotMatch(owner, /from '(?:\.|\.\.)\/providers\//)
})

test('环境白名单是显式列表，绝不把宿主环境整个递给子进程', () => {
  const owner = read(OWNER)
  assert.equal(
    owner.includes('...process.env'),
    false,
    '把 process.env 展开给 DPAPI 子进程等于把宿主的 API Key 一并交出去',
  )
  for (const name of [
    'SystemRoot',
    'windir',
    'SystemDrive',
    'ComSpec',
    'PATH',
    'PATHEXT',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    'OS',
    'PROCESSOR_ARCHITECTURE',
  ]) {
    assert.ok(owner.includes(`'${name}'`), `白名单少了 ${name}`)
  }
})

test('反向控制：抽之前那两份各自内联的实现，同一套判据必须判不合格', () => {
  /* 抽之前 `secret-seal` 的形态（节选到足以触发全部四个判据）。 */
  const legacySeal = [
    'function powershellExe() { return "powershell.exe" }',
    'function dpapiChildEnv() { return { ...process.env } }',
    'function runDpapi(mode, blob) {',
    "  const ps = '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser'",
    "  spawn('powershell.exe', ['-EncodedCommand', encoded])",
    '  return new Promise(() => {})',
    '}',
    'const DPAPI_OK_PREFIX = "BZ_DPAPI_OK:"',
    'const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/',
  ].join('\n')

  const evidence = inlineDpapi(legacySeal)
  assert.equal(evidence.declared.length, 5, '五个内部符号都该被抓到')
  assert.equal(evidence.scripts, 1)
  assert.equal(evidence.spawns, 1)
  assert.equal(evidence.leakedEnv, true, '展开 process.env 必须被判为泄露')

  /* 另一份只有解保护方向的旧实现：同样必须判不合格。 */
  const legacyCookies = [
    'export function unprotectWithDpapi(blob) {',
    "  const ps = '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser'",
    "  spawn(powershellExe(), ['-NoProfile', '-EncodedCommand', encoded])",
    '}',
  ].join('\n')
  const cookiesEvidence = inlineDpapi(legacyCookies)
  assert.equal(cookiesEvidence.scripts, 1)
  assert.equal(cookiesEvidence.spawns, 1)
})
