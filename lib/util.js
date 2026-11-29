import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim())
  return path.join(os.homedir(), '.dsh')
}

export function expandHome(value) {
  if (typeof value !== 'string') return value
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function mask(value, visible = 4) {
  const text = String(value ?? '')
  if (text.length <= visible * 2) return '*'.repeat(Math.max(2, text.length))
  return `${text.slice(0, visible)}…${text.slice(-visible)}`
}

export function nowIso() {
  return new Date().toISOString()
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

export async function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * `fs.rename` with a bounded retry for Windows' transient sharing refusals.
 *
 * POSIX lets `rename()` replace an empty directory and never reports a sharing
 * violation. Windows reports `EPERM`/`EBUSY`/`EACCES`/`ENOTEMPTY` whenever any
 * handle is still open on the source or the destination — which happens
 * routinely right after a delete and while another reader (an editor, a
 * scanner, another install) holds the file. Those refusals are retryable, so
 * retry with a growing delay instead of failing an operation that would
 * succeed a moment later. Any other error, and the last attempt's error, are
 * rethrown unchanged so callers still see the real code.
 */
export async function renameWithRetry(from, to, options = {}) {
  const attempts = Number.isFinite(Number(options.attempts)) ? Math.max(1, Number(options.attempts)) : 6
  const step = Number.isFinite(Number(options.stepMs)) ? Math.max(0, Number(options.stepMs)) : 20
  // 测试注入点（与 `providers.<id>.fetchImpl` 同一套约定）：不注入就直连真实 fs。
  // 没有这个口子，「重试确实发生了」只能靠制造真实的 Windows 共享冲突来验，验不了。
  const rename = typeof options.rename === 'function' ? options.rename : fs.rename
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      lastError = error
      const code = error?.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'ENOTEMPTY') throw error
      await new Promise((resolve) => setTimeout(resolve, step * (attempt + 1)))
    }
  }
  throw lastError
}

export async function writeJsonAtomic(file, value) {
  await ensureDir(path.dirname(file))
  const temp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await renameWithRetry(temp, file)
}

/**
 * Delete one file, treating "already gone" as success.
 *
 * 缓存失效必须连磁盘快照一起删：只清内存会留下一个「看起来还新鲜」的文件，
 * 下一次 load 照旧读回来 —— 于是 invalidate() 名义上生效、实际什么都没变，
 * 要等到 TTL 过期才自愈。删除失败（Windows 上文件仍被占用）不抛错，只返回
 * false 让调用方决定要不要记日志：缓存删不掉不是错误，TTL 会兜住。
 */
export async function removeFileQuietly(file) {
  if (typeof file !== 'string' || file === '') return false
  try {
    await fs.unlink(file)
    return true
  } catch {
    return false
  }
}

export function truncate(text, maxChars) {
  const source = String(text ?? '')
  if (source.length <= maxChars) return { text: source, truncated: false }
  const cut = source.lastIndexOf('\n', maxChars)
  const end = cut > maxChars * 0.6 ? cut : maxChars
  return {
    text: `${source.slice(0, end)}\n\n[truncated at ${maxChars} characters]`,
    truncated: true,
  }
}

export function safeJoin(root, relative) {
  const base = path.resolve(root)
  const target = path.resolve(base, relative)
  const normalizedBase = process.platform === 'win32' ? base.toLowerCase() : base
  const normalizedTarget = process.platform === 'win32' ? target.toLowerCase() : target
  const prefix = normalizedBase.endsWith(path.sep) ? normalizedBase : `${normalizedBase}${path.sep}`
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(prefix) ? target : undefined
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function isExpired(expiresAt, now = Date.now()) {
  const value = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number(expiresAt)
  return !Number.isFinite(value) || value <= now
}
