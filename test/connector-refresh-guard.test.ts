import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 「授权结束后刷新连接器这一域」必须同时守住页签与失败出口。
 *
 * 抽之前（`SessionPanel` 的 `refreshConnectorDomain`）两个都没守：
 *
 * 1. `domain` 是**单份** state，属于当前页签。用户在授权弹层开着的时候切到专家页，
 *    弹层关掉时把连接器域整体 `setDomain(result)` 灌进去，专家列表当场变成连接器行
 *    ——不是「刷新慢」，是「看错了域」。
 * 2. 失败分支是 `void error`。用户刚授权完，行本该从「需授权」翻成「已连接」，
 *    实际没翻、一个字都不说；而弹层已经关了，域状态里的 message 在折叠面板里也看不见。
 *
 * 这两条都不能靠「读代码时记得」维持：一处是 `setDomain` 漏了条件，一处是 catch 里
 * 图省事写了 `void error`，两者都不会让任何一条既有用例变红。所以钉在这里。
 */

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
// `refreshConnectorDomain` 位于 `src/client/hooks/session-domain.ts` 的 `useSessionPanelDomain()`。
const PANEL = path.join(root, 'src', 'client', 'hooks', 'session-domain.ts')

/** 从源码里切出 `refreshConnectorDomain` 那一段（到下一个 `React.useCallback` 之前）。 */
function refreshBlock(source: string): string {
  const header = 'const refreshConnectorDomain = React.useCallback('
  const start = source.indexOf(header)
  assert.notEqual(start, -1, 'refreshConnectorDomain 不见了：要么改名，要么整段被删')
  const rest = source.slice(start + header.length)
  const end = rest.indexOf('React.useCallback(')
  return end === -1 ? rest : rest.slice(0, end)
}

interface RefreshAuditResult {
  noticesFailure: boolean
  recordsFailure: boolean
  swallows: boolean
  writesDisabled: boolean
  guardsDomain: boolean
  dependsOnTab: boolean
}

/** 判据集合：任意一条不满足就算没守住。 */
function audit(block: string): RefreshAuditResult {
  return {
    // 失败要有出口：提示 + 把原因写进域状态（保留已有分组）。
    // 提示经 `showNoticeOf(props, …, 'error')`（hook 统一走这一份）。
    noticesFailure: block.includes("showNoticeOf(props, '连接器状态刷新失败：'"),
    recordsFailure: block.includes('domainFailed(previous, messageOf(error))'),
    // 不再整段吞掉。
    swallows: /catch\s*\([^)]*\)\s*\{\s*void\s+\w+\s*\}/.test(block),
    // 停用表与页签无关，必须无条件写回（漏了它，切换连接器停用会被旧表覆盖回去）。
    // 回写动作经 `onDisabledIdsRef` 注入（`write(disabledIdsOf(result))`），
    // 锚定「无条件、在页签守卫之前」这一语义而不是具体的 setter 名。
    writesDisabled: block.includes('disabledIdsOf(result)'),
    // 只有当前页签是连接器时才允许改 domain。
    guardsDomain:
      block.includes("tab === 'connector'") &&
      block.includes('if (onConnectorTab === true) setDomain(result)'),
    // 依赖里要有 tab，否则回调冻结在首帧的页签上。
    dependsOnTab: /\[[^\]]*\btab\b[^\]]*\]/.test(block),
  }
}

const OLD_BLOCK = `
      var refreshConnectorDomain = React.useCallback(
        async function () {
          var ids = activeProviderIds(providers)
          if (ids.length === 0) return
          try {
            var result = await fetchDomain('connector', props.sessionId, ids)
            setDomain(result)
            setDisabledConnectors(disabledIdsOf(result))
          } catch (error) {
            void error
          }
        },
        [props.sessionId, providers.activeProviders],
      )
`

test('连接器刷新：失败要说出来，且把原因写进域状态', () => {
  const block = refreshBlock(readFileSync(PANEL, 'utf8'))
  const result = audit(block)
  assert.equal(result.noticesFailure, true, '失败分支又变回静默了：用户授权完看不到任何反馈')
  assert.equal(
    result.recordsFailure,
    true,
    '失败没走 domainFailed()：域状态会停在 loading 或吞掉原因',
  )
})

test('连接器刷新：不再整段吞掉异常', () => {
  const block = refreshBlock(readFileSync(PANEL, 'utf8'))
  assert.equal(audit(block).swallows, false, 'catch 里又出现 void error：这是本轮修掉的那个形态')
})

test('连接器刷新：只在连接器页签改 domain，别把当前页签灌成别的域', () => {
  const block = refreshBlock(readFileSync(PANEL, 'utf8'))
  assert.equal(
    audit(block).guardsDomain,
    true,
    'setDomain 少了页签守卫：授权期间切到专家页，关弹层会把专家列表换成连接器行',
  )
  assert.equal(
    audit(block).dependsOnTab,
    true,
    '依赖里没有 tab：回调冻结在首帧页签上，守卫等于没写',
  )
})

test('连接器刷新：停用表无条件写回，与页签无关', () => {
  const block = refreshBlock(readFileSync(PANEL, 'utf8'))
  assert.equal(
    audit(block).writesDisabled,
    true,
    '停用表只在连接器页签写回：切到别的页签时 toggleConnector() 拿的是旧表',
  )
})

test('反向控制：抽之前那份实现必须被同一套判据判失败', () => {
  const before = audit(OLD_BLOCK)
  assert.equal(before.noticesFailure, false)
  assert.equal(before.recordsFailure, false)
  assert.equal(before.swallows, true, '吞异常的判据抓不住 void error，等于没有这条检查')
  assert.equal(before.guardsDomain, false)
  assert.equal(before.dependsOnTab, false)
})
