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
// 3. 写动作必须走编排层，不能自己拼配置。挂载 MCP server 要写 `cordis.patch.yml` 并热挂，
//    这件事由 `src/core/connector-provision.ts` 统一做（entry id、server name、模板转义、串行写盘
//    都在那里），provider 只负责把「哪一条连接器」翻译成「一份 spec」再交给它。所以
//    `connect`/`disconnect`/`enable`/`disable` 必须注入 provisioner 才动手；没注入时明确
//    报「挂载通道不可用」，绝不写一份「看起来已连接」的记录。
// 4. `dz_` 前缀是刻意的：`bz_` 已被 bazaar/workbuddy 占用，同前缀会让两家的
//    server 名在同一份 patch 里互相覆盖。注意 `buildPatchSnippet` 的 `dz_` 只是「手工粘贴
//    片段」用的名字，真正挂载时 server name 由 provisioner 的 `serverNameFor` 派生（`bz_` 前缀）。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildPatchSnippet,
  createDoubaoConnectors,
  describeConnector,
  type DoubaoConnectorProvisioner,
  type DoubaoConnectorsHttp,
  type DoubaoCredentialsChannel,
  type SessionEnabledForFn,
} from '../dist/providers/doubao/connectors.js'
import {
  buildEntry,
  entryIdFor,
  serverNameFor,
  type ProvisionedMcpSpec,
} from '../dist/core/connector-provision.js'
import { createOAuthSessions } from '../dist/core/oauth-session.js'
import type { FailEnvelope, PlainObject } from '../dist/types/common.js'
import { tempDir } from './temp.ts'

interface RawConnectorFixture extends PlainObject {
  connector_id: string
  display_name?: string
  type?: number
  auth_type?: number
  mcp_config?: PlainObject
}

interface PluginPageRow {
  plugin_id: string
  display_name: string
  vendor_name: string
  connectors: RawConnectorFixture[]
}

interface FakeHttpOptions {
  installed?: PlainObject[]
  failWith?: FailEnvelope
  detail?: PlainObject
  authUrl?: string
  authAttempt?: PlainObject
  authFailure?: string
  authPending?: boolean
  pages?: PluginPageRow[][]
}

interface FakeHttpCall {
  route: string
  body: PlainObject | undefined
}

interface FakeHttpClient extends DoubaoConnectorsHttp {
  calls: FakeHttpCall[]
}

interface FakeProvisionerOptions {
  mounted?: string[]
  applied?: boolean
  /** 每个 serverName 的工具数；默认 1，模拟正常挂载。 */
  toolCount?: number | null
  /** loader 里被持久化停用的条目 id。 */
  disabled?: string[]
}

type FakeProvisionerCall =
  | { op: 'connect'; id: string; spec: ProvisionedMcpSpec }
  | { op: 'disconnect'; id: string; serverName: string }
  | { op: 'setDisabled'; id: string; value: boolean }

interface FakeProvisionerHandle extends DoubaoConnectorProvisioner {
  calls: FakeProvisionerCall[]
  mounted: Set<string>
}

interface FakeCredentialsHandle extends DoubaoCredentialsChannel {
  writes: Array<{ ref: string; value: unknown }>
  read: () => string
}

interface DomainOfOptions extends FakeHttpOptions {
  provisioner?: DoubaoConnectorProvisioner | null
  credentials?: DoubaoCredentialsChannel | null
  oauthSessions?: import('../dist/core/oauth-session.js').OAuthSessionStore | null
  redirectUriFor?: (() => string | null) | null
  fetchImpl?: typeof globalThis.fetch
  sessionEnabledFor?: SessionEnabledForFn
  toolWaitMs?: number
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(HERE, 'fixtures', 'doubao')

function readFixture(name: string): RawConnectorFixture[] {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as RawConnectorFixture[]
}

const CONNECTORS = readFixture('connectors-sample.json')

function fixtureOf(id: string): RawConnectorFixture {
  const found = CONNECTORS.find((item) => item.connector_id === id)
  assert.notEqual(found, undefined, '夹具里没有连接器 ' + id)
  if (found === undefined) throw new Error('夹具里没有连接器 ' + id)
  return found
}

/**
 * type=1 但不带 mcp_config 的普通条目。真实目录里这类有 17 条，详情接口
 * 有可能补回端点；这里用于「详情也没有端点」的兜底分支，不能拿 type=2 的
 * 云端托管条目冒充——那类条目已经在查询层被过滤，根本到不了动作层。
 */
function missingConfigConnector(): RawConnectorFixture {
  const item: RawConnectorFixture = {
    ...fixtureOf(NOTION),
    connector_id: 'missing-config',
    display_name: '缺端点普通连接器',
    type: 1,
  }
  delete item.mcp_config
  return item
}

function pagesOf(connectors: RawConnectorFixture[]): PluginPageRow[][] {
  return [[{ plugin_id: 'p1', display_name: '办公', vendor_name: 'doubao', connectors }]]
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
function fakeHttp(options: FakeHttpOptions = {}): FakeHttpClient {
  const calls: FakeHttpCall[] = []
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
      const record = body !== null && typeof body === 'object' ? (body as PlainObject) : undefined
      calls.push({ route, body: record })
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
        const index = Number(record?.page_token ?? '') || 0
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

/**
 * 假挂载通道：entry id 与 server name 直接用真实的纯函数派生，这样断言里出现的名字
 * 就是生产环境里会写进 `cordis.patch.yml` 的那个名字，不会出现「测试里好看、线上撞名」。
 * `mounted` 是可传入的初值，用来驱动「已连接」态。
 */
function fakeProvisioner(options: FakeProvisionerOptions = {}): FakeProvisionerHandle {
  const calls: FakeProvisionerCall[] = []
  const mounted = new Set<string>(options.mounted ?? [])
  const disabled = new Set<string>(options.disabled ?? [])
  return {
    calls,
    mounted,
    entryIdFor,
    serverNameFor,
    buildEntry,
    async connect({ id, spec }) {
      calls.push({ op: 'connect', id, spec })
      mounted.add(id)
      return {
        ok: true,
        id,
        serverName: spec.name,
        persisted: true,
        applied: options.applied !== false,
        created: mounted.size === 1,
      }
    },
    async disconnect({ id, serverName }) {
      calls.push({ op: 'disconnect', id, serverName })
      mounted.delete(id)
      return { ok: true, id, applied: true, persisted: true, removed: true }
    },
    async setDisabled(id, value) {
      calls.push({ op: 'setDisabled', id, value })
      if (mounted.has(id) === false) return { ok: true, applied: false, reason: 'not-mounted' }
      if (value === true) disabled.add(id)
      else disabled.delete(id)
      return { ok: true, applied: true }
    },
    entryDisabled(id) {
      return disabled.has(id)
    },
    async status(ids) {
      return {
        mounted: ids.filter((id) => mounted.has(id)),
        missing: ids.filter((id) => mounted.has(id) === false),
      }
    },
    toolCountFor() {
      return options.toolCount === undefined ? 1 : options.toolCount
    },
  }
}

/** 假凭据通道：只记写入，`configured` 由调用方指定；写入后要变 true，否则回连会再次发起授权。 */
function fakeCredentials(options: { configured?: boolean } = {}): FakeCredentialsHandle {
  const writes: Array<{ ref: string; value: unknown }> = []
  let configured = options.configured === true
  return {
    writes,
    describe() {
      return { configured, source: 'memory', writable: true }
    },
    write(ref, value) {
      writes.push({ ref, value })
      configured = true
      return { ok: true }
    },
    read() {
      return ''
    },
  }
}

function domainOf(options: DomainOfOptions = {}) {
  return createDoubaoConnectors({
    http: fakeHttp(options),
    provisioner: options.provisioner,
    credentials: options.credentials,
    oauthSessions: options.oauthSessions,
    redirectUriFor: options.redirectUriFor,
    fetchImpl: options.fetchImpl,
    sessionEnabledFor: options.sessionEnabledFor,
    toolWaitMs: options.toolWaitMs,
  })
}

function asRecord(value: unknown): PlainObject {
  return value as PlainObject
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
  assert.equal(item.providerHosted, true, 'type=2 要标成豆包云端托管')
  assert.ok(item.lastReason !== null)
  assert.equal(item.lastReason.code, 'needs-config')
  assert.match(item.lastReason.message, /豆包云端托管/)
  assert.match(item.lastReason.message, /只在豆包客户端内运行/)
})

test('端点存在但为空串时同样判 needs-config（有 config 不等于能连）', () => {
  const item = describeConnector(
    { connector_id: 'x', mcp_config: { endpoint: '', transport_type: 1 } },
    {},
  )
  assert.equal(item.state, 'needs-config')
  assert.ok(item.lastReason !== null)
  assert.equal(item.lastReason.code, 'needs-config')
})

test('已装条目按 connector_id join 进来，只影响 enabled/authStatus 不改 state', () => {
  const installed = { connector_id: NOTION, enabled: true, auth_status: 2, connect_status: 1 }
  const item = describeConnector(fixtureOf(NOTION), { installed })
  assert.equal(item.state, 'connectable')
  assert.equal(item.enabled, true)
  assert.equal(item.authStatus, 2)
  assert.equal(item.connectStatus, 1)
  assert.equal(item.providerSideAuthorized, true, 'auth_status=2 是豆包侧已授权的唯一事实')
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

test('listConnectors 只列本机可操作条目，type=2 云端托管在查询层就被过滤', async () => {
  const domain = domainOf()
  const outcome = await domain.listConnectors({})
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.items.length, 2, '夹具 3 条里只有 2 条能挂，type=2 不应出现在列表')
  assert.equal(outcome.total, 2)
  assert.equal(outcome.source, 'live')
  assert.equal(
    outcome.items.some((item) => item.id === WECOM),
    false,
    '企业微信是 type=2 云端托管，不能出现在可操作列表里',
  )
  const states = outcome.items.map((item) => item.state).sort()
  assert.deepEqual(states, ['connectable', 'connectable'])
  assert.deepEqual(outcome.categories, ['办公'])
})

test('listConnectors 的 query 只匹配展示字段，status 按 stateKey 与 enabled/disabled 筛', async () => {
  const domain = domainOf()
  const byQuery = await domain.listConnectors({ query: 'notion' })
  assert.equal(byQuery.ok, true)
  if (!byQuery.ok) return
  assert.equal(byQuery.items.length, 1)
  assert.equal(byQuery.items[0]?.id, NOTION)

  // 云端托管条目即使按名字搜也搜不到——列表层没有它。
  const byHostedName = await domain.listConnectors({ query: 'wecom' })
  assert.equal(byHostedName.ok, true)
  if (!byHostedName.ok) return
  assert.equal(byHostedName.items.length, 0)

  // `enabled` 现在回答「本机是否允许使用」：没注入 provisioner、没被会话停用，
  // 两条可挂条目都是 enabled；它不再等同于「豆包侧 installed.enabled」。
  const enabled = await domain.listConnectors({ status: 'enabled' })
  assert.equal(enabled.ok, true)
  if (!enabled.ok) return
  assert.equal(enabled.items.length, 2)
  const disabled = await domain.listConnectors({ status: 'disabled' })
  assert.equal(disabled.ok, true)
  if (!disabled.ok) return
  assert.equal(disabled.items.length, 0)
})

test('enabled 跟随本机停用（patch disabled / 会话停用），不跟随豆包侧 installed', async () => {
  const provisioner = fakeProvisioner({ disabled: [entryIdFor('doubao', NOTION)] })
  const domain = domainOf({ provisioner })
  const outcome = await domain.listConnectors({})
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  const notion = outcome.items.find((item) => item.id === NOTION)
  const baidu = outcome.items.find((item) => item.id === BAIDU_PAN)
  assert.notEqual(notion, undefined)
  assert.equal(notion?.enabled, false, 'patch disabled 的条目不能算 enabled')
  assert.equal(notion?.stateDetail.enabled, false)
  assert.equal(baidu?.enabled, true, '豆包侧没装过也必须显示本机可用')

  // 会话级停用同样压过 enabled。
  const sessionDomain = domainOf({
    provisioner,
    sessionEnabledFor: (_sessionId, id) => id !== BAIDU_PAN,
  })
  const bySession = await sessionDomain.listConnectors({ sessionId: 's1' })
  assert.equal(bySession.ok, true)
  if (!bySession.ok) return
  assert.equal(bySession.items.find((item) => item.id === BAIDU_PAN)?.enabled, false)
})

test('旧缓存里残留的云端托管条目也会在读取时被过滤', async () => {
  const dir = await tempDir('bz-doubao-cache-filter-')
  const cached = [describeConnector(fixtureOf(NOTION), {}), describeConnector(fixtureOf(WECOM), {})]
  writeFileSync(
    path.join(dir, 'connectors.json'),
    JSON.stringify({ items: cached, savedAt: Date.now(), schema: 2 }),
    'utf8',
  )
  const domain = createDoubaoConnectors({
    http: fakeHttp({
      failWith: { ok: false, code: 'BAZAAR_MARKET_UNAVAILABLE', message: 'offline' },
    }),
    paths: { cache: dir },
  })
  const outcome = await domain.listConnectors({})
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.source, 'cache')
  assert.equal(outcome.items.length, 1)
  assert.equal(outcome.items[0]?.id, NOTION)
  assert.equal(
    outcome.items.some((item) => item.providerHosted === true),
    false,
    '缓存不是免检通道：旧 providers 数据同样不能把云端托管漏出来',
  )
})

test('多页市场轴要翻完：游标读 next_page_token，漏读会只剩第一页', async () => {
  // 反向控制：上游只给 next_page_token、不给 page_token（与真实响应一致）。
  // 若把游标字段写回 page_token，第二页永远拿不到，下面 2 条断言会立刻失败。
  const page1: PluginPageRow[] = [
    {
      plugin_id: 'p1',
      display_name: '办公',
      vendor_name: 'doubao',
      connectors: [fixtureOf(NOTION)],
    },
  ]
  const page2: PluginPageRow[] = [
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
  if (!outcome.ok) return
  assert.deepEqual(outcome.items.map((item) => item.id).sort(), [NOTION, BAIDU_PAN].sort())
  assert.deepEqual(outcome.categories, ['办公', '存储'])

  const pageCalls = http.calls.filter((call) => call.route.endsWith('/store/list_plugin'))
  assert.equal(pageCalls.length, 2, '两页要打两次上游，不是只打第一页')
  assert.equal(pageCalls[1]?.body?.page_token, '1', '第二页要把上一页的 next_page_token 原样带回去')
})

test('getConnector 缺 id 报 PARAM_INVALID，找不到报 CONNECTOR_NOT_FOUND，命中返条目', async () => {
  const domain = domainOf()
  const missing = await domain.getConnector({})
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.code, 'BAZAAR_PARAM_INVALID')

  const absent = await domain.getConnector({ connectorId: 'nope' })
  assert.equal(absent.ok, false)
  if (!absent.ok) {
    assert.equal(absent.code, 'BAZAAR_CONNECTOR_NOT_FOUND')
    assert.equal(absent.connectorId, 'nope')
  }

  const found = await domain.getConnector({ id: NOTION })
  assert.equal(found.ok, true)
  if (found.ok) assert.equal(found.item.id, NOTION)
})

test('connectorAction 空 action 报 PARAM_INVALID，并列出全部可接受动作', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({})
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, 'BAZAAR_PARAM_INVALID')
  assert.equal(outcome.field, 'action')
  const supported = outcome.supported as string[]
  for (const action of ['list', 'state', 'copy-config', 'refresh', 'connect', 'authorize']) {
    assert.equal(supported.includes(action), true, '动作清单里缺 ' + action)
  }
})

test('只剩 remove 一个动作报 CONNECTOR_ACTION_UNSUPPORTED：其余写动作现在真做', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'remove', connectorId: NOTION })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED')
  // 提示必须把出路说清楚，否则用户只知道「不行」不知道「怎么办」。
  assert.match(outcome.message, /disconnect/)
  assert.match(outcome.message, /authorize/)
})

test('没注入 provisioner 时 connect 明确报挂载通道不可用，不写一份「看起来已连接」的记录', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'connect', connectorId: NOTION })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, 'BAZAAR_CONNECTOR_HOT_APPLY')
  assert.match(outcome.message, /挂载通道不可用/)
})

test('connect 把连接器真的挂进宿主：server name 走 provisioner 派生，spec 里带 expandTemplates', async () => {
  const provisioner = fakeProvisioner()
  const domain = domainOf({ provisioner })
  const rawOutcome = await domain.connectorAction({ action: 'connect', connectorId: NOTION })
  const outcome = asRecord(rawOutcome)
  assert.equal(outcome.ok, true, '挂载该成功：' + String(outcome.message))
  assert.equal(outcome.action, 'connect')
  assert.equal(outcome.done, true)
  assert.equal(outcome.applied, true)
  assert.equal(outcome.entryId, entryIdFor('doubao', NOTION))
  assert.equal(outcome.serverName, serverNameFor('doubao', NOTION, ''))

  const call = provisioner.calls.find(
    (row): row is Extract<FakeProvisionerCall, { op: 'connect' }> => row.op === 'connect',
  )
  assert.notEqual(call, undefined)
  if (call === undefined) return
  assert.equal(call.id, entryIdFor('doubao', NOTION))
  // 端点与传输方式必须原样交给编排层，不能在 provider 里再猜一遍。
  assert.equal(call.spec.url, 'https://mcp.notion.com/mcp')
  assert.equal(call.spec.transport, 'streamable-http')
  // expandTemplates 漏写，`${credential:...}` 会原样发给 MCP server —— 这条必须钉死。
  assert.equal(call.spec.expandTemplates, true)
  // oauth 类的令牌在豆包侧，本机不塞 Authorization。
  assert.equal('Authorization' in (call.spec.headers ?? {}), false)
})

test('百度网盘走官方 OOB 授权，粘贴回调 URL 后按 Bearer 挂载并验收工具数', async () => {
  const provisioner = fakeProvisioner({ toolCount: 4 })
  const credentials = fakeCredentials()
  const domain = domainOf({ provisioner, credentials, toolWaitMs: 0 })
  const asked = asRecord(
    await domain.connectorAction({ action: 'connect', connectorId: BAIDU_PAN }),
  )
  assert.equal(asked.ok, true, String(asked.message))
  assert.equal(asked.needsFields, true)
  assert.equal(asked.needsToken, true)
  assert.equal(asked.providerSide, false)
  assert.equal(asked.applied, false)
  assert.equal(provisioner.calls.length, 0, '拿到 token 前不能空挂载 MCP')
  const authorize = new URL(String(asked.authorizeUrl))
  assert.equal(authorize.origin, 'https://openapi.baidu.com')
  assert.equal(authorize.searchParams.get('redirect_uri'), 'oob')
  assert.equal(authorize.searchParams.get('response_type'), 'token')

  // 用户从百度 OOB 结果页复制整条 URL；适配层要从中提取 access_token，而不是
  // 把整条 URL 当令牌写进凭据库。
  const filled = asRecord(
    await domain.connectorAction({
      action: 'connect',
      connectorId: BAIDU_PAN,
      token:
        'https://openapi.baidu.com/oauth/2.0/login_success#access_token=baidu-access-token-123&expires_in=3600',
    }),
  )
  assert.equal(filled.ok, true, String(filled.message))
  assert.equal(filled.done, true)
  assert.equal(filled.applied, true)
  assert.equal(filled.toolCount, 4)
  assert.equal(filled.providerSide, false)
  assert.equal(credentials.writes.length, 1)
  assert.equal(credentials.writes[0]?.value, 'baidu-access-token-123')

  const call = provisioner.calls.find(
    (row): row is Extract<FakeProvisionerCall, { op: 'connect' }> => row.op === 'connect',
  )
  assert.ok(call !== undefined, '拿到 token 后必须真正挂载')
  // 百度网盘 SSE 只认查询参数：token 必须在 URL 里，且保留 credential 模板，
  // 不能编码成 `%24%7B...%7D`。宿主不认 sse，必须走 stdio 桥。
  assert.equal(call.spec.transport, 'stdio')
  assert.equal(
    call.spec.env?.BAZAAR_MCP_URL,
    'https://mcp-pan.baidu.com/sse?access_token=${credential:' +
      (credentials.writes[0]?.ref ?? '') +
      '}',
  )
  assert.equal(call.spec.headers?.Authorization, undefined)
})

test('标准 MCP OAuth 适配器：connect 发起本机授权，poll 换令牌后挂载并验收工具', async () => {
  const provisioner = fakeProvisioner({ toolCount: 3 })
  const credentials = fakeCredentials()
  const sessions = createOAuthSessions()
  const notionUrl = 'https://mcp.notion.com/mcp'
  const prm = 'https://mcp.notion.com/.well-known/oauth-protected-resource'
  const issuer = 'https://auth.notion.example'
  const metadataUrl = issuer + '/.well-known/oauth-authorization-server'
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === notionUrl) {
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': `Bearer resource_metadata="${prm}"` },
      })
    }
    if (url === prm) {
      return new Response(
        JSON.stringify({
          resource: notionUrl,
          authorization_servers: [issuer],
          scopes_supported: ['read'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === metadataUrl) {
      return new Response(
        JSON.stringify({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          registration_endpoint: issuer + '/register',
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === issuer + '/register') {
      return new Response(JSON.stringify({ client_id: 'client-notion' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === issuer + '/token') {
      return new Response(
        JSON.stringify({
          access_token: 'notion-token',
          refresh_token: 'notion-refresh',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
  }
  const domain = domainOf({
    provisioner,
    credentials,
    oauthSessions: sessions,
    redirectUriFor: () => 'https://host.example/dsh-bazaar/oauth/callback',
    fetchImpl,
    toolWaitMs: 0,
  })
  const started = asRecord(await domain.connectorAction({ action: 'connect', connectorId: NOTION }))
  assert.equal(started.ok, true, String(started.message))
  assert.equal(started.mode, 'oauth')
  assert.equal(started.providerSide, false)
  assert.equal(started.applied, false)
  assert.match(String(started.authorizeUrl), /auth\.notion\.example\/authorize/)
  assert.equal(provisioner.calls.length, 0, '标准 OAuth 授权前不空挂载')

  const state = String(started.sessionId)
  const settled = sessions.settle({ state, code: 'notion-code' })
  assert.equal(settled.ok, true)
  const polled = asRecord(
    await domain.connectorAction({
      action: 'poll',
      connectorId: NOTION,
      authorizeSessionId: state,
    }),
  )
  assert.equal(polled.ok, true, String(polled.message))
  assert.equal(polled.done, true)
  assert.equal(polled.success, true)
  assert.equal(polled.toolCount, 3)
  assert.equal(credentials.writes.length, 1)
  assert.equal(credentials.writes[0]?.value, 'notion-token')
  const call = provisioner.calls.find(
    (row): row is Extract<FakeProvisionerCall, { op: 'connect' }> => row.op === 'connect',
  )
  assert.ok(call !== undefined)
  assert.equal(
    call.spec.headers?.Authorization,
    'Bearer ${credential:' + credentials.writes[0]?.ref + '}',
  )
})

test('空挂载（端点接受连接但 0 工具）撤回挂载，oauth 改走豆包侧授权，不谎报已连接', async () => {
  const provisioner = fakeProvisioner({ toolCount: 0 })
  const domain = domainOf({
    provisioner,
    toolWaitMs: 0,
    authUrl: 'https://doubao.example/oauth/authorize',
  })
  const outcome = asRecord(await domain.connectorAction({ action: 'connect', connectorId: NOTION }))
  assert.equal(outcome.ok, true, '连接流程本身要成功发起授权：' + String(outcome.message))
  assert.equal(outcome.action, 'connect')
  assert.equal(outcome.done, false)
  assert.equal(outcome.needsAuth, true)
  assert.equal(outcome.applied, false)
  assert.equal(outcome.toolCount, 0)
  assert.equal(outcome.mode, 'manual')
  assert.equal(outcome.authorizeUrl, 'https://doubao.example/oauth/authorize')
  assert.equal(outcome.providerSide, true)
  const disconnect = provisioner.calls.find(
    (row): row is Extract<FakeProvisionerCall, { op: 'disconnect' }> => row.op === 'disconnect',
  )
  assert.notEqual(disconnect, undefined, '空挂载必须撤回，不能留在宿主里')
  assert.equal(disconnect?.id, entryIdFor('doubao', NOTION))
})

test('有工具时不撤回挂载：已连接 + 工具数如实返回', async () => {
  const provisioner = fakeProvisioner({ toolCount: 3 })
  const domain = domainOf({ provisioner, toolWaitMs: 0 })
  const outcome = asRecord(await domain.connectorAction({ action: 'connect', connectorId: NOTION }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.done, true)
  assert.equal(outcome.applied, true)
  assert.equal(outcome.toolCount, 3)
  assert.equal(outcome.message, '已连接，连接器已挂进本会话（3 个工具）。')
  assert.equal(
    provisioner.calls.some((row) => row.op === 'disconnect'),
    false,
    '正常挂载不能被撤回',
  )
})
test('云端托管条目被查询层过滤后，直接 action 也找不到它', async () => {
  const provisioner = fakeProvisioner()
  const domain = domainOf({ provisioner })
  const outcome = await domain.connectorAction({ action: 'connect', connectorId: WECOM })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.code, 'BAZAAR_CONNECTOR_NOT_FOUND')
  assert.equal(provisioner.calls.length, 0, '不可挂载的条目不该被写进宿主')
})

test('connect 会用详情接口补端点：目录没下发、详情下发时仍能挂载', async () => {
  const provisioner = fakeProvisioner()
  // type=1 的普通 MCP，目录漏了 mcp_config；type=2 的云端托管不在这个兜底范围里。
  const noEndpoint: RawConnectorFixture = {
    ...fixtureOf(NOTION),
    connector_id: 'detail-only',
    display_name: '详情补端点',
    type: 1,
  }
  delete noEndpoint.mcp_config
  const domain = domainOf({
    provisioner,
    pages: [
      [{ plugin_id: 'p1', display_name: '办公', vendor_name: 'doubao', connectors: [noEndpoint] }],
    ],
    detail: {
      connector: {
        connector_id: 'detail-only',
        display_name: '详情补端点',
        auth_type: 2,
        mcp_config: {
          endpoint: 'https://mcp.detail-only.example/mcp',
          transport_type: 1,
          server_name: 'detail-only',
        },
      },
    },
  })
  const outcome = asRecord(
    await domain.connectorAction({ action: 'connect', connectorId: 'detail-only' }),
  )
  assert.equal(outcome.ok, true, '详情有端点时应该挂载：' + String(outcome.message))
  assert.equal(outcome.done, true)
  const call = provisioner.calls.find(
    (row): row is Extract<FakeProvisionerCall, { op: 'connect' }> => row.op === 'connect',
  )
  assert.notEqual(call, undefined)
  if (call === undefined) return
  assert.equal(call.spec.url, 'https://mcp.detail-only.example/mcp')
  assert.equal(call.spec.transport, 'streamable-http')
  assert.equal(
    call.spec.headers?.Authorization,
    undefined,
    'oauth 类的令牌仍在豆包侧，本机不塞 Authorization',
  )
})

test('需要令牌的连接器先返 needsToken 让面板弹表单，填完才真挂', async () => {
  const provisioner = fakeProvisioner()
  const credentials = fakeCredentials()
  // 夹具里 Notion 是 oauth（免令牌），这里换一条 auth_type=api-key 的连接器。
  const raw = fixtureOf(NOTION)
  const apiKeyConnector: RawConnectorFixture = { ...raw, connector_id: 'api-key-one', auth_type: 3 }
  const described = describeConnector(apiKeyConnector, {})
  assert.equal(described.authType, 'api-key')

  // 直接调 provider 内部的 connect 分支：先用一条自造的 api-key 连接器替换市场夹具。
  const scoped = createDoubaoConnectors({
    http: fakeHttp({
      pages: [
        [
          {
            plugin_id: 'p1',
            display_name: '办公',
            vendor_name: 'doubao',
            connectors: [apiKeyConnector],
          },
        ],
      ],
      detail: {
        connector: {
          ...apiKeyConnector,
          auth_fields: [
            {
              key: 'api_key',
              label: 'API Key',
              required: true,
              type: 'secret',
              placeholder: '输入 API Key',
            },
          ],
        },
      },
    }),
    provisioner,
    credentials,
  })
  const ask = asRecord(
    await scoped.connectorAction({ action: 'connect', connectorId: 'api-key-one' }),
  )
  assert.equal(ask.ok, true)
  assert.equal(ask.needsToken, true)
  assert.equal(ask.done, false)
  assert.equal(ask.credentialLabel, 'API Key')
  assert.equal(credentials.writes.length, 0, '没填令牌就不该写凭据')

  const filled = asRecord(
    await scoped.connectorAction({
      action: 'connect',
      connectorId: 'api-key-one',
      token: 'sk-test-123',
    }),
  )
  assert.equal(filled.ok, true)
  assert.equal(filled.done, true)
  assert.equal(credentials.writes.length, 1)
  const firstWrite = credentials.writes[0]
  assert.ok(firstWrite !== undefined)
  assert.equal(firstWrite.value, 'sk-test-123')
  const call = provisioner.calls.find(
    (row): row is Extract<FakeProvisionerCall, { op: 'connect' }> => row.op === 'connect',
  )
  assert.ok(call !== undefined)
  // 令牌必须走凭据模板，不能明文进 patch。字段名是 `api_key` 时按同名 header 发送。
  assert.equal(call.spec.headers?.api_key, '${credential:' + firstWrite.ref + '}')
  assert.equal(call.spec.headers?.Authorization, undefined)
  assert.equal(call.spec.expandTemplates, true)
})

test('本机 stdio 连接器：多字段写独立凭据并以 env 模板挂载', async () => {
  const provisioner = fakeProvisioner({ toolCount: 2 })
  const credentials = fakeCredentials()
  const stdioConnector: RawConnectorFixture = {
    connector_id: 'stdio-mail',
    display_name: '本机邮箱',
    type: 1,
    auth_type: 1,
    auth_fields: [
      { key: 'EMAIL_USER', label: '邮箱地址', required: true, type: 'text' },
      { key: 'EMAIL_PASSWORD', label: '邮箱授权码', required: true, type: 'secret' },
    ],
    mcp_config: {
      transport_type: 3,
      stdio_config: {
        command: 'npx',
        params: ['-y', 'email-mcp-pro'],
        env: { REGION: 'cn' },
      },
    },
  }
  const scoped = createDoubaoConnectors({
    http: fakeHttp({
      pages: [
        [
          {
            plugin_id: 'p1',
            display_name: '办公',
            vendor_name: 'doubao',
            connectors: [stdioConnector],
          },
        ],
      ],
    }),
    provisioner,
    credentials,
    toolWaitMs: 0,
  })
  const ask = asRecord(
    await scoped.connectorAction({ action: 'connect', connectorId: 'stdio-mail' }),
  )
  assert.equal(ask.ok, true)
  assert.equal(ask.needsFields, true)
  assert.equal(ask.needsToken, false)
  assert.equal(Array.isArray(ask.fields), true)
  assert.equal((ask.fields as unknown[]).length, 2)
  assert.equal(credentials.writes.length, 0)

  const filled = asRecord(
    await scoped.connectorAction({
      action: 'connect',
      connectorId: 'stdio-mail',
      values: { EMAIL_USER: 'me@example.com', EMAIL_PASSWORD: 'auth-code' },
    }),
  )
  assert.equal(filled.ok, true, String(filled.message))
  assert.equal(filled.done, true)
  assert.equal(credentials.writes.length, 2)
  const call = provisioner.calls.find(
    (row): row is Extract<FakeProvisionerCall, { op: 'connect' }> => row.op === 'connect',
  )
  assert.ok(call !== undefined)
  assert.equal(call.spec.transport, 'stdio')
  assert.equal(call.spec.command, 'npx')
  assert.deepEqual(call.spec.args, ['-y', 'email-mcp-pro'])
  assert.equal(call.spec.env?.REGION, 'cn')
  assert.match(String(call.spec.env?.EMAIL_USER), /^\$\{credential:.*_EMAIL_USER\}$/)
  assert.match(String(call.spec.env?.EMAIL_PASSWORD), /^\$\{credential:.*_EMAIL_PASSWORD\}$/)
  assert.equal(call.spec.headers?.Authorization, undefined)
})

test('disconnect 把连接器从宿主摘掉，enable/disable 只在已挂载时生效', async () => {
  const provisioner = fakeProvisioner({ mounted: [entryIdFor('doubao', NOTION)] })
  const domain = domainOf({ provisioner })

  const disabled = asRecord(
    await domain.connectorAction({ action: 'disable', connectorId: NOTION }),
  )
  assert.equal(disabled.ok, true)
  assert.equal(disabled.applied, true)

  const off = asRecord(await domain.connectorAction({ action: 'disconnect', connectorId: NOTION }))
  assert.equal(off.ok, true)
  assert.equal(off.removed, true)
  assert.equal(off.serverName, serverNameFor('doubao', NOTION, ''))

  // 已经摘掉了再停用：如实说「还没挂进宿主」，不假装成功。
  const orphan = asRecord(await domain.connectorAction({ action: 'disable', connectorId: NOTION }))
  assert.equal(orphan.ok, true)
  assert.equal(orphan.applied, false)
  assert.match(String(orphan.message), /还没挂进宿主/)
})

test('disconnect 不只摘挂载，还把宿主 credentials 里的令牌一起清掉', async () => {
  const provisioner = fakeProvisioner({ mounted: [entryIdFor('doubao', NOTION)] })
  const credentials = fakeCredentials({ configured: true })
  const domain = domainOf({ provisioner, credentials })

  const off = asRecord(await domain.connectorAction({ action: 'disconnect', connectorId: NOTION }))
  assert.equal(off.ok, true, String(off.message))
  assert.equal(off.removed, true)
  assert.equal(
    credentials.writes.some((write) => write.value === ''),
    true,
    '清除授权必须写入空值，否则下一个会话还能复用旧 token',
  )
})

test('decorate 把已挂载的条目翻成 connected，把本会话停用的翻成 session-disabled', async () => {
  const provisioner = fakeProvisioner({ mounted: [entryIdFor('doubao', NOTION)] })
  const domain = domainOf({
    provisioner,
    sessionEnabledFor: (sessionId, connectorId) => !(sessionId === 's1' && connectorId === NOTION),
  })

  const plain = await domain.listConnectors({})
  assert.equal(plain.ok, true)
  if (!plain.ok) return
  const notion = plain.items.find((item) => item.id === NOTION)
  assert.ok(notion !== undefined)
  assert.equal(notion.stateKey, 'connected')
  assert.equal(notion.connected, true)
  assert.equal(notion.stateDetail.connected, true)

  const paused = await domain.listConnectors({ sessionId: 's1' })
  assert.equal(paused.ok, true)
  if (!paused.ok) return
  const pausedNotion = paused.items.find((item) => item.id === NOTION)
  assert.ok(pausedNotion !== undefined)
  // 停用优先于已连接：面板上那个开关必须真的能翻过来。
  assert.equal(pausedNotion.stateKey, 'session-disabled')
  assert.equal(pausedNotion.stateDetail.sessionDisabled, true)

  const baidu = paused.items.find((item) => item.id === BAIDU_PAN)
  assert.ok(baidu !== undefined)
  assert.equal(baidu.stateKey, 'connectable')
  assert.equal(baidu.connected, false)
})

test('getConnector 单条也过 decorate：列表说已连接，点进去不能变成需授权', async () => {
  const provisioner = fakeProvisioner({ mounted: [entryIdFor('doubao', NOTION)] })
  const domain = domainOf({ provisioner })
  const outcome = await domain.getConnector({ id: NOTION })
  assert.equal(outcome.ok, true)
  if (outcome.ok) assert.equal(outcome.item.stateKey, 'connected')
})

test('action=authorize 把上游链接交出去，并如实标成「豆包侧可用」而不是「已连接」', async () => {
  const domain = domainOf({ authUrl: 'https://open.example/oauth?state=1' })
  const outcome = asRecord(
    await domain.connectorAction({ action: 'authorize', connectorId: NOTION }),
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.mode, 'manual')
  assert.equal(outcome.authorizeUrl, 'https://open.example/oauth?state=1')
  assert.equal(outcome.applied, false)
  assert.equal(outcome.providerSide, true)
})

test('action=authorize 遇到扫码型（无链接但有 attempt_id）交出会话，交给前端轮询', async () => {
  const domain = domainOf({ authAttempt: { attempt_id: 'att-1', poll_interval_ms: 5000 } })
  const outcome = asRecord(
    await domain.connectorAction({ action: 'authorize', connectorId: NOTION }),
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.mode, 'oauth')
  assert.equal(outcome.authorizeUrl, '')
  assert.equal(outcome.sessionId, 'att-1')
  assert.equal(outcome.interval, 5)
  assert.equal(outcome.applied, false)
})

test('action=authorize 对没有 mcp_config 也没有链接的连接器直接报不支持', async () => {
  const domain = domainOf({ pages: pagesOf([missingConfigConnector()]) })
  const outcome = await domain.connectorAction({
    action: 'authorize',
    connectorId: 'missing-config',
  })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED')
  assert.equal(outcome.state, 'needs-config')
})

test('action=poll 在空会话时按「用户确认」记为完成，不假装本机挂上了 MCP server', async () => {
  const domain = domainOf()
  const outcome = asRecord(await domain.connectorAction({ action: 'poll', connectorId: NOTION }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.done, true)
  assert.equal(outcome.success, true)
  assert.equal(outcome.applied, false)
})

test('action=poll 有失败原因时如实报失败，不把「还不知道」说成「成功」', async () => {
  const domain = domainOf({ authFailure: '授权配置不可用，请联系管理员' })
  const outcome = asRecord(
    await domain.connectorAction({
      action: 'poll',
      connectorId: NOTION,
      authorizeSessionId: 'att-1',
    }),
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.done, true)
  assert.equal(outcome.success, false)
  assert.equal(outcome.message, '授权配置不可用，请联系管理员')
})

test('action=poll 还没结果时只回 done:false，不提前报成功', async () => {
  const domain = domainOf({ authPending: true })
  const outcome = asRecord(
    await domain.connectorAction({
      action: 'poll',
      connectorId: NOTION,
      authorizeSessionId: 'att-1',
    }),
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.done, false)
})

test('action=cancel 只停本机轮询，不编造一个不存在的上游取消调用', async () => {
  const domain = domainOf()
  const outcome = asRecord(await domain.connectorAction({ action: 'cancel', connectorId: NOTION }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.cancelled, true)
})

test('action=state 只回状态，不返回整条连接器', async () => {
  const domain = domainOf()
  const outcome = asRecord(await domain.connectorAction({ action: 'state', connectorId: NOTION }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.connectorId, NOTION)
  assert.equal(outcome.state, 'connectable')
  assert.equal(outcome.lastReason, null)
  assert.equal(outcome.items, undefined)
})

test('action=copy-config 对有端点的连接器返回片段，authHint 取自详情接口', async () => {
  const domain = domainOf({ detail: { auth_type: 2, auth_fields: [{ name: 'token' }] } })
  const outcome = asRecord(
    await domain.connectorAction({ action: 'copy-config', connectorId: NOTION }),
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.serverName, 'dz_' + NOTION.toLowerCase())
  assert.equal(outcome.transport, 'streamable-http')
  assert.equal(outcome.url, 'https://mcp.notion.com/mcp')
  assert.match(String(outcome.snippet), /@deepseek-ai\/dsh-mcp-client/)
  assert.equal(outcome.authHint, 2)
})

test('action=copy-config 对 needs-config 的连接器报不支持，并带上原因', async () => {
  const domain = domainOf({ pages: pagesOf([missingConfigConnector()]) })
  const outcome = await domain.connectorAction({
    action: 'copy-config',
    connectorId: 'missing-config',
  })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED')
  assert.equal(outcome.state, 'needs-config')
  assert.match(outcome.message, /没有可用的 mcp_config/)
})

test('action 带 connectorId 缺失时报 PARAM_INVALID，把动作名写进提示', async () => {
  const domain = domainOf()
  const outcome = await domain.connectorAction({ action: 'state' })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, 'BAZAAR_PARAM_INVALID')
  assert.match(outcome.message, /^state 需要 connectorId/)
})

test('action=refresh 清掉内存与磁盘缓存后重新拉上游', async () => {
  const cacheDir = await tempDir('bz-doubao-connectors-refresh-')
  const http = fakeHttp()
  const domain = createDoubaoConnectors({ http, paths: { cache: cacheDir } })

  const first = await domain.listConnectors({})
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.source, 'live')
  const callsAfterFirst = http.calls.length

  // 第二次走内存，不该再打上游。
  const second = await domain.listConnectors({})
  assert.equal(second.ok, true)
  if (!second.ok) return
  assert.equal(second.source, 'memory')
  assert.equal(http.calls.length, callsAfterFirst)

  const refreshed = asRecord(await domain.connectorAction({ action: 'refresh' }))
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
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.equal(existsSync(cacheFile), false, 'invalidate 之后磁盘快照必须不在了')

  const outcome = await domain.listConnectors({})
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.source, 'live', '缓存作废后必须重新打上游')
  assert.equal(second.calls.length > 0, true)
})

test('上游失败但内存里有旧值时返 stale，而不是「没有连接器」', async () => {
  const http = fakeHttp()
  const domain = createDoubaoConnectors({ http })
  const first = await domain.listConnectors({})
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.items.length, 2)

  // 把上游切成全失败，再强制重拉。
  http.post = async () => ({ ok: false, code: 'BAZAAR_MARKET_UNAVAILABLE', message: '上游 502' })
  const stale = await domain.listConnectors({ refresh: true })
  assert.equal(stale.ok, true)
  if (!stale.ok) return
  assert.equal(stale.source, 'stale')
  assert.equal(stale.stale, true)
  assert.equal(stale.items.length, 2)
  assert.match(String(stale.warning), /502/)
})

test('上游失败且没有任何旧值时把失败信封原样上抛', async () => {
  const domain = domainOf({
    failWith: { ok: false, code: 'BAZAAR_MARKET_AUTH_REQUIRED', message: '需要登录' },
  })
  const outcome = await domain.listConnectors({})
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.code, 'BAZAAR_MARKET_AUTH_REQUIRED')
})

test('磁盘缓存跨实例复用：第二个实例一次上游都不打', async () => {
  const cacheDir = await tempDir('bz-doubao-connectors-disk-')
  const httpA = fakeHttp()
  const a = createDoubaoConnectors({ http: httpA, paths: { cache: cacheDir } })
  const first = await a.listConnectors({})
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.source, 'live')

  const httpB = fakeHttp()
  const b = createDoubaoConnectors({ http: httpB, paths: { cache: cacheDir } })
  const second = await b.listConnectors({})
  assert.equal(second.ok, true)
  if (!second.ok) return
  assert.equal(second.source, 'cache')
  assert.equal(second.items.length, 2)
  assert.equal(httpB.calls.length, 0)
})

test('ttl 过期后磁盘缓存不再命中，重新拉上游', async () => {
  const cacheDir = await tempDir('bz-doubao-connectors-ttl-')
  const httpA = fakeHttp()
  const a = createDoubaoConnectors({ http: httpA, paths: { cache: cacheDir }, ttlMs: 1 })
  await a.listConnectors({})
  await new Promise<void>((resolve) => setTimeout(resolve, 12))

  const httpB = fakeHttp()
  const b = createDoubaoConnectors({ http: httpB, paths: { cache: cacheDir }, ttlMs: 1 })
  const second = await b.listConnectors({})
  assert.equal(second.ok, true)
  if (!second.ok) return
  assert.equal(second.source, 'live')
  assert.equal(httpB.calls.length > 0, true)
})

test('http 缺少 post 时构造即报错', () => {
  assert.throws(
    () => createDoubaoConnectors({ http: {} as unknown as DoubaoConnectorsHttp }),
    /createDoubaoConnectors 需要 http/,
  )
})
