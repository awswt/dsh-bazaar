// 从豆包桌面端自己的 cookie 库里取登录态。
//
// 豆包的登录态就是浏览器的 cookie（它不是 Electron，是 Chromium 内核的自有壳），
// 所以「让 provider 能代表用户请求市场接口」这件事，实质就是「读懂 Chromium 的
// cookie 库」。Chromium 在 Windows 上的存储格式是固定的：
//
//   Local State  ->  os_crypt.encrypted_key  (base64，解开后前 5 字节是 'DPAPI')
//   解出来的 32 字节 AES-256-GCM 主密钥由 Windows DPAPI（CurrentUser 作用域）保护
//   Cookies 库   ->  cookies.encrypted_value = 'v10' + 12 字节 nonce + 密文 + 16 字节 tag
//
// 这里有一个必须显式校验的细节：明文的前 32 字节不是 cookie 值，而是
// `sha256(host_key)` 的原始摘要。Chromium 用它把密文绑到具体域上，防止把
// A 域的密文粘到 B 域行里。我们解密后必须自己比对这 32 字节——不比对就等于
// 接受了「密文和域不匹配」的库，会把别人的 cookie 当成自己的发出去。
//
// 纪律：
//   1. 只读打开 cookie 库，绝不写；豆包进程持有该文件，写会失败也会破坏用户登录态。
//   2. `expires_utc` 是 1601 纪元的微秒数，超出 JS number 安全整数范围
//      （实测 13439623184324806），直接 select 会抛 ERR_OUT_OF_RANGE，
//      必须 CAST(... AS TEXT) 再自己算。
//   3. 拿不到密钥/解不开就返回失败信封，不返回空 cookie 头——空 Cookie 头会让
//      上游回 401，把「本机没装豆包」伪装成「登录过期」，排查时非常难分辨。

import { spawn } from 'node:child_process'
import { createDecipheriv, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { CODES, fail } from '../../provider/errors.js'

/** Chromium 的 webkit 纪元（1601-01-01）与 Unix 纪元之间的微秒差。 */
const WEBKIT_EPOCH_OFFSET_US = 11644473600n * 1000000n

/** 解出来的明文里，值前面这段是 `sha256(host_key)` 摘要。 */
const HOST_DIGEST_BYTES = 32

const DPAPI_OK_PREFIX = 'BZ_DPAPI_OK:'
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

function powershellExe() {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(direct) ? direct : 'powershell.exe'
}

/**
 * 只把 DPAPI 子进程真正需要的环境变量传下去。
 *
 * 宿主进程环境里带着模型 API Key，而解一个本机 cookie 密钥不需要看见它们。
 */
function dpapiChildEnv() {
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
  const env = {}
  for (const name of allow) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  if (env.SystemRoot === undefined && env.windir !== undefined) env.SystemRoot = env.windir
  return env
}

/**
 * 用 Windows DPAPI（CurrentUser）解开一段密文。
 *
 * @param {Buffer} blob
 * @returns {Promise<Buffer>}
 */
export function unprotectWithDpapi(blob) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    'try {',
    '  $out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, $scope)',
    '} catch [System.Security.Cryptography.CryptographicException] {',
    "  [Console]::Out.Write('BZ_DPAPI_FAILED')",
    '  exit 3',
    '}',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`,
  ].join('\r\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    const child = spawn(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { env: dpapiChildEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    const out = []
    const err = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.once('error', reject)
    child.once('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      for (const line of stdout.split(/\r?\n/).reverse()) {
        const candidate = line.trim()
        if (candidate === '' || candidate.startsWith('#') || candidate.startsWith('<')) continue
        if (candidate === 'BZ_DPAPI_FAILED') {
          reject(new Error('Windows DPAPI 拒绝解开该密文（可能不是当前 Windows 用户写入的）'))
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
        new Error(`DPAPI 解保护失败 (code=${code}): ${stderr.slice(-300) || stdout.slice(0, 200)}`),
      )
    })
    child.stdin.end(blob.toString('base64'))
  })
}

/**
 * 读 Local State 里的 os_crypt.encrypted_key，解出 32 字节 AES 主密钥。
 *
 * @param {string} userDataDir 豆包的 User Data 目录（含 Local State）
 * @param {{unprotect?: (blob: Buffer) => Promise<Buffer>}} [options]
 * @returns {Promise<{ok: true, key: Buffer} | {ok: false, code: string, message: string}>}
 */
export async function loadCookieKey(userDataDir, options = {}) {
  const unprotect = typeof options.unprotect === 'function' ? options.unprotect : unprotectWithDpapi
  const localStateFile = path.join(userDataDir, 'Local State')
  let raw
  try {
    raw = await fs.readFile(localStateFile, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return fail(
        CODES.AUTH_MISSING,
        '没有找到豆包的 Local State（' + localStateFile + '），本机可能未安装豆包桌面端',
        { file: localStateFile },
      )
    }
    return fail(CODES.AUTH_MISSING, '读取豆包 Local State 失败：' + error.message, {
      file: localStateFile,
    })
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return fail(CODES.AUTH_MISSING, '豆包 Local State 不是合法 JSON，无法取出 cookie 密钥', {
      file: localStateFile,
    })
  }

  const encoded = parsed?.os_crypt?.encrypted_key
  if (typeof encoded !== 'string' || encoded === '') {
    return fail(CODES.AUTH_MISSING, '豆包 Local State 里没有 os_crypt.encrypted_key', {
      file: localStateFile,
    })
  }

  let sealed
  try {
    sealed = Buffer.from(encoded, 'base64')
  } catch {
    return fail(CODES.AUTH_MISSING, 'os_crypt.encrypted_key 不是合法 base64', {
      file: localStateFile,
    })
  }

  // Chromium 在这段密文前加了 5 字节 ASCII 'DPAPI' 标记，DPAPI 本身不认识它。
  const prefix = sealed.subarray(0, 5).toString('latin1')
  if (prefix !== 'DPAPI') {
    return fail(
      CODES.AUTH_MISSING,
      'os_crypt.encrypted_key 不是 DPAPI 封装的（前缀 ' +
        JSON.stringify(prefix) +
        '），本机 cookie 密钥格式未识别',
      { file: localStateFile, prefix },
    )
  }

  let key
  try {
    key = await unprotect(sealed.subarray(5))
  } catch (error) {
    return fail(CODES.AUTH_MISSING, '解开豆包 cookie 主密钥失败：' + error.message, {
      file: localStateFile,
    })
  }
  if (key.length !== 32) {
    return fail(
      CODES.AUTH_MISSING,
      '豆包 cookie 主密钥长度不是 32 字节（实际 ' + key.length + '）',
      {
        file: localStateFile,
      },
    )
  }
  return { ok: true, key }
}

/**
 * 解一条 Chromium cookie 密文。
 *
 * 明文布局：`sha256(host_key)` 的 32 字节 + cookie 值。
 * 校验摘要这一步不能省——它是「这段密文确实属于这个域」的唯一证据。
 *
 * @param {Buffer} encrypted `cookies.encrypted_value` 原始字节
 * @param {string} hostKey `cookies.host_key`
 * @param {Buffer} key 32 字节 AES-256-GCM 主密钥
 * @returns {{ok: true, value: string} | {ok: false, reason: string}}
 */
export function decryptCookieValue(encrypted, hostKey, key) {
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    return { ok: false, reason: 'empty' }
  }
  const prefix = encrypted.subarray(0, 3).toString('latin1')
  if (prefix === 'v20') {
    // Chromium 127+ 的 app-bound 加密：密钥由浏览器进程的 app-bound 服务派生，
    // 磁盘上拿不到。这里明确报出来，不假装解不开是「没登录」。
    return { ok: false, reason: 'app-bound-v20' }
  }
  if (prefix !== 'v10' && prefix !== 'v11') {
    // 老版本或未加密库：值就是明文。
    return { ok: true, value: encrypted.toString('utf8') }
  }

  const nonce = encrypted.subarray(3, 15)
  const payload = encrypted.subarray(15)
  if (payload.length <= 16) return { ok: false, reason: 'too-short' }

  let plain
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(payload.subarray(payload.length - 16))
    plain = Buffer.concat([
      decipher.update(payload.subarray(0, payload.length - 16)),
      decipher.final(),
    ])
  } catch {
    return { ok: false, reason: 'auth-failed' }
  }

  if (plain.length < HOST_DIGEST_BYTES) return { ok: false, reason: 'digest-missing' }
  const digest = plain.subarray(0, HOST_DIGEST_BYTES)
  const expected = createHash('sha256').update(hostKey, 'utf8').digest()
  if (!digest.equals(expected)) {
    // 密文与 host_key 对不上：要么库被改过，要么密钥换了。两种都不该继续用。
    return { ok: false, reason: 'host-mismatch' }
  }
  return { ok: true, value: plain.subarray(HOST_DIGEST_BYTES).toString('utf8') }
}

/** 把 webkit 微秒时间戳转成毫秒时间戳；0 表示会话 cookie。 */
function webkitMicrosToMillis(text) {
  if (typeof text !== 'string' || text === '') return 0
  let micros
  try {
    micros = BigInt(text)
  } catch {
    return 0
  }
  if (micros <= 0n) return 0
  const unixMicros = micros - WEBKIT_EPOCH_OFFSET_US
  if (unixMicros <= 0n) return 0
  return Number(unixMicros / 1000n)
}

/**
 * 从豆包的 cookie 库里读出全部可解密的 cookie。
 *
 * @param {string} cookiesDb `.../Network/Cookies`
 * @param {Buffer} key 32 字节主密钥
 * @returns {Promise<{ok: true, cookies: Array<{host: string, name: string, value: string, path: string, expiresAt: number, httpOnly: boolean, secure: boolean}>, skipped: Array<{host: string, name: string, reason: string}>} | {ok: false, code: string, message: string}>}
 */
export async function readCookiesFromDb(cookiesDb, key) {
  if (!existsSync(cookiesDb)) {
    return fail(CODES.AUTH_MISSING, '没有找到豆包的 cookie 库（' + cookiesDb + '）', {
      file: cookiesDb,
    })
  }

  let DatabaseSync
  try {
    const sqlite = await import('node:sqlite')
    DatabaseSync = sqlite.DatabaseSync
  } catch (error) {
    return fail(CODES.AUTH_MISSING, '当前 Node 运行时没有内置 node:sqlite：' + error.message, {})
  }

  let db
  try {
    // 只读打开：豆包进程正持有这个文件，任何写意图都会失败并可能损坏用户登录态。
    db = new DatabaseSync(cookiesDb, { readOnly: true })
  } catch (error) {
    return fail(
      CODES.AUTH_MISSING,
      '打开豆包 cookie 库失败（可能被豆包进程独占，先退出豆包再试）：' + error.message,
      { file: cookiesDb },
    )
  }

  let rows
  try {
    // expires_utc 是 1601 纪元的微秒数，实测最大 13439623184324806，
    // 超出 JS 安全整数范围，必须当字符串取出来再自己算。
    rows = db
      .prepare(
        'SELECT host_key, name, encrypted_value, path, is_httponly, is_secure, CAST(expires_utc AS TEXT) AS expires_text FROM cookies',
      )
      .all()
  } catch (error) {
    return fail(CODES.AUTH_MISSING, '读取豆包 cookie 表失败：' + error.message, { file: cookiesDb })
  } finally {
    try {
      db.close()
    } catch {
      // 关不上不影响已经取到的行，忽略。
    }
  }

  const cookies = []
  const skipped = []
  for (const row of rows) {
    const host = String(row.host_key ?? '')
    const name = String(row.name ?? '')
    const encrypted = Buffer.isBuffer(row.encrypted_value)
      ? row.encrypted_value
      : Buffer.from(row.encrypted_value ?? [])
    const outcome = decryptCookieValue(encrypted, host, key)
    if (outcome.ok !== true) {
      skipped.push({ host, name, reason: outcome.reason })
      continue
    }
    cookies.push({
      host,
      name,
      value: outcome.value,
      path: String(row.path ?? '/'),
      expiresAt: webkitMicrosToMillis(String(row.expires_text ?? '')),
      httpOnly: Number(row.is_httponly ?? 0) === 1,
      secure: Number(row.is_secure ?? 0) === 1,
    })
  }
  return { ok: true, cookies, skipped }
}

/**
 * 判断一条 cookie 是否适用于某个 host。
 *
 * Chromium 的域匹配规则：`host_key` 以点开头表示包含子域；
 * 不带点的只能精确命中。这里按同一规则实现，避免把 `.doubao.com` 的 cookie
 * 发到 `aily.doubao.com` 之外的域，或漏掉应有的 cookie。
 */
export function hostMatchesCookie(cookieHost, requestHost) {
  const host = String(cookieHost ?? '').toLowerCase()
  const target = String(requestHost ?? '').toLowerCase()
  if (host === '' || target === '') return false
  if (host.startsWith('.')) {
    const bare = host.slice(1)
    return target === bare || target.endsWith(host)
  }
  return target === host
}

/**
 * 为一次请求拼 Cookie 头。
 *
 * @param {Array<{host: string, name: string, value: string, expiresAt: number}>} cookies
 * @param {string} requestHost 目标主机名（不含端口）
 * @param {{now?: number}} [options]
 * @returns {string} 形如 `a=1; b=2`；没有匹配项时返回空串
 */
export function buildCookieHeader(cookies, requestHost, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const parts = []
  const seen = new Set()
  for (const cookie of cookies) {
    if (!hostMatchesCookie(cookie.host, requestHost)) continue
    if (cookie.expiresAt > 0 && cookie.expiresAt <= now) continue
    if (seen.has(cookie.name)) continue
    seen.add(cookie.name)
    parts.push(cookie.name + '=' + cookie.value)
  }
  return parts.join('; ')
}

/**
 * 读豆包桌面端的登录态，产出可直接发请求的 Cookie 头。
 *
 * @param {{userDataDir: string, unprotect?: (blob: Buffer) => Promise<Buffer>}} options
 * @returns {Promise<{ok: true, cookies: Array<object>, skipped: Array<object>, cookieHeaderFor: (host: string) => string} | {ok: false, code: string, message: string}>}
 */
export async function readDoubaoCookies(options) {
  const userDataDir = String(options?.userDataDir ?? '')
  if (userDataDir === '') {
    return fail(CODES.PARAM_INVALID, 'readDoubaoCookies 需要 userDataDir', { field: 'userDataDir' })
  }
  const keyOutcome = await loadCookieKey(userDataDir, options)
  if (keyOutcome.ok !== true) return keyOutcome

  const cookiesDb = path.join(userDataDir, 'Default', 'Network', 'Cookies')
  const dbOutcome = await readCookiesFromDb(cookiesDb, keyOutcome.key)
  if (dbOutcome.ok !== true) return dbOutcome

  return {
    ok: true,
    cookies: dbOutcome.cookies,
    skipped: dbOutcome.skipped,
    cookieHeaderFor: (host) => buildCookieHeader(dbOutcome.cookies, host),
  }
}
