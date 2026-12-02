import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface RenameRetryOptions {
  attempts?: number
  stepMs?: number
  rename?: (from: string, to: string) => Promise<void>
}

export interface TruncateResult {
  text: string
  truncated: boolean
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function resolveDshHome(): string {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim())
  return path.join(os.homedir(), '.dsh')
}

export function expandHome(value: string): string
export function expandHome<T>(value: T): T
export function expandHome(value: unknown): unknown {
  if (typeof value !== 'string') return value
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2))
  }
  return value
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function mask(value: unknown, visible = 4): string {
  const text = String(value ?? '')
  if (text.length <= visible * 2) return '*'.repeat(Math.max(2, text.length))
  return `${text.slice(0, visible)}…${text.slice(-visible)}`
}

export function nowIso(): string {
  return new Date().toISOString()
}

/**
 * 把「抛出来的东西」折成一句人话。
 *
 * 归一规则（fallback 只在入参是 null/undefined 时生效，默认 'unknown error'）：
 * - Error -> message；message 为空时退回 name
 * - 字符串 -> 原样
 * - 其它对象 -> 先看 message，再看 code，最后退化到 JSON 片段（绝不产出 [object Object]）
 * - 数字/布尔 -> String()
 */
export function messageOf(error: unknown, fallback = 'unknown error'): string {
  if (error instanceof Error) return error.message !== '' ? error.message : error.name
  if (typeof error === 'string') return error
  if (error === null || error === undefined) return fallback
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>
    if (typeof record.message === 'string' && record.message !== '') return record.message
    if (typeof record.code === 'string' && record.code !== '') return record.code
    try {
      const json = JSON.stringify(error)
      if (typeof json === 'string' && json !== '{}') {
        return json.length > 200 ? json.slice(0, 200) + '…' : json
      }
    } catch {
      // 循环引用：用键名列表兜底。
    }
    const keys = Object.keys(error)
    return keys.length === 0
      ? Object.prototype.toString.call(error)
      : 'object{' + keys.slice(0, 4).join(',') + '}'
  }
  return String(error)
}

/**
 * 拼绝对 URL：base 去掉尾斜杠、relative 去掉头斜杠，中间一个 /。
 * 绝对 URL（http:// / https:// 开头）原样返回。
 */
export function joinUrl(base: string, relative: string): string {
  if (/^https?:\/\//i.test(relative)) return relative
  return `${String(base).replace(/\/+$/, '')}/${String(relative).replace(/^\/+/, '')}`
}

/** 翻页参数归一：page 落成 >=1 的整数，缺省/非数字一律用 fallback。 */
export function clampPage(value: unknown, fallback = 1): number {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : fallback
}

/** 每页条数归一：pageSize 落成 1..max 的整数，缺省/非数字一律用 fallback。 */
export function clampPageSize(value: unknown, fallback = 12, max = 100): number {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (Number.isFinite(n) === false) return fallback
  return Math.min(Math.max(1, Math.floor(n)), Math.max(1, Math.floor(max)))
}

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
}

export async function readJson<T = unknown>(file: string): Promise<T | undefined>
export async function readJson<T>(file: string, fallback: T): Promise<T>
export async function readJson<T = unknown>(file: string, fallback?: T): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

/**
 * fs.rename with a bounded retry for Windows' transient sharing refusals
 * (EPERM / EBUSY / EACCES / ENOTEMPTY). ENOENT and other errors are rethrown immediately.
 */
export async function renameWithRetry(
  from: string,
  to: string,
  options: RenameRetryOptions = {},
): Promise<void> {
  const attempts = Number.isFinite(Number(options.attempts))
    ? Math.max(1, Number(options.attempts))
    : 6
  const step = Number.isFinite(Number(options.stepMs)) ? Math.max(0, Number(options.stepMs)) : 20
  const rename = typeof options.rename === 'function' ? options.rename : fs.rename
  let lastError: unknown = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      lastError = error
      const code = errorCodeOf(error)
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'ENOTEMPTY') {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, step * (attempt + 1)))
    }
  }
  throw lastError
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await ensureDir(path.dirname(file))
  const temp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await renameWithRetry(temp, file)
}

/** Delete one file, treating "already gone" as success. */
export async function removeFileQuietly(file: unknown): Promise<boolean> {
  if (typeof file !== 'string' || file === '') return false
  try {
    await fs.unlink(file)
    return true
  } catch {
    return false
  }
}

export function truncate(text: unknown, maxChars: number): TruncateResult {
  const source = String(text ?? '')
  if (source.length <= maxChars) return { text: source, truncated: false }
  const cut = source.lastIndexOf('\n', maxChars)
  const end = cut > maxChars * 0.6 ? cut : maxChars
  return {
    text: `${source.slice(0, end)}\n\n[truncated at ${maxChars} characters]`,
    truncated: true,
  }
}

export function safeJoin(root: string, relative: string): string | undefined {
  const base = path.resolve(root)
  const target = path.resolve(base, relative)
  const normalizedBase = process.platform === 'win32' ? base.toLowerCase() : base
  const normalizedTarget = process.platform === 'win32' ? target.toLowerCase() : target
  const prefix = normalizedBase.endsWith(path.sep) ? normalizedBase : `${normalizedBase}${path.sep}`
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(prefix)
    ? target
    : undefined
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isExpired(expiresAt: unknown, now = Date.now()): boolean {
  const value = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number(expiresAt)
  return !Number.isFinite(value) || value <= now
}
