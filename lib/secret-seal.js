/**
 * lib/secret-seal.js — 插件本地认证票据的静态加密封装。
 *
 * 设计原则（要求「所有认证票据不在明文存储，仅加密存储」）：
 *   1. 每份落盘密文使用 AES-256-GCM（12 字节随机 IV + 16 字节认证标签），
 *      结构 `{ v: 1, alg: 'aes-256-gcm', iv, tag, data }`；
 *   2. Windows 下主密钥通过系统内置 Windows DPAPI（`DataProtectionScope.CurrentUser`，
 *      仅当前 Windows 登录用户可解）封装在 `.vault-key.dpapi`（0600），进程内缓存，
 *      磁盘上绝不出现明文主密钥、明文访问令牌、明文刷新令牌或用户身份字段；
 *   3. 调用系统 PowerShell 执行 DPAPI 时仅传递显式白名单环境变量，防止泄露宿主
 *      进程环境中的 API Key，且使用固定 System32 绝对路径；
 *   4. 非 Windows 环境退回 0600 权限的独立主密钥文件（`.vault-key`）配合 AES-256-GCM。
 */
import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import { renameWithRetry } from './util.js'

const SEAL_VERSION = 1
const SEAL_ALG = 'aes-256-gcm'
const DPAPI_OK_PREFIX = 'BZ_DPAPI_OK:'
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

const keyCache = new Map()
const keyInflight = new Map()

function powershellExe() {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(direct) ? direct : 'powershell.exe'
}

/**
 * 显式白名单构造子进程环境：宿主进程环境里往往带着 DEEPSEEK_API_KEY 等密钥，
 * 调系统 DPAPI 的子进程绝不需要看见它们。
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

function runDpapi(mode, blob) {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    'try {',
    `  $out = [System.Security.Cryptography.ProtectedData]::${mode === 'protect' ? 'Protect' : 'Unprotect'}($bytes, $null, $scope)`,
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
      for (const line of stdout.split(/\r?\n/).reverse()) {
        const candidate = line.trim()
        if (candidate === '' || candidate.startsWith('#') || candidate.startsWith('<')) continue
        if (candidate === 'BZ_DPAPI_FAILED') {
          reject(new Error('Windows DPAPI rejected the sealed vault key'))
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
          `DPAPI ${mode} failed (code=${code}): ${stderr.slice(-300) || stdout.slice(0, 200)}`,
        ),
      )
    })
    child.stdin.end(blob.toString('base64'))
  })
}

async function defaultProtect(raw) {
  return runDpapi('protect', raw)
}

async function defaultUnprotect(blob) {
  return runDpapi('unprotect', blob)
}

async function writeAtomicPrivate(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const temp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`
  await fs.writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
  await renameWithRetry(temp, filePath)
}

/**
 * 为指定存储根目录获取/初始化 32 字节 AES-256-GCM 主密钥。
 * Windows 下使用 DPAPI 密封并写入 `.vault-key.dpapi`；非 Windows 写入 `0600` 权限 `.vault-key`。
 */
export async function ensureMasterKey(keyDir, options = {}) {
  const dir = path.resolve(String(keyDir ?? ''))
  if (dir === '') throw new Error('ensureMasterKey requires a keyDir')
  const useDpapi = options.useDpapi ?? process.platform === 'win32'
  const protect = typeof options.protect === 'function' ? options.protect : defaultProtect
  const unprotect = typeof options.unprotect === 'function' ? options.unprotect : defaultUnprotect
  const keyFile = path.join(dir, useDpapi ? '.vault-key.dpapi' : '.vault-key')

  const cached = keyCache.get(keyFile)
  if (cached !== undefined && existsSync(keyFile)) return cached

  const pending = keyInflight.get(keyFile)
  if (pending !== undefined) return pending

  const task = (async () => {
    try {
      const existing = await fs.readFile(keyFile, 'utf8')
      const rawBuf = Buffer.from(existing.trim(), 'base64')
      const key = useDpapi ? await unprotect(rawBuf) : rawBuf
      if (key.length !== 32) throw new Error('invalid vault master key length')
      keyCache.set(keyFile, key)
      return key
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // 已存在的密钥损坏或被当前 Windows 用户之外的环境写入：明确报错而不是覆盖抹掉已有密文。
        throw error
      }
      const key = randomBytes(32)
      const stored = useDpapi ? await protect(key) : key
      await writeAtomicPrivate(keyFile, `${stored.toString('base64')}\n`)
      keyCache.set(keyFile, key)
      return key
    }
  })()

  keyInflight.set(keyFile, task)
  try {
    return await task
  } finally {
    keyInflight.delete(keyFile)
  }
}

/** 判断一个对象是否为本模块产出的密文信封。 */
export function isSealedEnvelope(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    value.v === SEAL_VERSION &&
    value.alg === SEAL_ALG &&
    typeof value.iv === 'string' &&
    typeof value.tag === 'string' &&
    typeof value.data === 'string'
  )
}

/** 用 AES-256-GCM 密封任意可 JSON 序列化的凭据对象。 */
export async function sealJson(value, options = {}) {
  const key = await ensureMasterKey(options.keyDir, options)
  const iv = randomBytes(12)
  const cipher = createCipheriv(SEAL_ALG, key, iv)
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8')
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    v: SEAL_VERSION,
    alg: SEAL_ALG,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  }
}

/** 解封由 `sealJson` 产出的密文信封。 */
export async function unsealJson(envelope, options = {}) {
  if (!isSealedEnvelope(envelope)) throw new Error('invalid sealed credential envelope')
  const key = await ensureMasterKey(options.keyDir, options)
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const data = Buffer.from(envelope.data, 'base64')
  const decipher = createDecipheriv(SEAL_ALG, key, iv)
  decipher.setAuthTag(tag)
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()])
  return JSON.parse(decrypted.toString('utf8'))
}

/** 仅用于测试：清空进程内主密钥缓存（例如测试删除密钥文件后行为）。 */
export function clearMasterKeyCache(keyDir) {
  if (keyDir === undefined) {
    keyCache.clear()
    return
  }
  const dir = path.resolve(String(keyDir))
  keyCache.delete(path.join(dir, '.vault-key.dpapi'))
  keyCache.delete(path.join(dir, '.vault-key'))
}
