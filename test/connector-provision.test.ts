import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { promises as fsPromise } from 'node:fs'
import path from 'node:path'

import { tempDirSync } from './temp.ts'
import {
  buildEntry,
  createConnectorProvisioner,
  entryIdFor,
  serverNameFor,
  type ConnectorLoaderLike,
  type ConnectorProvisionerOptions,
} from '../dist/core/connector-provision.js'
import type { PatchWriterFs } from '../dist/core/patch-writer.js'
import type { PlainObject } from '../dist/types/common.js'

interface FakeLoaderEntry {
  config: PlainObject
  disabled: boolean
}

type FakeLoader = ConnectorLoaderLike & {
  entries: Map<string, FakeLoaderEntry>
  calls: Array<[string, ...unknown[]]>
}

/**
 * 假 loader：只实现 provisioner 用到的四个方法，并记录每一次调用。
 *
 * 刻意不做成「真实 cordis Loader」——本模块要验证的是它**怎么用** loader
 * （create vs update、先落盘还是先挂载、失败时回什么），不是 loader 自己的语义。
 */
function fakeLoader(): FakeLoader {
  const entries = new Map<string, FakeLoaderEntry>()
  const calls: Array<[string, ...unknown[]]> = []
  return {
    entries,
    calls,
    resolve(id) {
      if (entries.has(id) === false) throw new Error('cannot resolve entry ' + id)
      return { options: entries.get(id) }
    },
    async create(options) {
      calls.push(['create', options.id])
      if (entries.has(options.id)) throw new Error('entry already exists: ' + options.id)
      entries.set(options.id, { config: options.config, disabled: options.disabled })
    },
    async update(id, options) {
      calls.push(['update', id, options])
      const entry = entries.get(id)
      if (entry === undefined) throw new Error('cannot resolve entry ' + id)
      if (options.config !== undefined) entry.config = options.config
      if (options.disabled !== undefined) entry.disabled = options.disabled
    },
    async remove(id) {
      calls.push(['remove', id])
      entries.delete(id)
    },
  }
}

interface MakeProvisionerOptions {
  dir?: string
  content?: string
  loader?: FakeLoader | null
  noCtx?: boolean
  logger?: ConnectorProvisionerOptions['logger']
}

function makeProvisioner(options: MakeProvisionerOptions = {}) {
  const dir = options.dir ?? tempDirSync('bz-prov-')
  const patchPath = path.join(dir, 'cordis.patch.yml')
  writeFileSync(patchPath, options.content ?? '# profile patch\n', 'utf8')
  const loader = options.loader === null ? undefined : (options.loader ?? fakeLoader())
  const ctx = {
    get(name: string) {
      return name === 'loader' ? loader : undefined
    },
  }
  const provisioner = createConnectorProvisioner({
    ctx: options.noCtx === true ? undefined : ctx,
    patchPath,
    logger: options.logger,
  })
  return { provisioner, loader, patchPath, dir }
}

const HTTP_SPEC = {
  name: 'bz_qq-mail',
  transport: 'streamable-http',
  url: 'https://api.mail.qq.com/mcp',
  toolCallTimeoutMs: 600,
  expandTemplates: true,
  headers: { Authorization: 'Bearer ${credential:BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN}' },
}

// A —— 纯函数：id 与 serverName
test('A 条目 id 用 bz- 前缀，与 dsh-mcp-connector 的 mcp- 刻意不撞', () => {
  assert.equal(entryIdFor('workbuddy', 'qq-mail'), 'bz-workbuddy-qq-mail')
  // 反向控制：不能生成以 mcp- 开头的 id，否则卸载时会误删别家的条目。
  assert.equal(entryIdFor('workbuddy', 'qq-mail').startsWith('mcp-'), false)
})

test('A 超长 id 不截断成同一个：带短哈希，两个不同连接器仍可区分', () => {
  const a = entryIdFor('workbuddy', 'qq-mail-connector-production')
  const b = entryIdFor('workbuddy', 'qq-mail-connector-staging')
  assert.notEqual(a, b)
  for (const id of [a, b]) assert.ok(id.length <= 32, id)
})

test('A serverName 强制 bz_ 前缀，且守住 32 位上限', () => {
  assert.equal(serverNameFor('workbuddy', 'qq-mail', 'qq-mail'), 'bz_qq-mail')
  assert.equal(serverNameFor('workbuddy', 'tdx-connector', 'tdx-finance'), 'bz_tdx-finance')
  const long = serverNameFor('workbuddy', 'qq-mail-connector-production', null)
  assert.ok(long.length <= 32, long)
  // 反向控制：不带前缀就直接用上游 serverName，会与 dsh-mcp-connector 撞名，
  // 宿主那边报的是 "already in use"，看不出是谁的。
  assert.equal(serverNameFor('workbuddy', 'x', 'canva-mcp').startsWith('bz_'), true)
})

test('A 两个不同连接器不会收敛到同一个 serverName', () => {
  const a = serverNameFor('workbuddy', 'a'.repeat(40), null)
  const b = serverNameFor('workbuddy', 'b'.repeat(40), null)
  assert.notEqual(a, b)
  assert.ok(a.length <= 32 && b.length <= 32)
})

// B —— buildEntry
test('B http 条目只带模板，绝不带明文令牌', () => {
  const spec = buildEntry({
    serverName: 'bz_qq-mail',
    target: { url: 'https://api.mail.qq.com/mcp', transport: 'streamable-http', timeoutMs: 600 },
    credentialRef: 'BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN',
    authMode: 'oauth2-pkce',
  })
  assert.equal(spec.headers?.Authorization, 'Bearer ${credential:BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN}')
  // `expandTemplates` 在宿主侧默认 false；漏了它，占位符会原样发出去。
  assert.equal(spec.expandTemplates, true)
  assert.equal(spec.failOnStartupError, false)
  assert.equal(spec.toolCallTimeoutMs, 600)
})

test('B 无凭据时不编造 Authorization 头', () => {
  const spec = buildEntry({
    serverName: 'bz_noauth',
    target: { url: 'https://mcp.example/mcp', transport: 'streamable-http' },
    credentialRef: null,
    authMode: 'none',
  })
  assert.equal(spec.headers, undefined)
})

test('B stdio 走 env 而不是 header', () => {
  const spec = buildEntry({
    serverName: 'bz_cli',
    target: { command: 'node', args: ['server.js'], transport: 'stdio' },
    credentialRef: 'BAZAAR_WORKBUDDY_CLI_TOKEN',
    authMode: 'token',
  })
  assert.equal(spec.headers, undefined)
  assert.equal(spec.env?.BAZAAR_CONNECTOR_TOKEN, '${credential:BAZAAR_WORKBUDDY_CLI_TOKEN}')
  assert.deepEqual(spec.args, ['server.js'])
})

test('B 旧式 SSE 转成 stdio 桥，token 仍留在 credential 模板里', () => {
  const spec = buildEntry({
    serverName: 'bz_baidu',
    target: {
      transport: 'sse',
      url: 'https://mcp-pan.baidu.com/sse?access_token=${credential:BAZAAR_DOUBAO_BAIDU_TOKEN}',
    },
    credentialRef: null,
    authMode: 'none',
  })
  assert.equal(spec.transport, 'stdio')
  assert.match(String(spec.command), /node(\.exe)?$/)
  assert.match(String(spec.args?.[0]), /legacy-sse-bridge\.mjs$/)
  assert.equal(
    spec.env?.BAZAAR_MCP_URL,
    'https://mcp-pan.baidu.com/sse?access_token=${credential:BAZAAR_DOUBAO_BAIDU_TOKEN}',
  )
  // 端口上的 token 已经在 URL 里，不能再额外塞一个 Authorization。
  assert.equal(spec.env?.BAZAAR_MCP_HEADERS, undefined)
  assert.equal(spec.env?.BAZAAR_MCP_AUTH_TOKEN, undefined)
})

test('B 旧式 SSE 带 credentialRef 时通过独立 BAZAAR_MCP_AUTH_TOKEN 注入，不拼进 JSON 字符串', () => {
  const spec = buildEntry({
    serverName: 'bz_legacy_auth',
    target: {
      transport: 'sse',
      url: 'https://mcp.example.com/sse',
      headers: { 'X-Custom': '1' },
    },
    credentialRef: 'BAZAAR_WORKBUDDY_LEGACY_TOKEN',
    authMode: 'bearer',
  })
  assert.equal(spec.transport, 'stdio')
  assert.equal(spec.env?.BAZAAR_MCP_AUTH_TOKEN, '${credential:BAZAAR_WORKBUDDY_LEGACY_TOKEN}')
  assert.equal(spec.env?.BAZAAR_MCP_HEADERS, JSON.stringify({ 'X-Custom': '1' }))
})

test('B 缺 url / 缺 command 时明确抛错，不生成一条连不上的条目', () => {
  assert.throws(
    () =>
      buildEntry({
        serverName: 'bz_x',
        target: { transport: 'streamable-http' },
        credentialRef: null,
      }),
    /没有可用的 url/,
  )
  assert.throws(
    () => buildEntry({ serverName: 'bz_y', target: { transport: 'stdio' }, credentialRef: null }),
    /没有 command/,
  )
})

test('toolCountFor：按 serverName 的 mcp__<name>__ 前缀数工具，服务缺失返回 null', () => {
  const dir = tempDirSync('bz-prov-tools-')
  const patchPath = path.join(dir, 'cordis.patch.yml')
  writeFileSync(patchPath, '# profile patch\n', 'utf8')
  const provisioner = createConnectorProvisioner({
    ctx: {
      tools: {
        definitions: () => [
          { name: 'mcp__bz_x__a' },
          { name: 'mcp__bz_x__b' },
          { name: 'mcp__bz_y__c' },
        ],
      },
    },
    patchPath,
  })
  assert.equal(provisioner.toolCountFor('bz_x'), 2)
  assert.equal(provisioner.toolCountFor('bz_y'), 1)
  assert.equal(provisioner.toolCountFor('bz_z'), 0)
  // 反向控制：tools 服务没就绪时必须回 null（未知），不能回 0 把正常挂载判成空挂载。
  const withoutTools = createConnectorProvisioner({ ctx: {}, patchPath })
  assert.equal(withoutTools.toolCountFor('bz_x'), null)
})

// C —— 双写：顺序与持久化
test('C connect 先落盘再挂载，两者都成功时 applied 与 persisted 同真', async () => {
  const { provisioner, loader, patchPath } = makeProvisioner()
  assert.ok(loader !== undefined)
  const result = await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.persisted, true)
  assert.equal(result.applied, true)
  // 落盘里是模板，不是明文
  const text = readFileSync(patchPath, 'utf8')
  assert.match(text, /credential:BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN/)
  assert.match(text, /expandTemplates: true/)
  // loader 里也是同一份
  assert.equal(loader.entries.get('bz-workbuddy-qq-mail')?.config.serverName, 'bz_qq-mail')
})

test('C patch 写失败时绝不挂载：不留「本进程能用、重启就消失」的幽灵连接', async () => {
  const { provisioner, loader } = makeProvisioner()
  assert.ok(loader !== undefined)
  // 让落盘必然失败：父级换成同名文件，mkdir 就抛。
  const blocker = path.join(tempDirSync('bz-prov-blocker-'), 'file')
  writeFileSync(blocker, 'x', 'utf8')
  const broken = createConnectorProvisioner({
    ctx: { get: () => loader },
    patchPath: path.join(blocker, 'cordis.patch.yml'),
  })
  const result = await broken.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  assert.equal(result.ok, false)
  // 反向控制的关键：loader 一次都没被碰过。
  assert.equal(loader.calls.length, 0)
  void provisioner
})

test('C 重复 connect 同一 spec 不制造无意义 diff（幂等短路）', async () => {
  const { provisioner, patchPath } = makeProvisioner()
  await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  const first = readFileSync(patchPath, 'utf8')
  const second = await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  assert.equal(second.ok, true)
  assert.equal(readFileSync(patchPath, 'utf8'), first)
})

test('C loader 取不到时降级为「已落盘、未挂载」，而不是报错', async () => {
  const { provisioner, patchPath } = makeProvisioner({ loader: null })
  assert.equal(provisioner.available(), false)
  const result = await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.persisted, true)
  assert.equal(result.applied, false)
  // 盘上确实有，重启后会被加载。
  assert.match(readFileSync(patchPath, 'utf8'), /bz_qq-mail/)
})

test('C 已有条目走 update 而不是重复 create', async () => {
  const { provisioner, loader } = makeProvisioner()
  assert.ok(loader !== undefined)
  await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  await provisioner.connect({
    id: 'bz-workbuddy-qq-mail',
    spec: { ...HTTP_SPEC, toolCallTimeoutMs: 9000 },
  })
  const creates = loader.calls.filter(([name]) => name === 'create').length
  const updates = loader.calls.filter(([name]) => name === 'update').length
  assert.equal(creates, 1)
  assert.equal(updates, 1)
  assert.equal(loader.entries.get('bz-workbuddy-qq-mail')?.config.toolCallTimeoutMs, 9000)
})

test('C loader.update 抛错时回 applied:false 并保留落盘（部分成功不等于失败）', async () => {
  const loader = fakeLoader()
  loader.update = async () => {
    throw new Error('fiber refused')
  }
  // 先让 create 成功一次，后续 update 才会抛
  const { provisioner } = makeProvisioner({ loader })
  await provisioner.mount({ id: 'bz-x', spec: { ...HTTP_SPEC, name: 'bz_x' } })
  const result = await provisioner.connect({ id: 'bz-x', spec: { ...HTTP_SPEC, name: 'bz_x' } })
  assert.equal(result.ok, false)
  assert.ok(!result.ok)
  assert.equal(result.persisted, true)
  assert.equal(result.applied, false)
  assert.match(result.message, /重启后生效/)
})

// D —— 断开与停用
test('D disconnect 先卸载再删盘，且幂等', async () => {
  const { provisioner, loader, patchPath } = makeProvisioner()
  assert.ok(loader !== undefined)
  await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  const first = await provisioner.disconnect({
    id: 'bz-workbuddy-qq-mail',
    serverName: 'bz_qq-mail',
  })
  assert.equal(first.ok, true)
  assert.ok(first.ok)
  assert.equal(first.removed, true)
  assert.equal(loader.entries.has('bz-workbuddy-qq-mail'), false)
  assert.equal(readFileSync(patchPath, 'utf8').includes('bz_qq-mail'), false)

  const second = await provisioner.disconnect({
    id: 'bz-workbuddy-qq-mail',
    serverName: 'bz_qq-mail',
  })
  assert.equal(second.ok, true)
  assert.ok(second.ok)
  assert.equal(second.removed, false)
})

test('D setDisabled 只切挂载状态，不动 patch 内容', async () => {
  const { provisioner, loader, patchPath } = makeProvisioner()
  assert.ok(loader !== undefined)
  await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  const before = readFileSync(patchPath, 'utf8')
  const off = await provisioner.setDisabled('bz-workbuddy-qq-mail', true)
  assert.equal(off.ok, true)
  assert.ok(off.ok)
  assert.equal(off.applied, true)
  assert.equal(loader.entries.get('bz-workbuddy-qq-mail')?.disabled, true)
  assert.equal(readFileSync(patchPath, 'utf8'), before)
})

test('D 未挂载的条目 setDisabled 如实回 applied:false（不是静默成功）', async () => {
  const { provisioner } = makeProvisioner()
  const result = await provisioner.setDisabled('bz-never-mounted', true)
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.applied, false)
  assert.equal(result.reason, 'not-mounted')
})

test('D entryDisabled 只认 loader 的 disabled；条目不存在不算停用', async () => {
  const { provisioner, loader } = makeProvisioner()
  assert.ok(loader !== undefined)
  await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  assert.equal(provisioner.entryDisabled('bz-workbuddy-qq-mail'), false)
  await provisioner.setDisabled('bz-workbuddy-qq-mail', true)
  assert.equal(provisioner.entryDisabled('bz-workbuddy-qq-mail'), true)
  // 反向控制：查不到的 id 不能当「已停用」，否则列表会把所有没挂过的条目显示成禁用。
  assert.equal(provisioner.entryDisabled('bz-never-mounted'), false)
})

// E —— 并发与版本校验
test('E 并发三次写同一条目：盘上只留一份，不互相覆盖成半截', async () => {
  const { provisioner, patchPath } = makeProvisioner()
  const ids = ['a', 'b', 'c']
  await Promise.all(
    ids.map((id) =>
      provisioner.connect({ id: 'bz-' + id, spec: { ...HTTP_SPEC, name: 'bz_' + id } }),
    ),
  )
  const text = readFileSync(patchPath, 'utf8')
  // 按 serverName 计数，不是按 `name:`——`upsertMcpServers` 会把新条目并进同一个
  // `insert:` 段，那段只有一个 `name:` 行，三个 serverName 挂在它下面。
  const managed = text.match(/serverName: bz_[abc]/g) ?? []
  assert.equal(managed.length, 3)
  // 反向控制：三条都在，说明写队列没把前两次覆盖掉。
  for (const id of ids) assert.match(text, new RegExp('serverName: bz_' + id))
})

test('E 外部改动（内容变化）在落盘前被发现，回 CONNECTOR_HOT_APPLY 而不是覆盖', async () => {
  const dir = tempDirSync('bz-prov-race-')
  const patchPath = path.join(dir, 'cordis.patch.yml')
  const original = '# profile patch\n'
  writeFileSync(patchPath, original, 'utf8')

  // 制造一个确定的竞态：第一次读给出「我读到的时候还是这样」，之后的读都走真盘。
  // 用 sleep 赌时机会让这条用例变成偶尔红的噪音；注入 fs 才能精确落在两次读之间。
  let reads = 0
  const racingFs: PatchWriterFs = {
    async readFile(file, encoding) {
      if (file !== patchPath) return fsPromise.readFile(file, encoding)
      reads += 1
      return reads === 1 ? original : fsPromise.readFile(file, encoding)
    },
    mkdir: (dirPath, opts) => fsPromise.mkdir(dirPath, opts),
    writeFile: (file, data, encoding) => fsPromise.writeFile(file, data, encoding),
    rename: (from, to) => fsPromise.rename(from, to),
  }
  const provisioner = createConnectorProvisioner({
    ctx: { get: () => fakeLoader() },
    patchPath,
    fs: racingFs,
  })

  // 第一个读之后、落盘之前，另一个插件把文件改了。
  writeFileSync(patchPath, original + '# another plugin wrote here\n', 'utf8')
  const result = await provisioner.persist({ ...HTTP_SPEC, name: 'bz_race' })
  assert.equal(result.ok, false)
  assert.ok(!result.ok)
  assert.equal(result.code, 'BAZAAR_CONNECTOR_HOT_APPLY')
  assert.match(result.message, /patch changed since it was read/)

  // 别人的内容必须留着，我这条一个字都没写进去。
  const after = readFileSync(patchPath, 'utf8')
  assert.match(after, /another plugin wrote here/)
  assert.equal(after.includes('bz_race'), false)
})

test('E 写队列被一次失败打断后仍能继续服务后面的写', async () => {
  const { provisioner, patchPath } = makeProvisioner()
  const failed = await provisioner.persist({ ...HTTP_SPEC, name: 'not a valid name!' })
  assert.equal(failed.ok, false)
  const afterwards = await provisioner.persist({ ...HTTP_SPEC, name: 'bz_after' })
  assert.equal(afterwards.ok, true)
  assert.match(readFileSync(patchPath, 'utf8'), /bz_after/)
})

// F —— listManaged
test('F listManaged 只报 bz_ 前缀的条目，别家的条目不算自己的', async () => {
  const seeded = [
    '# profile patch',
    '- insert:',
    '    - id: mcp-connector-owned',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: canva',
    '        transport: streamable-http',
    '        url: https://mcp.canva.cn/mcp',
    '',
  ].join('\n')
  const { provisioner, patchPath } = makeProvisioner({ content: seeded })
  await provisioner.connect({ id: 'bz-workbuddy-qq-mail', spec: HTTP_SPEC })
  const listed = await provisioner.listManaged()
  assert.ok(listed.ok)
  assert.deepEqual(listed.servers, ['bz_qq-mail'])
  // 别家的条目必须原样留着。
  assert.match(readFileSync(patchPath, 'utf8'), /serverName: canva/)
})
