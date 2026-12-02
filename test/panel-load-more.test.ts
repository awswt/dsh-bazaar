import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 「取下一页」必须按**域**取数，两屏都不能靠闭包吃掉参数。
 *
 * `createDomainPager()` 的签名是 `loadMore(kind)`，第一行就是 `readDomain(kind)`。
 * 抽的时候两屏各让了一步：胶囊老实传 `loadMoreFor(kind)`、`readDomain` 按入参取；
 * 会话面板的调用点写的是零参 `loadMore()`，而它的 `readDomain` 是
 * `function () { return domainRef.current }` —— **忽略入参**。两边同时「让一步」，
 * 拼起来恰好能跑，于是谁也没发现。
 *
 * 危险在于它是个静默失效：任何人把会话面板的 `readDomain` 改成按入参取（这本来是
 * 与胶囊对齐的正确写法），`loadMore()` 立刻变成 `readDomain(undefined)` →
 * `current === undefined` → pager 第一道守卫直接 `return false`。症状是「加载更多」
 * 按钮点下去什么都不发生、也不报错，而且没有任何一条既有用例会变红。
 *
 * 这一屏的 `domain` 还是**单份** state（属于当前页签，不按域分键），所以按 kind 取
 * 时必须顺带校验它就是当前页签——拿专家页的分组去续连接器的页，比直接早退更糟。
 */

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const PANEL_RENDERERS = path.join(root, 'src', 'client', 'session', 'panel-renderers.ts')
const PANEL_SESSION = path.join(root, 'src', 'client', 'session', 'session-panel.ts')
const PAGER_WIRING = path.join(root, 'src', 'client', 'hooks', 'session-domain.ts')
const PAGER_DEF = path.join(root, 'src', 'client', 'domain', 'market-state.ts')

/** 从源码里切出 `createDomainPager({…})` 那一段注入（到 `onError:` 为止）。 */
function pagerWiring(source: string): string {
  const match = /createDomainPager(?:<[^>]+>)?\(\{/.exec(source)
  assert.notEqual(match, null, 'createDomainPager 的注入不见了：要么改名，要么整段被删')
  const start = (match?.index ?? 0) + (match?.[0].length ?? 0)
  const rest = source.slice(start)
  const end = rest.indexOf('onError:')
  assert.notEqual(end, -1, 'onError 注入不见了：pager 的失败出口应当留在这一屏')
  return rest.slice(0, end)
}

/** 调用点里「页签」可以叫什么：面板体里是裸 `tab`，渲染工厂里是 `body.tabNow`。 */
const TAB_EXPRESSION = /loadMore\(\s*(?:tab|body\.tabNow)\s*\)/

interface LoadMoreAudit {
  readDomainTakesKind: boolean
  readDomainUsesKind: boolean
  callPassesKind: boolean
  callWithoutKind: boolean
}

function audit(wiring: string, callSites: string[]): LoadMoreAudit {
  return {
    // readDomain 必须声明并读取 kind 形参（兼容函数表达式与箭头函数）。
    readDomainTakesKind:
      /readDomain:\s*(?:function\s*\(\s*kindOfDomain\s*\)|\(\s*kindOfDomain\s*\)\s*=>)/.test(
        wiring,
      ),
    // 必须按 kind 取值，而不是无条件返回当前域。
    readDomainUsesKind: /kindOfDomain\s*===\s*tab\s*\?/.test(wiring),
    // 调用点必须把页签传进去。
    callPassesKind: callSites.length > 0 && callSites.every((site) => TAB_EXPRESSION.test(site)),
    // 反向控制用：零参调用是旧形态。
    callWithoutKind: callSites.some((site) => /loadMore\(\s*\)/.test(site)),
  }
}

test('会话面板：「加载更多」必须把页签传进去，不能零参调用', () => {
  const source = readFileSync(PANEL_RENDERERS, 'utf8') + '\n' + readFileSync(PANEL_SESSION, 'utf8')
  // 接收者可能是裸的 `loadMore`（面板体旧写法），也可能是 `actions.loadMore`
  // （渲染工厂里的写法）——判的是**参数**，不是谁在调。
  const calls = [...source.matchAll(/void\s+(?:actions\.)?loadMore\([^)]*\)/g)].map(
    (match) => match[0],
  )
  assert.notEqual(calls.length, 0, '一个 loadMore 调用点都没找到：判据失效了')
  const result = audit(pagerWiring(readFileSync(PAGER_WIRING, 'utf8')), calls)
  assert.equal(
    result.callPassesKind,
    true,
    'loadMore 又是零参调用：pager 的 readDomain 一旦按入参取，按钮就永久失效且不报错',
  )
})

test('会话面板：readDomain 按页签取值，并挡住跨域续页', () => {
  const wiring = pagerWiring(readFileSync(PAGER_WIRING, 'utf8'))
  const result = audit(wiring, ['loadMore(tab)'])
  assert.equal(
    result.readDomainTakesKind,
    true,
    'readDomain 又忽略入参了：这就是「两边各让一步」里的那一步',
  )
  assert.equal(
    result.readDomainUsesKind,
    true,
    'readDomain 没校验 kind 就是当前页签：拿专家页的分组去续连接器的页会串域',
  )
})

test('pager 的签名与调用约定一致：loadMore 收 kind，readDomain 按 kind 取', () => {
  const pager = readFileSync(PAGER_DEF, 'utf8')
  assert.match(
    pager,
    /async function loadMore\(kind\b/,
    'createDomainPager 的 loadMore 应当收 kind',
  )
  assert.match(pager, /const current = readDomain\(kind\)/, 'pager 必须把 kind 交给 readDomain')
})

test('反向控制：零参调用会被同一套判据判为不合格', () => {
  const wiring = pagerWiring(readFileSync(PAGER_WIRING, 'utf8'))
  const oldCalls = ['void loadMore()']
  const result = audit(wiring, oldCalls)
  assert.equal(result.callWithoutKind, true, '零参判据抓不住 loadMore()，等于没有这条检查')
  assert.equal(result.callPassesKind, false, '零参调用竟然通过了「传了页签」的判据')
})
