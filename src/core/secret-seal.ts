/**
 * src/core/secret-seal.ts — 插件本地认证票据的静态加密封装。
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
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import { protectWithDpapi, unprotectWithDpapi } from './dpapi.js'
import { renameWithRetry } from './util.js'

const SEAL_VERSION = 1
const SEAL_ALG = 'aes-256-gcm'

export interface SealedEnvelope {
  v: 1
  alg: 'aes-256-gcm'
  iv: string
  tag: string
  data: string
}

export type DpapiTransform = (blob: Buffer) => Promise<Buffer>

export interface MasterKeyOptions {
  useDpapi?: boolean
  protect?: DpapiTransform
  unprotect?: DpapiTransform
}

export interface SealOptions extends MasterKeyOptions {
  keyDir?: string
}

const keyCache = new Map<string, Buffer>()
const keyInflight = new Map<string, Promise<Buffer>>()

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

async function writeAtomicPrivate(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const temp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`
  await fs.writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
  await renameWithRetry(temp, filePath)
}

/**
 * 为指定存储根目录获取/初始化 32 字节 AES-256-GCM 主密钥。
 * Windows 下使用 DPAPI 密封并写入 `.vault-key.dpapi`；非 Windows 写入 `0600` 权限 `.vault-key`。
 */
export async function ensureMasterKey(
  keyDir: string | undefined,
  options: MasterKeyOptions = {},
): Promise<Buffer> {
  const dir = path.resolve(String(keyDir ?? ''))
  if (dir === '') throw new Error('ensureMasterKey requires a keyDir')
  const useDpapi = options.useDpapi ?? process.platform === 'win32'
  const protect = typeof options.protect === 'function' ? options.protect : protectWithDpapi
  const unprotect = typeof options.unprotect === 'function' ? options.unprotect : unprotectWithDpapi
  const keyFile = path.join(dir, useDpapi ? '.vault-key.dpapi' : '.vault-key')

  const cached = keyCache.get(keyFile)
  if (cached !== undefined && existsSync(keyFile)) return cached

  const pending = keyInflight.get(keyFile)
  if (pending !== undefined) return pending

  const task = (async (): Promise<Buffer> => {
    try {
      const existing = await fs.readFile(keyFile, 'utf8')
      const rawBuf = Buffer.from(existing.trim(), 'base64')
      const key = useDpapi ? await unprotect(rawBuf) : rawBuf
      if (key.length !== 32) throw new Error('invalid vault master key length')
      keyCache.set(keyFile, key)
      return key
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') {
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
export function isSealedEnvelope(value: unknown): value is SealedEnvelope {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    record.v === SEAL_VERSION &&
    record.alg === SEAL_ALG &&
    typeof record.iv === 'string' &&
    typeof record.tag === 'string' &&
    typeof record.data === 'string'
  )
}

/** 用 AES-256-GCM 密封任意可 JSON 序列化的凭据对象。 */
export async function sealJson(value: unknown, options: SealOptions = {}): Promise<SealedEnvelope> {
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
export async function unsealJson<T = unknown>(
  envelope: unknown,
  options: SealOptions = {},
): Promise<T> {
  if (!isSealedEnvelope(envelope)) throw new Error('invalid sealed credential envelope')
  const key = await ensureMasterKey(options.keyDir, options)
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const data = Buffer.from(envelope.data, 'base64')
  const decipher = createDecipheriv(SEAL_ALG, key, iv)
  decipher.setAuthTag(tag)
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()])
  return JSON.parse(decrypted.toString('utf8')) as T
}

/** 仅用于测试：清空进程内主密钥缓存（例如测试删除密钥文件后行为）。 */
export function clearMasterKeyCache(keyDir?: string): void {
  if (keyDir === undefined) {
    keyCache.clear()
    return
  }
  const dir = path.resolve(String(keyDir))
  keyCache.delete(path.join(dir, '.vault-key.dpapi'))
  keyCache.delete(path.join(dir, '.vault-key'))
}
