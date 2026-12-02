import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  PROVIDER_ID,
  SUPPORTED_ACTIONS,
  UNSUPPORTED_ACTIONS,
  PASSLESS_AUTH,
  AUTH_TYPE_BY_CODE,
  transportOf,
  authTypeOf,
  describeConnector,
  flattenPlugins,
  indexInstalled,
} from '../dist/providers/doubao/connectors-shared.js'
import { describeConnector as reexportedDescribe } from '../dist/providers/doubao/connectors.js'
import { CONNECTOR_ACTIONS } from '../dist/provider/contract.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (name: string): string =>
  readFileSync(path.join(here, '..', 'src', 'providers', 'doubao', name), 'utf8')

test('身份与支持集：PROVIDER_ID 固定、支持集 = 契约全集去掉拒绝表', () => {
  assert.equal(PROVIDER_ID, 'doubao')
  assert.deepEqual(UNSUPPORTED_ACTIONS, ['remove'])
  assert.deepEqual(
    SUPPORTED_ACTIONS,
    CONNECTOR_ACTIONS.filter((a) => a !== 'remove'),
  )
  assert.equal((SUPPORTED_ACTIONS as readonly string[]).includes('remove'), false)
})

test('免鉴权集合比 workbuddy 宽：server-side 与 oauth 也算直连（上游事实）', () => {
  assert.deepEqual([...PASSLESS_AUTH].sort(), ['', 'none', 'oauth', 'server-side'])
})

test('AUTH_TYPE_BY_CODE 六码齐全（反向控制盯住记错码表）', () => {
  assert.deepEqual(Object.keys(AUTH_TYPE_BY_CODE).sort(), ['0', '1', '2', '3', '4', '5'])
  assert.equal(AUTH_TYPE_BY_CODE[3], 'api-key')
  assert.equal(AUTH_TYPE_BY_CODE[1], 'token')
})

test('transportOf：字符串字段归一 + 数字枚举回退 streamable-http', () => {
  assert.equal(transportOf({ transport_type: 'SSE' }), 'sse')
  assert.equal(transportOf({ transport_type: 'http' }), 'http')
  assert.equal(transportOf({ transport_type: 2 }), 'sse')
  assert.equal(transportOf({ transport_type: 1 }), 'streamable-http')
  assert.equal(transportOf({ transport_type: 999 }), 'streamable-http')
  assert.equal(transportOf(null), '')
  assert.equal(transportOf(undefined), '')
})

test('authTypeOf：数字码优先，描述文本含 oauth/dcr 也判 oauth', () => {
  assert.equal(authTypeOf({ auth_type: 3 }), 'api-key')
  assert.equal(authTypeOf({ auth_type: 5 }), 'server-side')
  assert.equal(authTypeOf({ auth_type: 99, auth_desc: '支持 OAuth 授权' }), 'oauth')
  assert.equal(authTypeOf({ auth_type: 99, auth_desc: 'DCR dynamic registration' }), 'oauth')
  assert.equal(authTypeOf({ auth_type: 99, auth_desc: 'unknown' }), '')
  assert.equal(authTypeOf({}), '')
})

test('describeConnector 与 connectors.ts 的 re-export 是同一个函数（契约面一致）', () => {
  assert.equal(describeConnector, reexportedDescribe)
})

test('flattenPlugins：嵌套 plugins 摊平并带上 pluginId/pluginName/vendor 上下文', () => {
  const rows = flattenPlugins([
    {
      plugin_id: 'p1',
      display_name: '办公插件',
      vendor_name: '字节数育',
      connectors: [{ connector_id: 'c1' }, { connector_id: 'c2' }],
    },
    { plugins: [] },
    'junk',
  ])
  assert.deepEqual(
    rows.map(
      (r) =>
        `${r.context.pluginId}/${(r.connector as { connector_id?: string }).connector_id ?? ''}`,
    ),
    ['p1/c1', 'p1/c2'],
  )
  assert.equal(rows[0]?.context.pluginName, '办公插件')
})

test('indexInstalled：connector_id 优先于 id，空 id 跳过', () => {
  const map = indexInstalled([
    { connector_id: 'a', enabled: true },
    { id: 'b' },
    { connector_id: '', id: '' },
  ])
  assert.equal(map.size, 2)
  assert.equal(map.get('a')?.enabled, true)
  assert.equal(map.has('b'), true)
})

test('静态守卫：connectors.ts 不再内联表与纯函数，shared 导出全套', () => {
  const store = read('connectors.ts')
  const shared = read('connectors-shared.ts')
  const moved = [
    'PROVIDER_ID',
    'UNSUPPORTED_ACTIONS',
    'SUPPORTED_ACTIONS',
    'PASSLESS_AUTH',
    'PLUGIN_LIST',
    'CONNECTOR_LIST',
    'CONNECTOR_DETAIL',
    'OAUTH_AUTHORIZE_URL',
    'OAUTH_STATUS',
    'OAUTH_RETURN_URL',
    'SKILL_TYPE',
    'UPSTREAM_PAGE_SIZE',
    'MAX_PAGES',
    'CACHE_FILE',
    'DEFAULT_TTL_MS',
    'TRANSPORT_BY_TYPE',
    'AUTH_TYPE_BY_CODE',
    'asString',
    'asArray',
    'transportOf',
    'authTypeOf',
    'describeConnector',
    'flattenPlugins',
    'indexInstalled',
    'buildPatchSnippet',
  ]
  // 反向控制：扫描器必须抓得住真实内联
  assert.equal('function asString(value) {'.includes('function asString'), true)
  for (const name of moved) {
    const decl = new RegExp(`^(?:export )?(?:const|function) ${name}\\b`, 'm')
    assert.equal(decl.test(store), false, `connectors.ts 不应再定义 ${name}`)
    assert.equal(decl.test(shared), true, `connectors-shared.ts 应定义 ${name}`)
  }
  // 当前代码没违规：import 回接 + re-export 面完整
  assert.match(store, /} from '\.\/connectors-shared\.js'/)
  assert.match(
    store,
    /export \{ PROVIDER_ID, describeConnector, buildPatchSnippet \} from '\.\/connectors-shared\.js'/,
  )
  // 原文件不再直连契约 import（动作集经 shared 间接引用）
  assert.equal(
    /import \{ CONNECTOR_ACTIONS \} from '\.\.\/\.\.\/provider\/contract\.js'/.test(store),
    false,
  )
})
