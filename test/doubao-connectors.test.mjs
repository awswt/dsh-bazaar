// 豆包连接器域的行为边界。
//
// 这里要证的几件事，都是「看起来能跑但其实会骗人」的地方：
//
// 1. `state` 只回答「这台机器能不能挂起来」。161 个连接器里有 11 个上游不下发
//    `mcp_config`（走豆包侧 OAuth），把它们标成 `connectable` 会让界面给出一个
//    点了必然失败的「连接」按钮，所以夹具里专门留了企业微信这一条无 config 的。
// 2. `mcp_config` 不是必有键。读 `it.mcp_config.slice()` 这类写法会 `TypeError`，
//    而 `typeof undefined === 'undefined'` 恰好让 `hasConfig` 判对 —— 这个巧合要
//    用测试钉住，避免以后有人「顺手」改成 `!== undefined` 之外的形式。
// 3. 写动作必须收敛。挂载 MCP server 要写 `cordis.patch.yml` 并热挂，属编排层
//    `lib/connector-provision.js` 的职责；provider 越权改宿主配置会让「谁改了配置」
//    无法追溯，所以 8 个真会改宿主状态的动作一律显式报不支持，只留 `copy-config`
//    产出可粘贴片段。
// 4. `dz_` 前缀是刻意的：`bz_` 已被 bazaar/workbuddy 占用，同前缀会让两家的
//    server 名在同一份 patch 里互相覆盖。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildPatchSnippet,
  createDoubaoConnectors,
  describeConnector,
} from '../lib/providers/doubao/connectors.js'
import { tempDir } from './temp.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(HERE, 'fixtures', 'doubao')

function readFixture(name) {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8'))
}

const CONNECTORS = readFixture('connectors-sample.json')

function fixtureOf(id) {
  const found = CONNECTORS.find((item) => item.connector_id === id)
  assert.notEqual(found, undefined, '夹具里没有连接器 ' + id)
  return found
}

const NOTION = '356238339842'
const BAIDU_PAN = '360760321538'
const WECOM = '354809861378'

/**
 * 假上游：市场轴按 `pages` 逐页返回（外层包一层插件，模拟真实响应形状），
 * 已装轴返回 `installed`，详情轴返回 `detail`。
 *
 * `failWith` 让所有路由统一失败，用来驱动「上游挂了但有旧缓存 → stale」。
 * 翻页游标用的是上游真实的 `next_page_token` —— 这里刻意不放 `page_token`，
 * 谁把游标字段写回 `page_token`，分页用例就会只拿到第一页而失败。
 *
 * 授权三态：`authUrl` 给普通 OAuth 的链接；`authAttempt` 给扫码型的轮询会话；
 * `authFailure`/`authPending` 分别驱动 `oauth/status` 的失败与未完成。
 */
function fakeHttp(options = {}) {
  const calls = []
  const installed = options.installed ?? []
  const failWith = options.failWith
  const detail = options.detail ?? { auth_type: 2, auth_fields: [] }
  const authUrl = options.authUrl ?? ''
  const authAttempt = options.authAttempt ?? {}
  const authFailure = options.authFailure ?? ''
  const authPending = options.authPending === true
  const pages = options.pages ?? [
    [{ plugin_id: 'p1', display_name: '办公', vendor_name: 'doubao', connectors: CONNECTORS }],
  ]
  return {
    calls,
    async post(route, body) {
      calls.push({ route, body })
      if (failWith !== undefined) return failWith
      if (route.endsWith('/connector/oauth/authorize_url')) {
        return {
          ok: true,
          data: {
            data: {
              authorize_url: authUrl,
              auth_check_poll_config: authAttempt,
            },
          },
        }
      }
      if (route.endsWith('/connector/oauth/status')) {
        if (authFailure !== '') {
          return { ok: true, data: { data: { failure_message: authFailure } } }
        }
        return {
          ok: true,
          data: { data: authPending === true ? { status: 2 } : { attempt_status: 3 } },
        }
      }
      if (route.endsWith('/store/list_plugin')) {
        const index = Number(body?.page_token ?? '') || 0
        const rows = pages[index] ?? []
        const hasMore = index + 1 < pages.length
        return {
          ok: true,
          data: {
            data: {
              plugins: {
                items: rows,
                has_more: hasMore,
                next_page_token: hasMore ? String(index + 1) : '',
              },
            },
          },
        }
      }
      if (route.endsWith('/connector/list_by_user')) {
        return { ok: true, data: { data: { items: installed } } }
      }
      if (route.endsWith('/connector/get_detail')) {
        return { ok: true, data: { data: detail } }
      }
      return { ok: false, code: 'BAZAAR_MARKET_UNAVAILABLE', message: 'unexpected route ' + route }
    },
  }
}

function domainOf(options) {
  return createDoubaoConnectors({ http: fakeHttp(options) })
}

test('有明文 mcp_config 的连接器判为 connectable，端点与传输方式都带出来', () => {
  const item = describeConnector(fixtureOf(NOTION), { pluginName: '办公' })
  assert.equal(item.id, NOTION)
  assert.equal(item.state, 'connectable')
  assert.equal(item.url, 'https://mcp.notion.com/mcp')
  assert.equal(item.transport, 'streamable-http')
  assert.equal(item.authType, 'oauth')
  assert.equal(item.lastReason, null)
  // 没装过的时候 installed 必须是 null（而不是 false）：null 表示「不知道」，
  // false 会被界面当成「明确未安装」。
  assert.equal(item.installed, null)
  assert.equal(item.enabled, false)
})

test('transport_type=2 判为 sse，不是硬编码 streamable-http', () => {
  const item = describeConnector(fixtureOf(BAIDU_PAN), {})
  assert.equal(item.state, 'connectable')
  assert.equal(item.transport, 'sse')
  assert.equal(item.url, 'https://mcp-pan.baidu.com/sse')
})

test('没有 mcp_config 的连接器判为 needs-config，并说明为什么本机挂不起来', () => {
  const raw = fixtureOf(WECOM)
  // 先钉住夹具事实：这条真的没有 mcp_config 键。
  assert.equal('mcp_config' in raw, false)
  const item = describeConnector(raw, {})
  assert.equal(item.state, 'needs-config')
  assert.equal(item.url, '')
  assert.equal(item.serverName, '')
  assert.equal(item.lastReason.code, 'needs-config')
  assert.match(item.lastReason.message, /豆包侧 OAuth/)
})

test('端点存在但为空串时同样判 needs-config（有 config 不等于能连）', () => {
  const item = describeConnector(
    { connector_id: 'x', mcp_config: { endpoint: '', transport_type: 1 } },
    {},
  )
  assert.equal(item.state, 'needs-config')
  assert.equal(item.lastReason.code, 'needs-config')
})

test('已装条目按 connector_id join 进来，只影响 enabled/authStatus 不改 state', () => {
  const installed = { connector_id: NOTION, enabled: true, auth_status: 2, connect_status: 1 }
  const item = describeConnector(fixtureOf(NOTION), { installed })
  assert.equal(item.state, 'connectable')
  assert.equal(item.enabled, true)
  assert.equal(item.authStatus, 2)
  assert.equal(item.connectStatus, 1)
})

test('插件上下文透传成 vendor 与 category，缺 vendor_name 时回落 doubao', () => {
  const withVendor = describeConnector(fixtureOf(NOTION), {
    pluginName: '办公',
    vendor: 'bytedance',
  })
  assert.equal(withVendor.vendor, 'bytedance')
  assert.equal(withVendor.category, '办公')
  const bare = describeConnector(fixtureOf(NOTION), {})
  assert.equal(bare.vendor, 'doubao')
  assert.equal(bare.category, '')
})

test('buildPatchSnippet 产出 dz_ 前缀与可粘贴的 cordis patch 片段', () => {
  const item = describeConnector(fixtureOf(NOTION), {})
  const built = buildPatchSnippet(item)
  // bz_ 已被 workbuddy 占用，撞名会让两家的 server 在同一份 patch 里互相覆盖。
  assert.equal(built.serverName, 'dz_' + NOTION.toLowerCase())
  const lines = built.snippet.split('\n')
  assert.equal(lines[0], 'plugins:')
  assert.equal(lines[1], '  "@deepseek-ai/dsh-mcp-client":')
  assert.equal(lines[2], '    servers:')
  assert.equal(lines[3], '      ' + built.serverName + ':')
  assert.match(built.snippet, /transport: streamable-http/)
  assert.match(built.snippet, /url: https:\/\/mcp\.notion\.com\/mcp/)
  // 末尾带换行，粘贴进 yml 不会和下一段粘在同一行。
  assert.equal(built.snippet.endsWith('\n'), true)
})

test('buildPatchSnippet 把 headers 逐键写成 JSON 字符串，非字符串值跳过', () => {
  const item = describeConnector(
    {
      connector_id: 'abc',
      mcp_config: {
        endpoint: 'https://example.com/mcp',
        transport_type: 1,
        headers: { server_name: 'notion', 'X-Tenant': 't1', bogus: 42 },
      },
    },
    {},
  )
  const built = buildPatchSnippet(item)
  assert.match(built.snippet, /headers:/)
  assert.match(built.snippet, /server_name: "notion"/)
  assert.match(built.snippet, /X-Tenant: "t1"/)
  // 数字值不写成 YAML 标量：上游约定 header 值必须是字符串，写进去会类型不符。
  assert.equal(built.snippet.includes('bogus'), false)
})

test('buildPatchSnippet 对空 id 回落 dz_connector，不产出 dz_ 空名', () => {
  const built = buildPatchSnippet({ id: '', transport: '', url: '', headers: {} })
  assert.equal(built.serverName, 'dz_connector')
  // transport 空时补 streamable-http，否则片段粘进 yml 会缺必填字段。
  assert.match(built.snippet, /transport: streamable-http/)
})

test('listConnectors 把 3 条夹具全列出来，并给出 source=live', async () => {
  const domain = domainOf()
  const outcome = await domain.listConnectors({})
  assert.equal(outcome.ok, true)
  assert.equal(outcome.items.length, 3)
  assert.equal(outcome.total, 3)
  assert.equal(outcome.source, 'live')
  const states = outcome.items.map((item) => item.state).sort()
  assert.deepEqual(states, ['connectable', 'connectable', 'needs-config'])
  assert.deepEqual(outcome.categories, ['办公'])
})

test('listConnectors 的 query 只匹配展示字段，status 支持 state 与 enabled/disabled', async () => {
  const domain = domainOf()
  const byQuery = await domain.listConnectors({ query: 'notion' })
  assert.equal(byQuery.items.length, 1)
  assert.equal(byQuery.items[0].id, NOTION)

  const byState = await domain.listConnectors({ status: 'needs-config' })
  assert.equal(byState.items.length, 1)
  assert.equal(byState.items[0].id, WECOM)

  // 没有已装条目时 enabled 全为 false，所以 enabled 筛出 0 条、disabled 筛出 3 条。
  const enabled = await domain.listConnectors({ status: 'enabled' })
  assert.equal(enabled.items.length, 0)
  const disabled = await domain.listConnectors({ status: 'disabled' })
  assert.equal(disabled.items.length, 3)
})

test('多页市场轴要翻完：游标读 next_page_token，漏读会只剩第一页', async () => {
  // 反向控制：上游只给 next_page_token、不给 page_token（与真实响应一致）。
  // 若把游标字段写回 page_token，第二页永远拿不到，下面 2 条断言会立刻失败。
  const page1 = [
    {
      plugin_id: 'p1',
      display_name: '办公',
      vendor_name: 'doubao',
      connectors: [fixtureOf(NOTION)],
    },
  ]
  const page2 = [
    {
      plugin_id: 'p2',
      display_name: '存储',
      vendor_name: 'doubao',
      connectors: [fixtureOf(BAIDU_PAN)],
    },
  ]
  const http = fakeHttp({ pages: [page1, page2] })
  const domain = createDoubaoConnectors({ http })

  const outcome = await domain.listConnectors({})
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.items.map((item) => item.id).sort(), [NOTION, BAIDU_PAN].sort())
  assert.deepEqual(outcome.categories, ['办公', '存储'])

  const pageCalls = http.calls.filter((call) => call.route.endsWith('/store/list_plugin'))
  assert.equal(pageCalls.length, 2, '两页要打两次上游，不是只打第一页')
  assert.equal(pageCalls[1].body.page_token, '1', '第二页要把上一页的 next_page_token 原样带回去')
})

test('getConnector 缺 id 报 PARAM_INVALID，找不到报 CONNECTOR_NOT_FOUND，命中返条目', async () => {
  const domain = domainOf()
  const missing = await domain.getConnector({})
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'BAZAAR_PARAM_INVALID')

  const absent = await domain.getConnector({ connectorId: 'nope' })
  assert.equal(absent.ok, false)
  assert.equal(absent.code, 'BAZAAR_CONNECTOR_NOT_FOUND')
  assert.equal(absent.connectorId, 'nope')

  const found = await domain.getConnector({ id: NOTION })
  assert.equal(found.ok, true)
  assert.equal(found.item.id, NOTION)
})

test('connectorAction 空 action 报 PARAM_INVALID，并列出全部可接受动作', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({})
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'BAZAAR_PARAM_INVALID')
  assert.equal(outcome.field, 'action')
  for (const action of ['list', 'state', 'copy-config', 'refresh', 'connect', 'authorize']) {
    assert.equal(outcome.supported.includes(action), true, '动作清单里缺 ' + action)
  }
})

test('5 个会改宿主状态的动作一律报 CONNECTOR_ACTION_UNSUPPORTED，不假装连上', async () => {
  const domain = domainOf()
  for (const action of ['remove', 'connect', 'disconnect', 'enable', 'disable']) {
    const outcome = await domain.connectorAction({ action, connectorId: NOTION })
    assert.equal(outcome.ok, false, action + ' 不该成功')
    assert.equal(outcome.code, 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED', action + ' 的码不对')
    // 提示必须把出路说清楚，否则用户只知道「不行」不知道「怎么办」。
    assert.match(outcome.message, /authorize/)
    assert.match(outcome.message, /copy-config/)
  }
})

test('action=authorize 把上游链接交出去，并如实标成「豆包侧可用」而不是「已连接」', async () => {
  const domain = domainOf({ authUrl: 'https://open.example/oauth?state=1' })
  const outcome = await domain.connectorAction({ action: 'authorize', connectorId: NOTION })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.mode, 'manual')
  assert.equal(outcome.authorizeUrl, 'https://open.example/oauth?state=1')
  assert.equal(outcome.applied, false)
  assert.equal(outcome.providerSide, true)
})

test('action=authorize 遇到扫码型（无链接但有 attempt_id）交出会话，交给前端轮询', async () => {
  const domain = domainOf({ authAttempt: { attempt_id: 'att-1', poll_interval_ms: 5000 } })
  const outcome = await domain.connectorAction({ action: 'authorize', connectorId: NOTION })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.mode, 'oauth')
  assert.equal(outcome.authorizeUrl, '')
  assert.equal(outcome.sessionId, 'att-1')
  assert.equal(outcome.interval, 5)
  assert.equal(outcome.applied, false)
})

test('action=authorize 对没有 mcp_config 也没有链接的连接器直接报不支持', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'authorize', connectorId: WECOM })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED')
  assert.equal(outcome.state, 'needs-config')
})

test('action=poll 在空会话时按「用户确认」记为完成，不假装本机挂上了 MCP server', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'poll', connectorId: NOTION })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.done, true)
  assert.equal(outcome.success, true)
  assert.equal(outcome.applied, false)
})

test('action=poll 有失败原因时如实报失败，不把「还不知道」说成「成功」', async () => {
  const domain = domainOf({ authFailure: '授权配置不可用，请联系管理员' })
  const outcome = await domain.connectorAction({
    action: 'poll',
    connectorId: NOTION,
    authorizeSessionId: 'att-1',
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.done, true)
  assert.equal(outcome.success, false)
  assert.equal(outcome.message, '授权配置不可用，请联系管理员')
})

test('action=poll 还没结果时只回 done:false，不提前报成功', async () => {
  const domain = domainOf({ authPending: true })
  const outcome = await domain.connectorAction({
    action: 'poll',
    connectorId: NOTION,
    authorizeSessionId: 'att-1',
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.done, false)
})

test('action=cancel 只停本机轮询，不编造一个不存在的上游取消调用', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'cancel', connectorId: NOTION })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.cancelled, true)
})

test('action=state 只回状态，不返回整条连接器', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'state', connectorId: NOTION })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.connectorId, NOTION)
  assert.equal(outcome.state, 'connectable')
  assert.equal(outcome.lastReason, null)
  assert.equal(outcome.items, undefined)
})

test('action=copy-config 对有端点的连接器返回片段，authHint 取自详情接口', async () => {
  const domain = domainOf({ detail: { auth_type: 2, auth_fields: [{ name: 'token' }] } })
  const outcome = await domain.connectorAction({ action: 'copy-config', connectorId: NOTION })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.serverName, 'dz_' + NOTION.toLowerCase())
  assert.equal(outcome.transport, 'streamable-http')
  assert.equal(outcome.url, 'https://mcp.notion.com/mcp')
  assert.match(outcome.snippet, /@deepseek-ai\/dsh-mcp-client/)
  assert.equal(outcome.authHint, 2)
})

test('action=copy-config 对 needs-config 的连接器报不支持，并带上原因', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'copy-config', connectorId: WECOM })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED')
  assert.equal(outcome.state, 'needs-config')
  assert.match(outcome.message, /没有可用的 mcp_config/)
})

test('action 带 connectorId 缺失时报 PARAM_INVALID，把动作名写进提示', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'state' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'BAZAAR_PARAM_INVALID')
  assert.match(outcome.message, /^state 需要 connectorId/)
})

test('action=refresh 清掉内存与磁盘缓存后重新拉上游', async () => {
  const cacheDir = await tempDir('bz-doubao-connectors-refresh-')
  const http = fakeHttp()
  const domain = createDoubaoConnectors({ http, paths: { cache: cacheDir } })

  const first = await domain.listConnectors({})
  assert.equal(first.source, 'live')
  const callsAfterFirst = http.calls.length

  // 第二次走内存，不该再打上游。
  const second = await domain.listConnectors({})
  assert.equal(second.source, 'memory')
  assert.equal(http.calls.length, callsAfterFirst)

  const refreshed = await domain.connectorAction({ action: 'refresh' })
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.source, 'live')
  assert.equal(http.calls.length > callsAfterFirst, true)
})

test('invalidate 必须连磁盘快照一起删，只清内存会读回旧盘还自称已失效', async () => {
  const cacheDir = await tempDir('bz-doubao-connectors-invalidate-')
  const first = fakeHttp()
  const warm = createDoubaoConnectors({ http: first, paths: { cache: cacheDir } })
  await warm.listConnectors({})
  const cacheFile = path.join(cacheDir, 'connectors.json')
  assert.equal(existsSync(cacheFile), true, '前提：第一次拉取应当把快照落盘')

  const second = fakeHttp()
  const domain = createDoubaoConnectors({ http: second, paths: { cache: cacheDir } })
  domain.invalidate()
  // 删盘是 fire-and-forget（保持同步签名），给它一个 tick 落地
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(existsSync(cacheFile), false, 'invalidate 之后磁盘快照必须不在了')

  const outcome = await domain.listConnectors({})
  assert.equal(outcome.source, 'live', '缓存作废后必须重新打上游')
  assert.equal(second.calls.length > 0, true)
})

test('上游失败但内存里有旧值时返 stale，而不是「没有连接器」', async () => {
  const http = fakeHttp()
  const domain = createDoubaoConnectors({ http })
  const first = await domain.listConnectors({})
  assert.equal(first.items.length, 3)

  // 把上游切成全失败，再强制重拉。
  http.post = async () => ({ ok: false, code: 'BAZAAR_MARKET_UNAVAILABLE', message: '上游 502' })
  const stale = await domain.listConnectors({ refresh: true })
  assert.equal(stale.ok, true)
  assert.equal(stale.source, 'stale')
  assert.equal(stale.stale, true)
  assert.equal(stale.items.length, 3)
  assert.match(stale.warning, /502/)
})

test('上游失败且没有任何旧值时把失败信封原样上抛', async () => {
  const domain = domainOf({
    failWith: { ok: false, code: 'BAZAAR_MARKET_AUTH_REQUIRED', message: '需要登录' },
  })
  const outcome = await domain.listConnectors({})
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'BAZAAR_MARKET_AUTH_REQUIRED')
})

test('磁盘缓存跨实例复用：第二个实例一次上游都不打', async () => {
  const cacheDir = await tempDir('bz-doubao-connectors-disk-')
  const httpA = fakeHttp()
  const a = createDoubaoConnectors({ http: httpA, paths: { cache: cacheDir } })
  const first = await a.listConnectors({})
  assert.equal(first.source, 'live')

  const httpB = fakeHttp()
  const b = createDoubaoConnectors({ http: httpB, paths: { cache: cacheDir } })
  const second = await b.listConnectors({})
  assert.equal(second.source, 'cache')
  assert.equal(second.items.length, 3)
  assert.equal(httpB.calls.length, 0)
})

test('ttl 过期后磁盘缓存不再命中，重新拉上游', async () => {
  const cacheDir = await tempDir('bz-doubao-connectors-ttl-')
  const httpA = fakeHttp()
  const a = createDoubaoConnectors({ http: httpA, paths: { cache: cacheDir }, ttlMs: 1 })
  await a.listConnectors({})
  await new Promise((resolve) => setTimeout(resolve, 12))

  const httpB = fakeHttp()
  const b = createDoubaoConnectors({ http: httpB, paths: { cache: cacheDir }, ttlMs: 1 })
  const second = await b.listConnectors({})
  assert.equal(second.source, 'live')
  assert.equal(httpB.calls.length > 0, true)
})

test('http 缺少 post 时构造即报错', () => {
  assert.throws(() => createDoubaoConnectors({ http: {} }), /createDoubaoConnectors 需要 http/)
})
