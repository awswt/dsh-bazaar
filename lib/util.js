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

/**
 * 把「抛出来的东西」折成一句人话。
 *
 * 抽之前仓库里有 4 份同名 `messageOf`（`lib/connector.js:21`、`lib/connector-credentials.js:227`、
 * `lib/wb-accounts.js:12`、`lib/wb-login.js:81`）和 22 处内联的
 * `error instanceof Error ? error.message : String(error)`。实现完全一样，但**同一个入参
 * 会得到三种文案**，因为 `lib/connector-flow.js:159` 另写了一份 `String(error ?? '')`：
 *
 * | 入参          | 旧 `messageOf`    | 旧 `String(error ?? '')` |
 * | ------------- | ----------------- | ------------------------ |
 * | `null`        | `"null"`          | `""`                     |
 * | `undefined`   | `"undefined"`     | `""`                     |
 * | `{code:'X'}`  | `"[object Object]"` | `"[object Object]"`    |
 *
 * 前两行让一个空抛出的失败显示成「保存失败：null」——`test/connector-credentials.test.mjs:66`
 * 把 `'null'` 与 `'[object Object]'` 双双列进「六类真实事故值」的拒绝清单，说明这两种文案
 * 在本仓是被当成事故形态对待的，不应该由错误归一化自己批量生产。
 *
 * 归一规则（`fallback` 只在入参是 `null`/`undefined` 时生效，默认 `'unknown error'`）：
 * - `Error` → `message`；`message` 为空时退回 `name`（`new Error('')` 不该产出空串）
 * - 字符串 → 原样（已经是人话，不要包一层）
 * - 其它对象 → 先看 `message`，再看 `code`，最后退化到 JSON 片段（不是 `[object Object]`）
 * - 数字/布尔 → `String()`（`String(0)` 是 `'0'`，这里没有 `?? ''` 那种把 0 当空值的问题）
 */
export function messageOf(error, fallback = 'unknown error') {
  if (error instanceof Error) return error.message !== '' ? error.message : error.name
  if (typeof error === 'string') return error
  if (error === null || error === undefined) return fallback
  if (typeof error === 'object') {
    if (typeof error.message === 'string' && error.message !== '') return error.message
    if (typeof error.code === 'string' && error.code !== '') return error.code
    try {
      const json = JSON.stringify(error)
      // `JSON.stringify` 对循环引用会抛、对纯函数对象返回 undefined，两种都往下走。
      if (typeof json === 'string' && json !== '{}') {
        return json.length > 200 ? json.slice(0, 200) + '…' : json
      }
    } catch {
      // 循环引用：下面用键名列表兜底。宁可给出「有哪些字段」，也不产出 `[object Object]`
      // ——那串在日志里既不可读，又与本仓把它当事故形态的约定冲突。
    }
    const keys = Object.keys(error)
    return keys.length === 0 ? Object.prototype.toString.call(error) : 'object{' + keys.slice(0, 4).join(',') + '}'
  }
  return String(error)
}

/**
 * 拼绝对 URL：`base` 去掉尾斜杠、`relative` 去掉头斜杠，中间一个 `/`。
 *
 * 抽之前 `lib/providers/workbuddy/market.js:17` 与 `lib/providers/workbuddy/portal.js:7`
 * 各有一份**逐字相同**的实现。它们拼出来的 URL 随后都要过 `assertAllowedUrl()`
 * （`allowHosts` 白名单唯一闸门），所以两份实现一旦分叉，就不是「少一个斜杠」的观感问题，
 * 而是两个入口的 host 判定输入不再是同一个形状——白名单校验是对 `new URL(...).host`
 * 做的，`https://host//portal/x` 与 `https://host/portal/x` 的 host 相同、path 不同，
 * 但真出现 `https:/host` 这种少一斜杠的产物时，`new URL` 会把 `host` 解析成 `host`
 * 之外的东西，白名单就白白放行或白白拦下。
 *
 * 绝对 URL（`http://` / `https://` 开头）原样返回：上游给的回调地址、包地址本来就是全量
 * URL，再拼一次 base 会拼出 `https://base/https://other/...`。
 */
export function joinUrl(base, relative) {
  if (/^https?:\/\//i.test(relative)) return relative
  return `${String(base).replace(/\/+$/, '')}/${String(relative).replace(/^\/+/, '')}`
}

/**
 * 翻页参数归一：`page` 落成 ≥1 的整数，缺省/非数字一律用 `fallback`。
 *
 * 为什么要收成一处：`page`/`pageSize` 从 HTTP 查询串、provider 契约参数、provider 内部
 * 转发三条路径进来，同一个值在四个地方各被归一一次（workbuddy 上限 24、豆包两处上限
 * 60、webui 目录视图上限 60），上限与默认值互相不一致。所谓「每页 24 条」在 workbuddy
 * 是默认值、在豆包是上限的一半、在 webui 是硬编码 24 再夹 60——同一个数字三处不同含义，
 * 改一处不生效。
 *
 * 语义与原先各份实现保持逐字一致（`Number()` → 有限才用 → `Math.max(1, Math.floor)`），
 * 不引入新的钳位行为：非数字返回 `fallback`，不做「负数取绝对值」这类猜测。
 */
export function clampPage(value, fallback = 1) {
  // `undefined` / `null` / `''` 一律算「没给」。
  // 线上真会传 `''`：`url.searchParams.get('page')` 在 `?page=` 时返回空串，而旧实现
  // 靠 `|| 1` 才没把它当成 0。把这条路收进钳位函数本身，调用点就不必各写一次 `|| 默认值`
  // ——`lib/provider/domains.js` 的 `positiveInt` 对「缺省」也是这个口径（空串=没给）。
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : fallback
}

/**
 * 每页条数归一：`pageSize` 落成 1..`max` 的整数，缺省/非数字一律用 `fallback`。
 *
 * `max` 必须显式传：上限是 provider 的上游事实（workbuddy 24、豆包 60、目录视图 60），
 * 不是全局常量。把上限写成参数而不是常量，是为了让「谁的上限」跟「谁归一」在同一次调用
 * 里出现——之前它散在三处，读代码时看不出 60 是豆包的限制还是管道的防呆。
 */
export function clampPageSize(value, fallback = 12, max = 100) {
  // 与 `clampPage` 同一口径：空串算「没给」。旧实现这里是 `Number(v) || fallback`，
  // 靠 `||` 把 0 与空串一起兜住——但那样连真实传入的 0 也被悄悄换成默认值，
  // 与 `lib/provider/domains.js` 的「0 必须报错」自相矛盾。钳位只管「没给」和「越界」，
  // 「给了非法值」该由上游校验（见 `positiveInt`）而不是这里静默修正。
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (Number.isFinite(n) === false) return fallback
  return Math.min(Math.max(1, Math.floor(n)), Math.max(1, Math.floor(max)))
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
