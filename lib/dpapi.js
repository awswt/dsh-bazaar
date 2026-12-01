/**
 * lib/dpapi.js — Windows DPAPI 子进程调用的唯一实现。
 *
 * 抽之前这段在 `lib/secret-seal.js` 与 `lib/providers/doubao/cookies.js` 各写一遍
 * （`powershellExe` / `dpapiChildEnv` / PowerShell 脚本 + spawn + 输出解析，约 85 行 ×2），
 * 两份只差两处：`secret-seal` 支持 protect 与 unprotect，豆包只解不开；以及错误文案。
 *
 * 这不该有两份，因为**它不是普通工具函数，是一条安全边界**：
 *
 *   1. `dpapiChildEnv()` 的白名单决定了宿主进程的 `DEEPSEEK_API_KEY` 之类会不会被
 *      子进程看见。抄两份意味着「有一次只改了一边」，从此一条路径泄环境、另一条不泄——
 *      而这种不对称在任何一次手工测试里都看不出来（你只会在其中一条路径上跑）。
 *   2. PowerShell 脚本里 `-EncodedCommand` 的构造、`BZ_DPAPI_FAILED` 的标记、
 *      `BZ_DPAPI_OK:` 前缀与输出行的反向扫描，是**同一段协议的三个端**。改一处漏一处，
 *      症状是「另一条路径的解密开始随机返回垃圾 base64」，而不是报错。
 *   3. 两份实现各自只在 `platform === 'win32'` 时才被执行，平时不跑——所以分叉不会
 *      在日常测试里暴露，只会在某个用户机器上炸。
 *
 * 口径上的一处取舍：`unprotect` 与 `protect` 共用同一个 `runDpapi(mode, blob)`，
 * 因为两段脚本除 `ProtectedData::Protect` / `::Unprotect` 一个词以外逐字相同——
 * 分成两个函数就是把「只改一边」的机会重新造出来。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const DPAPI_OK_PREFIX = 'BZ_DPAPI_OK:'
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * 找真正的 powershell.exe。
 *
 * 优先用 `SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` 的绝对路径：
 * DPAPI 子进程要读当前用户的密钥容器，走 PATH 解析有被劫持的风险，也让「为什么
 * 这台机器解不开」多一个排查维度。找不到才退回裸名字。
 */
function powershellExe() {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(direct) ? direct : 'powershell.exe'
}

/**
 * 显式白名单构造子进程环境：宿主进程环境里往往带着模型 API Key，
 * 调系统 DPAPI 的子进程绝不需要看见它们。
 *
 * 白名单只增不减地覆盖 PowerShell 启动本身要用的变量（`SystemRoot` / `ComSpec` /
 * `TEMP` / `USERPROFILE` 等）。**不要**为了「省事」把整个 `process.env` 传下去：
 * 那等于把宿主的全部密钥交给一个只为解一段密文而起的进程。
 */
function dpapiChildEnv() {
  const env = {}
  const allow = [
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
  ]
  for (const name of allow) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  if (env.SystemRoot === undefined && env.windir !== undefined) env.SystemRoot = env.windir
  return env
}

/**
 * 跑一次 DPAPI。
 *
 * `mode` 只影响脚本里那一个方法名与错误文案；其余（环境白名单、编码方式、输出标记、
 * 反向扫描、base64 校验）两模式必须逐字相同，所以只有这一个函数。
 *
 * @param {'protect'|'unprotect'} mode
 * @param {Buffer} blob
 * @returns {Promise<Buffer>}
 */
function runDpapi(mode, blob) {
  const method = mode === 'protect' ? 'Protect' : 'Unprotect'
  const label = mode === 'protect' ? '加密' : '解密'
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    'try {',
    `  $out = [System.Security.Cryptography.ProtectedData]::${method}($bytes, $null, $scope)`,
    '} catch [System.Security.Cryptography.CryptographicException] {',
    "  [Console]::Out.Write('BZ_DPAPI_FAILED')",
    '  exit 3',
    '}',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`,
  ].join('\r\n')
  const encoded = Buffer.from(ps, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    const child = spawn(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        env: dpapiChildEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    const chunks = []
    const errChunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => errChunks.push(chunk))
    child.once('error', (error) => reject(error))
    child.once('close', (code) => {
      const stdout = Buffer.concat(chunks).toString('utf8')
      const stderr = Buffer.concat(errChunks).toString('utf8')
      /*
       * 反向扫描输出行：PowerShell 会在正常输出前后掺进横幅、进度、警告（`#` 与 `<`
       * 开头）。只认「能 base64 解码且长度非零」的那一行；`BZ_DPAPI_FAILED` 一出现
       * 立即判失败，因为它是脚本自己的显式拒绝标记，不该被后面的任何行覆盖。
       */
      for (const line of stdout.split(/\r?\n/).reverse()) {
        const candidate = line.trim()
        if (candidate === '' || candidate.startsWith('#') || candidate.startsWith('<')) continue
        if (candidate === 'BZ_DPAPI_FAILED') {
          reject(
            new Error(
              'Windows DPAPI 拒绝解开该密文：可能是别的 Windows 用户写入的，或密钥容器已损坏',
            ),
          )
          return
        }
        const payload = candidate.startsWith(DPAPI_OK_PREFIX)
          ? candidate.slice(DPAPI_OK_PREFIX.length)
          : candidate
        if (!BASE64_PATTERN.test(payload) || payload.length % 4 !== 0) continue
        const decoded = Buffer.from(payload, 'base64')
        if (decoded.length > 0) {
          resolve(decoded)
          return
        }
      }
      reject(
        new Error(
          `DPAPI ${label}失败 (code=${code}): ${stderr.slice(-300) || stdout.slice(0, 200)}`,
        ),
      )
    })
    child.stdin.end(blob.toString('base64'))
  })
}

/** 用当前 Windows 用户的作用域加密一段字节（DPAPI Protect）。 */
export function protectWithDpapi(blob) {
  return runDpapi('protect', blob)
}

/** 用当前 Windows 用户的作用域解开一段密文（DPAPI Unprotect）。 */
export function unprotectWithDpapi(blob) {
  return runDpapi('unprotect', blob)
}
