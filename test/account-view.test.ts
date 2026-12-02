import assert from 'node:assert/strict'
import test from 'node:test'

import {
  REDACTED_ACCOUNT_FIELDS,
  redactAccount,
  redactAccountSummary,
  redactAccountView,
} from '../dist/core/account-view.js'

/**
 * 账号脱敏的单一判定点（`src/core/account-view.ts`）。
 *
 * 这份用例守的是一段**已经漂过三次**的字段表：同一批敏感字段此前分别抄在
 * `src/core/webui.ts` 的扁平 `/dsh-bazaar/accounts`、`src/core/actions.ts` 的
 * `bazaar_helper account`、`src/core/wb-accounts.ts` 的 provider 侧 `list()`。
 * provider 侧只删 5 个，两处路由层删 8 个——`accessToken` / `refreshToken`
 * 恰好只在后两处出现，也就是说加字段时只改一处就会漏出半张凭据。
 *
 * 断言分三层：正向（字段表逐字核对 + 三项视图都过一遍）、反向控制（未列入
 * 白名单的普通字段必须**留下**，否则「脱敏」会退化成「清空」）、边界
 * （null / 非对象 / 缺项不抛错，且不改入参）。
 */

const SENSITIVE = {
  uid: 'u-1',
  uin: '9',
  nickname: '张三',
  avatarUrl: 'https://example.test/a.png',
  file: 'C:\\vault\\a.json',
  dir: 'C:\\vault',
  accessToken: 'at-secret',
  refreshToken: 'rt-secret',
}

const HARMLESS = {
  accountId: 'acct-1',
  region: 'cn',
  hasToken: true,
  expired: false,
  refreshExpiresAt: 0,
}

test('REDACTED_ACCOUNT_FIELDS 覆盖全部八项敏感字段，且逐项都能被删掉', () => {
  assert.deepEqual(
    REDACTED_ACCOUNT_FIELDS.slice().sort(),
    Object.keys(SENSITIVE).sort(),
    '字段表与用例里的敏感字段必须一一对应（少一项就是漏一个洞）',
  )
  const entry = redactAccount({ ...HARMLESS, ...SENSITIVE })
  for (const field of REDACTED_ACCOUNT_FIELDS) {
    assert.equal(field in entry, false, `${field} 必须被删掉`)
  }
})

test('redactAccount 留下白名单之外的字段，不把整条清空', () => {
  const entry = redactAccount({ ...HARMLESS, ...SENSITIVE })
  // 反向控制：如果实现退化成「返回 {}」，上面那条「敏感字段都不在」照样成立，
  // 但账号面板会变成一排空行。所以这里必须逐字段断言它们还在。
  assert.deepEqual(entry, HARMLESS)
})

test('redactAccount 不改入参：同一份 view 可能还要被别处读', () => {
  const original = { ...HARMLESS, ...SENSITIVE }
  const entry = redactAccount(original)
  assert.notEqual(entry, original, '必须是浅拷贝')
  assert.equal(original.accessToken, 'at-secret', '入参不许被改')
  assert.equal((entry as Record<string, unknown>).accessToken, undefined)
})

test('redactAccountSummary 只删 dir，计数原样保留', () => {
  const summary = redactAccountSummary({ count: 2, ownCount: 1, usableCount: 1, dir: 'C:\\vault' })
  assert.deepEqual(summary, { count: 2, ownCount: 1, usableCount: 1 })
})

test('redactAccountView 三项列表与 summary 一起过一遍', () => {
  const view = {
    own: [{ ...HARMLESS, ...SENSITIVE }],
    all: [{ ...HARMLESS, accountId: 'acct-2', ...SENSITIVE }],
    pending: [{ loginId: 'p1', region: 'cn', state: 'half-credential' }],
    summary: { count: 2, ownCount: 1, usableCount: 1, dir: 'C:\\vault' },
  }
  const safe = redactAccountView(view)
  for (const list of [safe.own, safe.all]) {
    for (const entry of list) {
      for (const field of REDACTED_ACCOUNT_FIELDS) assert.equal(field in entry, false)
    }
  }
  // `pending` 现在只有 loginId/region，但同样要过脱敏——将来加字段不必回来改。
  assert.ok(safe.pending[0] !== undefined)
  assert.equal('state' in safe.pending[0], true, '非敏感字段留下')
  assert.equal('dir' in safe.summary, false)
  assert.deepEqual(safe.summary, { count: 2, ownCount: 1, usableCount: 1 })
})

test('边界：null / 非对象 / 缺项都不抛错，也不造空壳字段', () => {
  assert.equal(redactAccount(null), null)
  assert.equal(redactAccount(undefined), undefined)
  assert.equal(redactAccount('acct-1'), 'acct-1')
  assert.equal(redactAccountSummary(null), null)
  assert.equal(redactAccountView(null), null)
  // 缺 own/all/pending/summary 时不许凭空补出 undefined 键：调用方常拿
  // `Object.keys` 判断「这一项到底有没有」，补键会让它以为有。
  const bare = redactAccountView({ summary: { count: 0 } })
  assert.deepEqual(Object.keys(bare).sort(), ['summary'])
  // 列表里混 null 也不该炸（`.map(redactAccount)` 会原样穿过）。
  const mixed = redactAccountView({ own: [null, { ...HARMLESS, ...SENSITIVE }] })
  assert.equal(mixed.own[0], null)
  assert.deepEqual(mixed.own[1], HARMLESS)
})
