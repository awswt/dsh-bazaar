import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { CODES, isAuthRequiredCode } from '../lib/provider/errors.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 「哪些错误码算『需要人再来授权一次』」原先有三份后端实现 + 一份前端实现，
 * 成员各不相同：
 * - `lib/providers/workbuddy/index.js:333 isAuthFailure()`：三码
 * - `lib/providers/workbuddy/connector-store.js:557`：同一组三码，内联在 OAuth catch 里
 * - `lib/webui.js` 的 `FAILURE_STATUS`：**七**个码映射 401（多出 CREDENTIALS_MISSING /
 *   LOGIN_EXPIRED / OAUTH_DENIED / OAUTH_TIMEOUT）
 * - `lib/client/20-utils.js:187`：三码（受单产物限制，只能各写一份）
 *
 * 分歧不是审美问题。前端拿 `isAuthRequiredCode()` 决定「渲染授权入口还是渲染错误条」：
 * 若把 `CREDENTIALS_MISSING` 也算进去，宿主根本没装凭据服务时面板会弹一个永远登录不成功的
 * 授权框；若把 `LOGIN_EXPIRED` 算进去，一次扫码超时会让市场分区顶着「未认证」标签。
 * 两条都在教用户做无效操作，比什么都不显示更糟。
 *
 * 这条用例一半驱函数（钉住成员集），一半静态对账（钉住「后端只剩一份清单」「前端与后端
 * 逐字一致」）。反向控制拿五码清单跑同一套判据，确认扫描器真抓得住。
 */

const REGISTRY = 'lib/provider/errors.js'
const FRONTEND = 'lib/client/20-utils.js'
const PROVIDERS = ['lib/providers/workbuddy/index.js', 'lib/providers/workbuddy/connector-store.js']

function read(relative) {
  return readFileSync(path.join(root, relative), 'utf8')
}

test('isAuthRequiredCode：只认三码，CREDENTIALS_MISSING 与 LOGIN_EXPIRED 不在内', () => {
  assert.equal(isAuthRequiredCode(CODES.PORTAL_AUTH_REQUIRED), true)
  assert.equal(isAuthRequiredCode(CODES.MARKET_AUTH_REQUIRED), true)
  assert.equal(isAuthRequiredCode(CODES.AUTH_MISSING), true)
  // 反向控制：这两个码在 HTTP 面是 401，但处置完全不同，不能进这张表。
  assert.equal(isAuthRequiredCode(CODES.CREDENTIALS_MISSING), false)
  assert.equal(isAuthRequiredCode(CODES.LOGIN_EXPIRED), false)
  // 其它类型的码与空值一律 false，不许把 undefined 当「未知所以算需要授权」。
  assert.equal(isAuthRequiredCode(CODES.PARAM_INVALID), false)
  assert.equal(isAuthRequiredCode(CODES.PROVIDER_UNKNOWN), false)
  assert.equal(isAuthRequiredCode(''), false)
  assert.equal(isAuthRequiredCode(undefined), false)
  assert.equal(isAuthRequiredCode(null), false)
  assert.equal(isAuthRequiredCode(42), false)
})

test('清单在两个 provider 实现里不再出现第二份', () => {
  const offenders = []
  for (const relative of PROVIDERS) {
    const text = read(relative)
    const declared = text.split('isAuthFailure').length - 1
    if (declared !== 0) offenders.push(`${relative}: 还有 ${declared} 处 isAuthFailure`)
    // 逐码比较就是「自己又算了一遍」的形态；判据是这三串同时出现在同一段判断里。
    const portal = text.split('CODES.PORTAL_AUTH_REQUIRED').length - 1
    const market = text.split('CODES.MARKET_AUTH_REQUIRED').length - 1
    if (portal > 0 && market > 0) {
      offenders.push(`${relative}: 又在本地列 auth 码清单（portal=${portal}, market=${market}）`)
    }
    if (text.includes('isAuthRequiredCode') === false) {
      offenders.push(`${relative}: 没有走 isAuthRequiredCode()，判定点没有收敛`)
    }
  }
  assert.deepEqual(offenders, [], `清单必须只在注册层出现：\n${offenders.join('\n')}`)

  // 反向控制：拿旧的内联比较文本跑同一套判据，确认扫描器抓得住。
  const legacy = `
      if (
        code === CODES.PORTAL_AUTH_REQUIRED ||
        code === CODES.MARKET_AUTH_REQUIRED ||
        code === CODES.AUTH_MISSING
      ) {
  `
  const caught =
    legacy.split('CODES.PORTAL_AUTH_REQUIRED').length - 1 > 0 &&
    legacy.split('CODES.MARKET_AUTH_REQUIRED').length - 1 > 0
  assert.equal(caught, true, '扫描器抓不到旧写法，这条用例就是空转')
})

test('前端那份成员必须与注册层逐字一致', () => {
  const frontend = read(FRONTEND)
  const start = frontend.indexOf('function isAuthRequiredCode(code) {')
  assert.notEqual(start, -1, '前端丢了 isAuthRequiredCode：授权入口的判定会退化成「凡 401 都弹框」')
  const body = frontend.slice(start, frontend.indexOf('\n    }', start))
  const listed = [...body.matchAll(/'BAZAAR_[A-Z_]+'/g)].map((hit) => hit[0].slice(1, -1))
  assert.deepEqual(
    listed.slice().sort(),
    [CODES.AUTH_MISSING, CODES.MARKET_AUTH_REQUIRED, CODES.PORTAL_AUTH_REQUIRED].sort(),
    '前端清单与注册层 AUTH_REQUIRED_CODES 不一致',
  )
  // 反向控制：这两个码不许被「顺手」加进前端表。
  assert.equal(listed.includes(CODES.CREDENTIALS_MISSING), false)
  assert.equal(listed.includes(CODES.LOGIN_EXPIRED), false)
})

test('注册层那份是唯一来源，且注明了两码为何被排除', () => {
  const registry = read(REGISTRY)
  assert.equal(registry.split('const AUTH_REQUIRED_CODES').length - 1, 1, '清单必须只有一处声明')
  // 排除理由必须留在代码里：光看成员集看不出「为什么没有 LOGIN_EXPIRED」。
  assert.match(registry, /CREDENTIALS_MISSING/)
  assert.match(registry, /LOGIN_EXPIRED/)
  assert.equal(registry.split('export function isAuthRequiredCode').length - 1, 1)
})

test('HTTP 面仍是 401：状态码口径与「弹不弹授权入口」是两件事', () => {
  // v1.2.72 表搬到 lib/webui-shared.js——源码锚随之搬家。
  const webui = read('lib/webui-shared.js')
  const start = webui.indexOf('export const FAILURE_STATUS = {')
  assert.notEqual(start, -1)
  const table = webui.slice(start, webui.indexOf('\n}', start))
  // 七个码都映射 401（状态码只表达「你没被授权」这一大类）。
  for (const code of [
    CODES.PORTAL_AUTH_REQUIRED,
    CODES.MARKET_AUTH_REQUIRED,
    CODES.AUTH_MISSING,
    CODES.CREDENTIALS_MISSING,
    CODES.LOGIN_EXPIRED,
    CODES.OAUTH_DENIED,
    CODES.OAUTH_TIMEOUT,
  ]) {
    assert.match(table, new RegExp(`${code}: 401`), `${code} 应映射 401`)
  }
})
