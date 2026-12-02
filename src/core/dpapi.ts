/**
 * src/core/dpapi.ts — Windows DPAPI 子进程调用的唯一实现。
 *
 * 这不是普通工具函数，而是一条安全边界：
 *   1. `dpapiChildEnv()` 的显式白名单决定了宿主进程中的 API Key 不会被子进程看见；
 *   2. PowerShell 脚本里 `-EncodedCommand` 的构造、`BZ_DPAPI_FAILED` 标记、
 *      `BZ_DPAPI_OK:` 前缀与输出行的反向扫描属于同一协议的三个端，只允许保留唯一实现；
 *   3. `protect` 与 `unprotect` 共用同一个 `runDpapi(mode, blob)`，杜绝静默分叉。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const DPAPI_OK_PREFIX = 'BZ_DPAPI_OK:'
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

type DpapiMode = 'protect' | 'unprotect'

/**
 * 找真正的 powershell.exe。
 *
 * 优先使用 `SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` 绝对路径，
 * 避免 PATH 解析被劫持；找不到时才退回裸名字。
 */
function powershellExe(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(direct) ? direct : 'powershell.exe'
}

/**
 * 显式白名单构造子进程环境：宿主进程环境里往往带着模型 API Key，
 * 调系统 DPAPI 的子进程绝不需要看见它们。
 *
 * 严禁展开整个 `process.env`，仅传递 PowerShell 启动必需的环境变量。
 */
function dpapiChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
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
  ] as const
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
 * `mode` 只影响脚本里的方法名与错误文案；其余（环境白名单、编码方式、输出标记、
 * 反向扫描、base64 校验）两模式完全共用。
 */
function runDpapi(mode: DpapiMode, blob: Buffer): Promise<Buffer> {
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
    const chunks: Buffer[] = []
    const errChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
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
export function protectWithDpapi(blob: Buffer): Promise<Buffer> {
  return runDpapi('protect', blob)
}

/** 用当前 Windows 用户的作用域解开一段密文（DPAPI Unprotect）。 */
export function unprotectWithDpapi(blob: Buffer): Promise<Buffer> {
  return runDpapi('unprotect', blob)
}
