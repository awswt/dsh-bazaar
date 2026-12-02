/**
 * 豆包 cookie 解密与读取的用例。
 *
 * 这里要证的不是「能不能解出一条 cookie」，而是三件更容易出错的事：
 *
 * 1. **host 摘要必须校验。** Chromium 的 v10 密文在明文前面塞了 `sha256(host_key)`，
 *    它的作用就是「这段密文属于这个域」。如果实现跳过这一步，把 A 域的密文当 B 域的用，
 *    解密照样成功、GCM 校验也照样过——错的只是语义。所以这里先造一条**摘要不匹配**的
 *    密文，断言实现拒绝它（`host-mismatch`），再断言正确的能解。两条缺一，这个文件就是空转。
 *
 * 2. **解不开的原因要能区分。** `v20`（app-bound 加密）与「密钥不对」在界面上是两回事：
 *    前者要提示升级豆包客户端，后者要提示重新登录。所以 reason 是枚举而不是布尔。
 *
 * 3. **域匹配按 Chromium 规则走。** `.doubao.com` 要命中 `aily.doubao.com`，不带点的
 *    `www.doubao.com` 不能命中 `aily.doubao.com`——这条搞错的表现是「请求带上了别家的
 *    cookie」，比漏带更难发现。
 *
 * DPAPI 不在这里测：它是 Windows 系统调用，测它等于测操作系统。`loadCookieKey` 留了
 * `options.unprotect` 注入点，用例用假实现绕开，只验证「读文件 + 校验长度 + 报错文案」。
 */

import assert from 'node:assert/strict'
import { createCipheriv, createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'

import { CODES } from '../dist/provider/errors.js'
import {
  buildCookieHeader,
  decryptCookieValue,
  hostMatchesCookie,
  loadCookieKey,
  readDoubaoCookies,
} from '../dist/providers/doubao/cookies.js'
import { tempDir } from './temp.ts'

/** 造一条 Chromium v10 密文：`v10` + 12 字节 nonce + 密文 + 16 字节 tag。 */
function sealCookieValue(plaintext: string, hostKey: string, key: Buffer): Buffer {
  const nonce = Buffer.alloc(12, 7)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const digest = createHash('sha256').update(hostKey, 'utf8').digest()
  const body = Buffer.concat([digest, Buffer.from(plaintext, 'utf8')])
  const encrypted = Buffer.concat([cipher.update(body), cipher.final()])
  return Buffer.concat([Buffer.from('v10', 'latin1'), nonce, encrypted, cipher.getAuthTag()])
}

/** 32 字节主密钥：内容不重要，长度必须是 32（AES-256）。 */
const KEY = Buffer.alloc(32, 3)

test('解一条摘要匹配的 v10 密文，得到 cookie 值', () => {
  const blob = sealCookieValue('hello-doubao', '.doubao.com', KEY)
  const outcome = decryptCookieValue(blob, '.doubao.com', KEY)
  assert.equal(outcome.ok, true)
  if (outcome.ok) assert.equal(outcome.value, 'hello-doubao')
})

test('摘要与 host 对不上时拒绝，而不是把别家的 cookie 当自己的解出来', () => {
  // 反向控制：密文是用 `.doubao.com` 的摘要封的，却按 `evil.example` 去解。
  // 少了摘要校验的实现会在这里返回 ok:true——那正是要抓的缺陷。
  const blob = sealCookieValue('secret-value', '.doubao.com', KEY)
  const outcome = decryptCookieValue(blob, 'evil.example', KEY)
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.reason, 'host-mismatch')
})

test('v20（app-bound）明确报不可解，不假装是没登录', () => {
  const blob = Buffer.concat([Buffer.from('v20', 'latin1'), Buffer.alloc(64, 1)])
  const outcome = decryptCookieValue(blob, '.doubao.com', KEY)
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.reason, 'app-bound-v20')
})

test('没有 v10/v11 前缀的值按明文处理（老库与未加密库）', () => {
  const outcome = decryptCookieValue(Buffer.from('plain-cookie', 'utf8'), '.doubao.com', KEY)
  assert.equal(outcome.ok, true)
  if (outcome.ok) assert.equal(outcome.value, 'plain-cookie')
})

test('空值与过短载荷各自报出可区分的原因', () => {
  const emptyOutcome = decryptCookieValue(Buffer.alloc(0), '.doubao.com', KEY)
  assert.equal(emptyOutcome.ok, false)
  if (!emptyOutcome.ok) assert.equal(emptyOutcome.reason, 'empty')
  // v10 + nonce + 恰好 16 字节（只有 tag，没有密文）
  const short = Buffer.concat([
    Buffer.from('v10', 'latin1'),
    Buffer.alloc(12, 0),
    Buffer.alloc(16, 0),
  ])
  const shortOutcome = decryptCookieValue(short, '.doubao.com', KEY)
  assert.equal(shortOutcome.ok, false)
  if (!shortOutcome.ok) assert.equal(shortOutcome.reason, 'too-short')
})

test('密钥不对时报 auth-failed，不抛异常', () => {
  const blob = sealCookieValue('value', '.doubao.com', KEY)
  const wrongKey = Buffer.alloc(32, 9)
  const outcome = decryptCookieValue(blob, '.doubao.com', wrongKey)
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.reason, 'auth-failed')
})

test('域匹配按 Chromium 规则：点前缀含子域，无点只精确命中', () => {
  assert.equal(hostMatchesCookie('.doubao.com', 'aily.doubao.com'), true)
  assert.equal(hostMatchesCookie('.doubao.com', 'doubao.com'), true)
  assert.equal(hostMatchesCookie('www.doubao.com', 'aily.doubao.com'), false)
  assert.equal(hostMatchesCookie('www.doubao.com', 'www.doubao.com'), true)
  // 反向控制：后缀不是域边界，`evildoubao.com` 不该命中 `.doubao.com`
  assert.equal(hostMatchesCookie('.doubao.com', 'evildoubao.com'), false)
  assert.equal(hostMatchesCookie('', 'doubao.com'), false)
})

test('拼 Cookie 头：过滤过期、同名只留第一条、按域筛选', () => {
  const now = 1_700_000_000_000
  const cookies = [
    { host: '.doubao.com', name: 'a', value: '1', expiresAt: now + 10_000 },
    { host: '.doubao.com', name: 'a', value: '2', expiresAt: now + 10_000 },
    { host: '.doubao.com', name: 'b', value: '3', expiresAt: now - 1 },
    { host: '.doubao.com', name: 'c', value: '4', expiresAt: 0 },
    { host: '.other.com', name: 'd', value: '5', expiresAt: now + 10_000 },
  ]
  const header = buildCookieHeader(cookies, 'www.doubao.com', { now })
  assert.equal(header, 'a=1; c=4')
})

test('读 Local State：注入 unprotect，取到 32 字节主密钥', async () => {
  const dir = await tempDir('bz-doubao-key-')
  const sealed = Buffer.concat([Buffer.from('DPAPI', 'latin1'), Buffer.alloc(16, 5)])
  const localState = {
    os_crypt: { encrypted_key: sealed.toString('base64'), audit_enabled: false },
  }
  await writeFile(path.join(dir, 'Local State'), JSON.stringify(localState), 'utf8')

  const seen: Buffer[] = []
  const outcome = await loadCookieKey(dir, {
    unprotect: async function (blob) {
      seen.push(blob)
      return KEY
    },
  })
  assert.equal(outcome.ok, true)
  if (outcome.ok) assert.equal(outcome.key.length, 32)
  // 交给 DPAPI 的必须是剥掉 5 字节 'DPAPI' 标记之后的部分：整段丢进去会解出带前缀的垃圾。
  assert.equal(seen.length, 1)
  const firstSeen = seen[0]
  assert.ok(firstSeen !== undefined)
  assert.equal(firstSeen.length, sealed.length - 5)
  assert.equal(firstSeen.subarray(0, 5).toString('latin1') === 'DPAPI', false)
})

test('Local State 缺失时报 AUTH_MISSING，并指出缺的是哪个文件', async () => {
  const dir = await tempDir('bz-doubao-nokey-')
  const outcome = await loadCookieKey(dir, { unprotect: async () => KEY })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) {
    assert.equal(outcome.code, CODES.AUTH_MISSING)
    assert.match(outcome.message, /Local State/)
  }
})

test('主密钥长度不是 32 字节时拒绝，不带着错密钥去解', async () => {
  const dir = await tempDir('bz-doubao-shortkey-')
  const sealed = Buffer.concat([Buffer.from('DPAPI', 'latin1'), Buffer.alloc(8, 5)])
  await writeFile(
    path.join(dir, 'Local State'),
    JSON.stringify({ os_crypt: { encrypted_key: sealed.toString('base64') } }),
    'utf8',
  )
  const outcome = await loadCookieKey(dir, { unprotect: async () => Buffer.alloc(16, 1) })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) {
    assert.equal(outcome.code, CODES.AUTH_MISSING)
    assert.match(outcome.message, /32/)
  }
})

test('readDoubaoCookies 缺 userDataDir 时报 PARAM_INVALID', async () => {
  const outcome = await readDoubaoCookies({})
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.code, CODES.PARAM_INVALID)
})

test('cookie 库不存在时报 AUTH_MISSING 且不抛异常', async () => {
  const dir = await tempDir('bz-doubao-nodb-')
  const sealed = Buffer.concat([Buffer.from('DPAPI', 'latin1'), Buffer.alloc(16, 5)])
  await mkdir(path.join(dir, 'Default'), { recursive: true })
  await writeFile(
    path.join(dir, 'Local State'),
    JSON.stringify({ os_crypt: { encrypted_key: sealed.toString('base64') } }),
    'utf8',
  )
  const outcome = await readDoubaoCookies({ userDataDir: dir, unprotect: async () => KEY })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) {
    assert.equal(outcome.code, CODES.AUTH_MISSING)
    assert.match(outcome.message, /cookie/)
  }
})
