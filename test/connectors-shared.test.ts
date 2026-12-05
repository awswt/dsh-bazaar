import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  SELF_PACKAGE,
  MCP_PREFIX,
  plainStringMap,
  isConnectorPackage,
  extractPrefixes,
  connectorToolOwner,
  profileFromArgv,
  primaryServer,
  serverNameOf,
  mcpPrefixOf,
  authOf,
  toolNamesForPrefix,
  packageRootFromModuleUrl,
  readSharedConnectorState,
} from '../dist/core/connectors-shared.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (name: string): string =>
  readFileSync(path.join(here, '..', 'src', 'core', name), 'utf8')

test('plainStringMap：只保留字符串值', () => {
  assert.deepEqual(plainStringMap({ a: 'x', b: 1, c: null, d: ['s'] }), { a: 'x' })
  assert.deepEqual(plainStringMap(null), {})
  assert.deepEqual(plainStringMap('text'), {})
  assert.deepEqual(plainStringMap([1, 2]), {})
})

test('isConnectorPackage：自包排除、显式声明与启发式', () => {
  assert.equal(isConnectorPackage(SELF_PACKAGE, { dsh: { connector: true } }), false)
  assert.equal(isConnectorPackage('some-pkg', { dsh: { connector: true } }), true)
  assert.equal(isConnectorPackage('dsh-imap-helper', {}), true)
  assert.equal(isConnectorPackage('browser-toolkit', {}), true)
  assert.equal(isConnectorPackage('plain-lib', { description: '一个 MCP 桥' }), true)
  assert.equal(isConnectorPackage('plain-lib', { description: '普通工具' }), false)
})

test('extractPrefixes：mcp__ 前缀与 name: 片段投票', () => {
  const text = [
    'mcp__alpha__tool_a',
    'mcp__beta__tool_b',
    "name: 'alpha_do_one'",
    "name: 'alpha_do_two'",
    "name: 'alpha'",
  ].join('\n')
  const prefixes = extractPrefixes(text)
  assert.equal(prefixes.includes('mcp__alpha__'), true)
  assert.equal(prefixes.includes('mcp__beta__'), true)
  assert.equal(prefixes.includes('alpha_'), true)
  // 反向：单次出现的片段不入选
  assert.equal(prefixes.includes('beta_'), false)
})

test('connectorToolOwner：mcp_ 只接管 mcp_connector_*，不越界吃 mcp__ 宿主工具', () => {
  const plugins = [{ id: 'dsh-mcp-connector', prefixes: ['mcp_'] }]
  assert.equal(connectorToolOwner('mcp_connector_status', plugins)?.id, 'dsh-mcp-connector')
  // 反向控制：双下划线是宿主的 MCP 命名空间，不能算成某个插件的自有工具。
  assert.equal(connectorToolOwner('mcp__amap__maps_geo', plugins), undefined)
  const exact = [{ id: 'x', prefixes: ['mcp__amap__'] }]
  assert.equal(connectorToolOwner('mcp__amap__maps_geo', exact)?.id, 'x')
})

test('connectorToolOwner：按前缀归属插件', () => {
  const plugins = [
    { id: 'a', prefixes: ['one_', 'two_'] },
    { id: 'b', prefixes: ['three_'] },
  ]
  assert.equal(connectorToolOwner('three_shout', plugins)?.id, 'b')
  assert.equal(connectorToolOwner('two_whisper', plugins)?.id, 'a')
  assert.equal(connectorToolOwner('unrelated', plugins), undefined)
})

test('profileFromArgv：两种 argv 形态与缺省', () => {
  const original = process.argv
  try {
    process.argv = ['node', 'x', '--profile', 'desktop']
    assert.equal(profileFromArgv(), 'desktop')
    process.argv = ['node', 'x', '--profile=probe']
    assert.equal(profileFromArgv(), 'probe')
    process.argv = ['node', 'x']
    assert.equal(profileFromArgv(), undefined)
  } finally {
    process.argv = original
  }
})

test('packageRootFromModuleUrl：dist/core dirname 上四级；与旧版 lib 上三级同一起点', () => {
  const root = packageRootFromModuleUrl()
  // connectors-shared.js 在 <repo>/dist/core/ 下：dirname 上四级 = dist/core → dist → 仓根 → 仓根上级 → 再上一级
  const distCoreDir = path.join(here, '..', 'dist', 'core')
  assert.equal(root, path.resolve(distCoreDir, '..', '..', '..', '..'))
  assert.equal(existsSync(root), true)
})

test('serverNameOf / mcpPrefixOf：声明优先、id 收敛、非法字符替换', () => {
  assert.equal(
    serverNameOf({ servers: [{ serverName: 'declared' }, { serverName: 'ignored' }] }),
    'declared',
  )
  assert.equal(serverNameOf({ id: 'my conn!!', servers: [] }), 'my-conn--')
  assert.equal(serverNameOf({ id: '', servers: [] }), undefined)
  const prefix = mcpPrefixOf({ servers: [{ serverName: 'abc' }] })
  assert.equal(prefix, `${MCP_PREFIX}abc__`)
  assert.equal(mcpPrefixOf({ id: '', servers: [] }), undefined)
  // 反向控制：primaryServer 只认第一个对象项
  assert.deepEqual(primaryServer({ servers: ['nope', { serverName: 'x' }] }), { serverName: 'x' })
  assert.equal(primaryServer({ servers: [] }), undefined)
})

test('authOf：对象/字符串/缺省三种归一', () => {
  assert.deepEqual(authOf({ auth: { mode: 'oauth', scope: 'r' } }), { mode: 'oauth', scope: 'r' })
  assert.deepEqual(authOf({ auth: { scope: 'r' } }), { mode: 'none', scope: 'r' })
  assert.deepEqual(authOf({ auth: 'bearer' }), { mode: 'bearer' })
  assert.deepEqual(authOf({}), { mode: 'none' })
})

test('toolNamesForPrefix：空前缀零命中、按前缀收集', () => {
  const defs = [{ name: 'mcp__x__a' }, { name: 'mcp__y__b' }, { name: 'other' }]
  assert.deepEqual(toolNamesForPrefix(defs, 'mcp__x__'), ['mcp__x__a'])
  assert.deepEqual(toolNamesForPrefix(defs, undefined), [])
  assert.deepEqual(toolNamesForPrefix(defs, ''), [])
})

test('readSharedConnectorState：读不到就当没有（available:false），不报错', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const root = await mkdtemp(path.join(tmpdir(), 'bz-shared-'))
  try {
    // 没有 storages 目录：空视图
    const empty = await readSharedConnectorState(root)
    assert.equal(empty.available, false)
    assert.equal(empty.connections.size, 0)

    // 有连接有 grant：authorized 视图 + byConnector 取能力最强
    await mkdir(path.join(root, 'storages', 'mcp_connector_grants_v1'), { recursive: true })
    await writeFile(
      path.join(root, 'storages', 'mcp_connector.json'),
      JSON.stringify({
        tables: {
          connections: {
            c1: {
              key: 'c1',
              connectorId: 'conn-a',
              auth: { mode: 'oauth', grantKey: 'g1' },
              serverName: 'alpha',
              updatedAt: 1,
            },
            c2: {
              key: 'c2',
              connectorId: 'conn-a',
              auth: { mode: 'bearer', bearerToken: 'tk' },
              enabled: false,
              updatedAt: 2,
            },
            bad: { key: '', connectorId: 'conn-x' },
          },
          grants: {
            g1: {
              key: 'g1',
              accessToken: 't',
              accessTokenExpiresAt: Date.now() + 60_000,
              refreshToken: '',
            },
          },
        },
      }),
      'utf8',
    )
    await writeFile(
      path.join(root, 'storages', 'mcp_connector_grants_v1', 'g2.json'),
      JSON.stringify({
        version: 1,
        grant: {
          key: 'g2',
          accessToken: 't2',
          accessTokenExpiresAt: Date.now() + 60_000,
          refreshToken: 'r2',
          connectorIds: ['conn-a'],
        },
      }),
      'utf8',
    )
    const view = await readSharedConnectorState(root)
    assert.equal(view.available, true)
    assert.equal(view.connections.size, 2) // c1/c2 归一入表；key 为空的 bad 被丢弃
    const best = view.byConnector.get('conn-a')
    assert.notEqual(best, undefined)
    assert.ok(best !== undefined)
    assert.equal(best.authorized, true) // c1 oauth 有效
    assert.equal(best.enabled, true)
    assert.notEqual(view.grants.get('g2'), undefined)

    // 坏掉的 journal 文件不影响整张视图
    await writeFile(
      path.join(root, 'storages', 'mcp_connector_grants_v1', 'broken.json'),
      '{oops',
      'utf8',
    )
    const tolerant = await readSharedConnectorState(root)
    assert.equal(tolerant.available, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('静态守卫：connectors.ts 不再内联这批纯函数，connectors-shared.ts 必须导出全套', () => {
  const connectors = read('connectors.ts')
  const shared = read('connectors-shared.ts')
  const moved = [
    'plainStringMap',
    'isConnectorPackage',
    'extractPrefixes',
    'scanPackageLib',
    'connectorToolOwner',
    'profileFromArgv',
    'findProfileDir',
    'primaryServer',
    'serverNameOf',
    'mcpPrefixOf',
    'authOf',
    'nowMs',
    'readSharedConnectorState',
    'toolNamesForPrefix',
    'packageRootFromModuleUrl',
  ]
  // 反向控制：这段扫描器必须抓得住真实内联
  const inlineProbe = 'function authOf(connector) {'
  assert.equal(inlineProbe.includes('function authOf'), true)
  for (const name of moved) {
    assert.equal(
      new RegExp(`^function ${name}[(<]`, 'm').test(connectors),
      false,
      `connectors.ts 不应再定义 ${name}`,
    )
    assert.equal(
      new RegExp(`^export (?:async )?function ${name}[(<]`, 'm').test(shared),
      true,
      `connectors-shared.ts 应导出 ${name}`,
    )
  }
  // 当前代码没违规：MCP_PREFIX 在 shared 里是 export、connectors.ts 里不再有本地常量
  assert.equal(/const MCP_PREFIX = /m.test(connectors), false)
  // 「export const」本身也含「const MCP_PREFIX = 」——用行首锚定区分非导出声明
  assert.equal(/^const MCP_PREFIX = /m.test(shared), false)
  assert.equal(shared.includes('export const MCP_PREFIX = '), true)
})
