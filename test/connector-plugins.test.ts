/**
 * 连接器插件包按需读取（`src/providers/workbuddy/connector-plugins.ts`）。
 *
 * 行为面（来自 `docs/connector-market.md` §5.2）：
 *   A 从 zip 中央目录建索引，只留 mcp.json / plugin.json 的偏移
 *   B 单连接器两次 Range 就能解出真实 MCP 配置（serverName / url / transport / timeout）
 *   C plugin.json 只影响展示字段：缺了、坏了都不该让连接器不可用
 *   D 目录里没有的 id 返回 undefined，批量里单个失败不污染其他
 *   E 索引落盘可冷启动复用；TTL 内不重建
 *   F 服务端不支持 Range（回 200）或不是 zip 时明确不可用，不退化成整包下载
 *   G 同一目录的并发读只发一次 Range
 *   H 出网闸门照旧生效：白名单外的 host 直接失败
 *
 * 夹具用真 zip 结构在内存里拼（本地头 + 中央目录 + EOCD），不依赖外部包体，
 * 也不 mock zip 解析——mock 解析等于测试自己。
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'

import {
  DEFAULT_PLUGIN_ZIP_URL,
  INDEX_FILENAME,
  createConnectorPluginSource,
  type ConnectorPluginSourceOptions,
  type PluginFetchLike,
} from '../dist/providers/workbuddy/connector-plugins.js'
import { tempDirSync } from './temp.ts'

const ZIP_HOST = 'static.workbuddy.cn'
const ZIP_URL = DEFAULT_PLUGIN_ZIP_URL

interface ZipFileSpec {
  name: string
  body: string
  store?: boolean
}

/**
 * 拼一个真 zip：每个条目可选 stored(0) / deflate(8)。
 * 不写 CRC——本模块从不校验 CRC，写 0 反而避免夹具与实现在 crc32 上互相绑定。
 */
function buildZip(files: ZipFileSpec[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const raw = Buffer.from(file.body, 'utf8')
    const method = file.store === true ? 0 : 8
    const body = method === 0 ? raw : deflateRawSync(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + body.length
  }
  const localPart = Buffer.concat(locals)
  const centralPart = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralPart.length, 12)
  eocd.writeUInt32LE(localPart.length, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([localPart, centralPart, eocd])
}

function mcpJson(serverName: string, url: string, type = 'streamable-http'): string {
  return JSON.stringify({ mcpServers: { [serverName]: { url, type } } }, null, 2)
}

interface PluginJsonInput {
  name: string
  nameEn?: string
  timeout?: number
  auth?: string
  examples?: string[]
}

function pluginJson({ name, nameEn, timeout = 600, auth, examples = [] }: PluginJsonInput): string {
  return JSON.stringify(
    {
      name,
      version: '0.0.0+wb.fixture',
      extensions: {
        'ai.workbuddy': {
          schemaVersion: '1.0.0',
          display: {
            name,
            name_en: nameEn ?? name,
            description_zh: name + ' 的描述',
            description_en: name + ' description',
            examples_zh: examples.length > 0 ? examples : ['示例一', '示例二'],
            examples_en: examples.length > 0 ? examples : ['first', 'second'],
          },
          policy: { mcpServers: { [name]: { timeout } } },
          ...(auth === undefined ? {} : { auth: { mode: auth } }),
        },
      },
    },
    null,
    2,
  )
}

/** 默认夹具：三个连接器 + 一个没有 mcp.json 的目录 + 一个 mcp.json 坏掉的目录。 */
function defaultFiles(): ZipFileSpec[] {
  return [
    { name: '.codebuddy-plugin/marketplace.json', body: '{"plugins":[]}' },
    {
      name: 'connectors/qq-mail/mcp.json',
      body: mcpJson('qq-mail', 'https://api.mail.qq.com/mcp'),
    },
    {
      name: 'connectors/qq-mail/.codebuddy-plugin/plugin.json',
      body: pluginJson({ name: 'QQ邮箱', nameEn: 'QQ Mail', timeout: 600, examples: ['查邮件'] }),
    },
    {
      name: 'connectors/tdx-connector/mcp.json',
      body: mcpJson('tdx-finance', 'https://txmcp.tdx.com.cn:3001/txmcp'),
    },
    {
      name: 'connectors/tdx-connector/.codebuddy-plugin/plugin.json',
      body: pluginJson({ name: '通达信', timeout: 30000, auth: 'server-side' }),
    },
    // stored 分支：覆盖 method=0，证明不是只有 deflate 能读
    {
      name: 'connectors/canva/mcp.json',
      body: mcpJson('canva-mcp', 'https://mcp.canva.cn/mcp'),
      store: true,
    },
    // 只有 plugin.json、没有 mcp.json：不该进 mcp 索引
    {
      name: 'connectors/no-mcp/.codebuddy-plugin/plugin.json',
      body: pluginJson({ name: '没有 MCP' }),
    },
    // CLI 命令行套件（ai.workbuddy/cli.json，无 mcp.json）：应进 cliDirs 分类
    {
      name: 'connectors/tmeet/ai.workbuddy/cli.json',
      body: JSON.stringify({ runtime: { type: 'node', version: '>=14' } }),
    },
    // mcp.json 是坏 JSON：连接器存在但读不出配置
    { name: 'connectors/broken-mcp/mcp.json', body: '{ this is not json' },
  ]
}

function readRangeHeader(headers: HeadersInit | undefined): string | undefined {
  if (headers === undefined) return undefined
  if (headers instanceof Headers) return headers.get('Range') ?? undefined
  if (Array.isArray(headers)) {
    const entry = headers.find(([key]) => key.toLowerCase() === 'range')
    return entry?.[1]
  }
  return headers.Range ?? headers.range
}

interface ZipServerCall {
  url: string | URL
  range: string | undefined
}

/**
 * 假 fetch：按 Range 头从整包里切片，完全模拟 206 + content-range。
 * 记录每次请求，供并发与次数断言。
 */
function makeZipServer(zip: Buffer, options: { noRange?: boolean } = {}) {
  const calls: ZipServerCall[] = []
  const noRange = options.noRange === true
  const resolveRange = (header: string | undefined): { start: number; end: number } | null => {
    const match = /^bytes=(-?\d*)-(-?\d*)$/.exec(String(header ?? ''))
    if (match === null) return null
    const rawStart = match[1] ?? ''
    const rawEnd = match[2] ?? ''
    if (rawStart.startsWith('-')) {
      const length = Number(rawStart.slice(1))
      const start = Math.max(0, zip.length - length)
      return { start, end: zip.length - 1 }
    }
    const start = Number(rawStart)
    const end = rawEnd === '' ? zip.length - 1 : Math.min(Number(rawEnd), zip.length - 1)
    return { start, end }
  }
  const fetchImpl: PluginFetchLike = async (url, init = {}) => {
    const range = readRangeHeader(init.headers)
    calls.push({ url, range })
    if (noRange === true) {
      return new Response(new Uint8Array(zip), {
        status: 200,
        headers: { 'content-length': String(zip.length), 'content-type': 'application/zip' },
      })
    }
    const slice = resolveRange(range)
    if (slice === null || slice.start > slice.end) {
      return new Response('range not satisfiable', { status: 416 })
    }
    const body = zip.subarray(slice.start, slice.end + 1)
    return new Response(new Uint8Array(body), {
      status: 206,
      headers: {
        'content-range': `bytes ${slice.start}-${slice.end}/${zip.length}`,
        'content-length': String(body.length),
        etag: '"fixture-etag"',
      },
    })
  }
  return { fetchImpl, calls }
}

interface MakeSourceOverrides {
  cacheDir?: string
  zip?: Buffer
  files?: ZipFileSpec[]
  noRange?: boolean
  allowHosts?: string[]
  fetchImpl?: PluginFetchLike
  indexTtlMs?: number
  logger?: ConnectorPluginSourceOptions['logger']
}

function makeSource(overrides: MakeSourceOverrides = {}) {
  const cacheDir = overrides.cacheDir ?? tempDirSync('bz-plugin-')
  const zip = overrides.zip ?? buildZip(overrides.files ?? defaultFiles())
  const server = makeZipServer(zip, { noRange: overrides.noRange === true })
  const source = createConnectorPluginSource({
    cacheDir,
    urlConfig: { allowHosts: overrides.allowHosts ?? [ZIP_HOST] },
    fetchImpl: overrides.fetchImpl ?? server.fetchImpl,
    indexTtlMs: overrides.indexTtlMs,
    logger: overrides.logger,
  })
  return { source, calls: server.calls, cacheDir, zip }
}

test('A 索引只覆盖真有 mcp.json 的目录，且数量与包内一致', async () => {
  const { source } = makeSource()
  const description = await source.describe()
  assert.equal(description.available, true, 'describe 必须报告可用')
  assert.ok(description.available)
  // 5 个 connectors 目录里 4 个有 mcp.json（no-mcp 没有），所以索引是 4。
  assert.equal(description.dirs, 4, '索引目录数必须只数带 mcp.json 的')
  assert.equal(description.etag, '"fixture-etag"')
  assert.equal(description.stale, false)
})

test('A 反向控制：把 mcp.json 换成别的文件名，索引就数不到它', async () => {
  const files = defaultFiles().filter((file) => file.name !== 'connectors/canva/mcp.json')
  const { source } = makeSource({ files })
  const description = await source.describe()
  assert.ok(description.available)
  assert.equal(description.dirs, 3, '少了 mcp.json 的目录必须从索引里消失')
})

test('B 单连接器解出真实 MCP 配置（url / transport / serverName / timeout 秒转毫秒）', async () => {
  const { source } = makeSource()
  const config = await source.getConnectorConfig('qq-mail')
  assert.notEqual(config, undefined, 'qq-mail 必须能解出配置')
  assert.ok(config !== undefined)
  assert.equal(config.serverName, 'qq-mail')
  assert.equal(config.url, 'https://api.mail.qq.com/mcp')
  assert.equal(config.transport, 'streamable-http')
  assert.equal(config.timeoutMs, 600000, 'timeout=600 (<1000) 为秒，应换算为 600000ms')
  assert.equal(config.displayName, 'QQ邮箱')
  assert.equal(config.nameEn, 'QQ Mail')
  assert.deepEqual(config.examplesZh, ['查邮件'])
})

test('B 识别 CLI 套件目录并区分 mcp / cli / none 三态', async () => {
  const { source } = makeSource()
  assert.equal(await source.classifyDir('qq-mail'), 'mcp')
  assert.equal(await source.classifyDir('tmeet'), 'cli')
  assert.equal(await source.classifyDir('no-mcp'), 'none')
  const cls = await source.getIndexClassification()
  assert.ok(cls !== null)
  assert.equal(cls.kindOf('qq-mail'), 'mcp')
  assert.equal(cls.kindOf('tmeet'), 'cli')
  assert.equal(cls.kindOf('no-mcp'), 'none')
})

test('B stored(0) 与 deflate(8) 两种压缩方法都能读', async () => {
  const { source } = makeSource()
  const stored = await source.getConnectorConfig('canva')
  assert.equal(stored?.serverName, 'canva-mcp', 'stored 条目必须能读')
  const deflated = await source.getConnectorConfig('tdx-connector')
  assert.equal(deflated?.serverName, 'tdx-finance', 'deflate 条目必须能读')
})

test('B auth 与 timeout 来自 plugin.json，不是猜的', async () => {
  const { source } = makeSource()
  const tdx = await source.getConnectorConfig('tdx-connector')
  assert.equal(tdx?.authMode, 'server-side')
  assert.equal(tdx?.timeoutMs, 30000)
  const qq = await source.getConnectorConfig('qq-mail')
  assert.equal(qq?.authMode, null, 'plugin.json 没写 auth 时必须是 null 而不是空串')
})

test('C plugin.json 缺失时仍能拿到 MCP 配置，展示字段落 null', async () => {
  const files = defaultFiles().filter(
    (file) => file.name !== 'connectors/qq-mail/.codebuddy-plugin/plugin.json',
  )
  const { source } = makeSource({ files })
  const config = await source.getConnectorConfig('qq-mail')
  assert.notEqual(config, undefined, '缺 plugin.json 不该让连接器不可用')
  assert.ok(config !== undefined)
  assert.equal(config.url, 'https://api.mail.qq.com/mcp')
  assert.equal(config.displayName, null)
  assert.equal(config.timeoutMs, null)
  assert.deepEqual(config.examplesZh, [])
})

test('C plugin.json 是坏 JSON 时只丢展示字段，MCP 配置照旧', async () => {
  const files = defaultFiles().map((file) =>
    file.name === 'connectors/qq-mail/.codebuddy-plugin/plugin.json'
      ? { ...file, body: '{ broken json' }
      : file,
  )
  const { source } = makeSource({ files })
  const config = await source.getConnectorConfig('qq-mail')
  assert.equal(config?.serverName, 'qq-mail')
  assert.equal(config?.displayName, null, '坏 plugin.json 必须降级成 null 而不是抛')
})

test('C mcp.json 是坏 JSON 时返回 undefined（该连接器连不上）', async () => {
  const { source } = makeSource()
  const config = await source.getConnectorConfig('broken-mcp')
  assert.equal(config, undefined, 'mcp.json 解析失败必须返回 undefined')
})

test('D 目录里没有的 id 返回 undefined 而不是抛', async () => {
  const { source } = makeSource()
  const config = await source.getConnectorConfig('does-not-exist')
  assert.equal(config, undefined)
  const also = await source.getConnectorConfig('no-mcp')
  assert.equal(also, undefined, '只有 plugin.json 的目录不算连接器')
})

test('D 空 id 与批量里的失败互不影响', async () => {
  const { source } = makeSource()
  assert.equal(await source.getConnectorConfig(''), undefined)
  assert.equal(await source.getConnectorConfig(undefined), undefined)
  const map = await source.getConnectorConfigs([
    'qq-mail',
    'broken-mcp',
    'does-not-exist',
    'tdx-connector',
    ' qq-mail ',
  ])
  assert.equal(map.size, 2, '批量里只应留下两个能解出配置的')
  assert.equal(map.get('qq-mail')?.serverName, 'qq-mail')
  assert.equal(map.get('tdx-connector')?.serverName, 'tdx-finance')
  // 带空格的目录名与裸名落同一个归一键（v1.2.96 行为修复：外层 map 键走 dirKey）。
  assert.equal(map.size, 2, '带空格的重复目录不许多出一行')
})

test('E 索引落盘可冷启动复用，TTL 内不重复建索引', async () => {
  const cacheDir = tempDirSync('bz-plugin-')
  const first = makeSource({ cacheDir })
  await first.source.describe()
  const indexFile = path.join(cacheDir, INDEX_FILENAME)
  assert.equal(existsSync(indexFile), true, '索引必须落盘')
  const persisted = JSON.parse(await readFile(indexFile, 'utf8')) as {
    version: number
    entries: Record<string, unknown>
    cliDirs: string[]
  }
  assert.equal(persisted.version, 2)
  assert.equal(Object.keys(persisted.entries).length, 4)
  assert.deepEqual(persisted.cliDirs, ['tmeet'])
  // 落盘内容不含整包数据，只是偏移表——否则「索引」这个名字就名不副实。
  assert.ok(JSON.stringify(persisted).length < 20000, '索引文件应远小于包体')

  const callsBefore = first.calls.length
  // 冷启动：新实例读同一份缓存，TTL 内不该再建索引。
  const second = makeSource({ cacheDir })
  const config = await second.source.getConnectorConfig('qq-mail')
  assert.equal(config?.serverName, 'qq-mail')
  const indexCalls = second.calls.filter((call) => String(call.range).startsWith('bytes=-'))
  assert.equal(indexCalls.length, 0, 'TTL 内冷启动不该重新取中央目录')
  assert.ok(callsBefore > 0)
})

test('E 索引过期后重新建（TTL 边界）', async () => {
  const cacheDir = tempDirSync('bz-plugin-')
  const first = makeSource({ cacheDir })
  await first.source.describe()
  // 把落盘的时间改成很久以前，模拟过期。
  const indexFile = path.join(cacheDir, INDEX_FILENAME)
  const persisted = JSON.parse(await readFile(indexFile, 'utf8')) as { at: number }
  persisted.at = 1
  await writeFile(indexFile, JSON.stringify(persisted), 'utf8')

  const second = makeSource({ cacheDir })
  await second.source.describe()
  const indexCalls = second.calls.filter((call) => String(call.range).startsWith('bytes=-'))
  assert.equal(indexCalls.length, 1, '过期后必须重新取中央目录')
})

test('F 服务端不支持 Range（回 200）时明确不可用，不退化成整包下载', async () => {
  const { source, calls } = makeSource({ noRange: true })
  const description = await source.describe()
  assert.equal(description.available, false)
  assert.ok(!description.available)
  assert.match(String(description.reason), /Range/)
  // 一次失败就是一次请求：绝不因为「想要整包」而改发不带 Range 的 GET。
  assert.equal(calls.length, 1, '不支持 Range 时不该重试')
  assert.equal(await source.getConnectorConfig('qq-mail'), undefined)
})

test('F 索引构建失败不缓存：下一次调用会重试，不会永久锁死', async () => {
  // 决策记录：失败结果不写进内存也不写盘。一次网络抖动不该让目录在整个进程生命周期里
  // 都不可用；代价是每次调用多一次 Range 尝试，比「必须重启 DSH」便宜。
  const { source, calls } = makeSource({ noRange: true })
  assert.equal((await source.describe()).available, false)
  const afterFirst = calls.length
  await source.getConnectorConfig('qq-mail')
  assert.equal(calls.length, afterFirst + 1, '失败后下一次调用必须重试一次')
})

test('F 空响应体（不是 zip）时 describe 报不可用而不是抛', async () => {
  const { source } = makeSource({ zip: Buffer.from('not a zip at all') })
  const description = await source.describe()
  assert.equal(description.available, false)
  assert.ok(!description.available)
  assert.match(String(description.reason), /zip|中央目录/)
})

test('F 索引重建失败时 getConnectorConfig 返回 undefined，不抛给调用方', async () => {
  const { source } = makeSource({ zip: Buffer.from('garbage') })
  assert.equal(await source.getConnectorConfig('qq-mail'), undefined)
  const map = await source.getConnectorConfigs(['qq-mail', 'canva'])
  assert.equal(map.size, 0)
})

test('G 同一目录并发读只发一次 Range（inflight 合并）', async () => {
  const { source, calls } = makeSource()
  const results = await Promise.all([
    source.getConnectorConfig('qq-mail'),
    source.getConnectorConfig('qq-mail'),
    source.getConnectorConfig('qq-mail'),
  ])
  assert.equal(results[0]?.serverName, 'qq-mail')
  assert.equal(results[1], results[0], '并发必须拿到同一个对象')
  assert.equal(results[2], results[0])
  // 三次并发 = 1 次索引窗口 + 1 次 mcp.json + 1 次 plugin.json
  const entryCalls = calls.filter((call) => String(call.range).startsWith('bytes=4') === false)
  assert.ok(calls.length <= 4, '并发读不该把 Range 请求数乘上三，实际 ' + calls.length)
  assert.ok(entryCalls.length >= 1)
})

test('G 第二次读命中内存，不再发请求', async () => {
  const { source, calls } = makeSource()
  await source.getConnectorConfig('qq-mail')
  const afterFirst = calls.length
  const again = await source.getConnectorConfig('qq-mail')
  assert.equal(again?.serverName, 'qq-mail')
  assert.equal(calls.length, afterFirst, '内存命中后不该再发请求')
})

test('H 出网闸门生效：host 不在白名单时不可用', async () => {
  const { source, calls } = makeSource({ allowHosts: ['example.com'] })
  const description = await source.describe()
  assert.equal(description.available, false)
  assert.ok(!description.available)
  assert.match(String(description.reason), /host is not allowed|BAZAAR_HOST_DENIED/)
  assert.equal(calls.length, 0, '出网闸门必须在发请求前拦下')
  assert.equal(await source.getConnectorConfig('qq-mail'), undefined)
})

test('H 索引写盘失败只记 warn，不影响读取', async () => {
  const warnings: string[] = []
  const { source } = makeSource({
    // 用一个不可能建成的目录：路径中间是文件，mkdir 必失败。
    cacheDir: path.join(tempDirSync('bz-plugin-'), 'file-as-dir', 'nested'),
    logger: {
      warn: (...args: unknown[]) => {
        warnings.push(args.join(' '))
      },
    },
  })
  // 造出「file-as-dir 是个文件」的形状。
  assert.ok(source.indexPath !== null)
  const blocker = path.join(source.indexPath.split(path.sep + 'nested')[0] ?? '')
  await writeFile(blocker, 'x', 'utf8')
  const config = await source.getConnectorConfig('qq-mail')
  assert.equal(config?.serverName, 'qq-mail', '索引写不进去也要能读到配置')
  assert.ok(warnings.length >= 1, '写盘失败必须留下 warn')
})

test('reset() 丢掉内存态后可重新从缓存索引读数', async () => {
  const { source } = makeSource()
  await source.getConnectorConfig('qq-mail')
  source.reset()
  const config = await source.getConnectorConfig('tdx-connector')
  assert.equal(config?.serverName, 'tdx-finance')
})

test('默认包地址与索引文件名是契约的一部分', async () => {
  assert.equal(ZIP_URL, 'https://static.workbuddy.cn/connector-agent-plugins/connector-plugins.zip')
  assert.equal(INDEX_FILENAME, 'connector-plugins-index.json')
})
