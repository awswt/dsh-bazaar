/**
 * WorkBuddy 连接器官方插件包的按需读取（P0 数据源）。
 *
 * 为什么需要这一层：WorkBuddy 的连接器市场列表（`/api/v2/open-platform/buddy/connector/list`）
 * 只给「目录元数据」——名称、描述、`auth_type`、`plugin_sha256`、`plugin_size`。真正能连的
 * MCP 端点（url / transport / serverName / 超时）写在官方插件包里：
 *
 *   connectors/<name>/mcp.json                    {"mcpServers":{"<serverName>":{"url":…}}}
 *   connectors/<name>/.codebuddy-plugin/plugin.json  display / examples / auth / policy
 *
 * 那个包 43.9 MB（10604 个条目、642 个连接器目录、537 个带 mcp.json）。整包下载既慢又
 * 浪费——用户点一个连接器只需要其中两个几百字节的 JSON。所以这里走 HTTP Range：
 * 一次取尾部 1.5 MB 拿到中央目录（实测整段都在尾部，`cdOffset=42621993`），之后每个连接器
 * 两次 Range（mcp.json + plugin.json）就能拿到真实配置。单连接器成本 ≈ 2 个请求、约 1 KB。
 *
 * 三条边界：
 * - 只读不写包；不落地任何解出的文件，解析完直接进内存缓存。
 * - 每个条目解压后上限 {@link MAX_ENTRY_BYTES}，防止恶意/损坏的压缩比把内存打爆。
 * - Range 不可用（服务端不支持 206）时明确失败，绝不退化成整包下载。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { assertAllowedUrl } from '../../core/auth.js'
import { messageOf, renameWithRetry } from '../../core/util.js'
import type { LoggerLike, PlainObject, UrlConfig } from '../../types/common.js'

/** 官方连接器插件包。ETag 与体积会变，所以只在索引过期时重新探测。 */
export const DEFAULT_PLUGIN_ZIP_URL =
  'https://static.workbuddy.cn/connector-agent-plugins/connector-plugins.zip'

/** 索引缓存文件（落 provider 自己的 cache 目录）。 */
export const INDEX_FILENAME = 'connector-plugins-index.json'

/** 一次请求取尾部多少字节。实测 1.5 MB 足以完整覆盖 1276670 字节的中央目录。 */
const TAIL_WINDOW_BYTES = 1500000

/** 中央目录段的自检上限：超过这个尺寸说明包结构变了，宁可失败也不要读半截。 */
const MAX_CENTRAL_DIRECTORY_BYTES = 8 * 1024 * 1024

/** 单个条目解压后的上限。mcp.json/plugin.json 实测 197–2170 字节，256 KB 留足余量。 */
const MAX_ENTRY_BYTES = 256 * 1024

/** 索引里最多保留多少个连接器目录。防止包结构异常时索引无限膨胀。 */
const MAX_INDEX_DIRS = 4096

/** 解出的连接器配置在内存里留多少条。列表翻页会重复命中同一批。 */
const MAX_MEMORY_ENTRIES = 512

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

const MCP_PATH = /^connectors\/([^/]+)\/mcp\.json$/
const PLUGIN_PATH = /^connectors\/([^/]+)\/\.codebuddy-plugin\/plugin\.json$/
const CLI_PATH = /^connectors\/([^/]+)\/ai\.workbuddy\/cli\.json$/

const INDEX_VERSION = 2
const MAX_TIMEOUT_MS = 600_000

export interface PluginFetchResponse {
  status: number
  headers: { get: (name: string) => string | null }
  arrayBuffer: () => Promise<ArrayBuffer>
}

export type PluginFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<PluginFetchResponse>

export interface ZipEntryRecord {
  method: number
  compressedSize: number
  size: number
  localOffset: number
}

export interface PluginIndexBucket {
  mcp: ZipEntryRecord
  plugin?: ZipEntryRecord
}

export interface PluginIndexSnapshot {
  at: number
  etag: string
  totalBytes: number
  entryCount: number
  entries: Record<string, PluginIndexBucket>
  cliDirs: string[]
}

export interface ConnectorPluginConfig {
  id: string
  serverName: string
  url: string | null
  transport: string | null
  command: string | null
  args: string[] | null
  env: Record<string, string> | null
  headers: Record<string, string> | null
  timeoutMs: number | null
  authMode: string | null
  displayName: string | null
  nameEn: string | null
  descriptionZh: string | null
  descriptionEn: string | null
  examplesZh: string[]
  examplesEn: string[]
  version: string | null
  visibleIn: string[]
}

export type PluginDirKind = 'mcp' | 'cli' | 'none'

export interface PluginIndexClassification {
  has: (dir: unknown) => boolean
  kindOf: (dir: unknown) => PluginDirKind
}

export type PluginSourceDescribeResult =
  | {
      available: true
      url: string
      dirs: number
      totalBytes: number
      etag: string
      at: number
      stale: boolean
    }
  | {
      available: false
      url: string
      reason: string
    }

export interface ConnectorPluginSourceOptions {
  cacheDir?: string
  zipUrl?: string
  indexTtlMs?: number
  timeoutMs?: number
  urlConfig?: UrlConfig
  fetchImpl?: PluginFetchLike
  logger?: LoggerLike
}

export interface ConnectorPluginSource {
  readonly zipUrl: string
  readonly indexPath: string | null
  readonly indexTtlMs: number
  ensureIndex: (force?: boolean) => Promise<PluginIndexSnapshot>
  classifyDir: (dir: unknown) => Promise<PluginDirKind | null>
  getIndexClassification: () => Promise<PluginIndexClassification | null>
  getConnectorConfig: (dir: unknown) => Promise<ConnectorPluginConfig | undefined>
  getConnectorConfigs: (dirs: unknown) => Promise<Map<string, ConnectorPluginConfig>>
  describe: () => Promise<PluginSourceDescribeResult>
  reset: () => void
}

interface ParsedPluginManifest {
  name: string | null
  nameEn: string | null
  descriptionZh: string | null
  descriptionEn: string | null
  examplesZh: string[]
  examplesEn: string[]
  authMode: string | null
  timeoutMs: number | null
  version: string | null
  visibleIn: string[]
}

interface ParsedMcpManifest {
  serverName: string
  url: string | null
  transport: string | null
  command: string | null
  args: string[] | null
  env: Record<string, string> | null
  headers: Record<string, string> | null
}

function asRecord(value: unknown): PlainObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as PlainObject
}

function nowMs(): number {
  return Date.now()
}

/** 连接器目录的索引键：去首尾空白、空串调用方自己拒绝（四处共用）。 */
function dirKey(dir: unknown): string {
  return String(dir ?? '').trim()
}

function toText(buffer: Buffer | Uint8Array): string {
  return Buffer.isBuffer(buffer) ? buffer.toString('utf8') : Buffer.from(buffer).toString('utf8')
}

/**
 * 在尾部窗口里定位 EOCD（End Of Central Directory）。
 *
 * 从窗口末尾往前找第一个签名——EOCD 后面可能跟最多 64 KB 的注释，所以不能假设它就在
 * 最后 22 字节。找不到说明取回的窗口太小或不是 zip。
 */
function findEndOfCentralDirectory(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 22 - 65535)
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

/**
 * 解析中央目录。
 */
function parseCentralDirectory(buffer: Buffer): Map<string, ZipEntryRecord> {
  const entries = new Map<string, ZipEntryRecord>()
  let cursor = 0
  while (cursor + 46 <= buffer.length) {
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const size = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const nameEnd = cursor + 46 + nameLength
    if (nameEnd > buffer.length) break
    const name = toText(buffer.subarray(cursor + 46, nameEnd))
    // ZIP64 用 0xFFFFFFFF 做哨兵。连接器包实测 0 个，遇到就跳过该条目而不是猜偏移。
    if (compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      cursor = nameEnd + extraLength + commentLength
      continue
    }
    entries.set(name, { method, compressedSize, size, localOffset })
    cursor = nameEnd + extraLength + commentLength
  }
  return entries
}

/**
 * 把中央目录缩成「本模块真正要读的条目」。
 *
 * 10604 个条目全存下来是 1.2 MB JSON；只留 mcp.json / plugin.json 的偏移是 46 KB，
 * 这才配得上「索引缓存」这个名字。
 */
function buildIndexEntries(entries: Map<string, ZipEntryRecord>): {
  entries: Record<string, PluginIndexBucket>
  cliDirs: string[]
} {
  const byDir = new Map<string, { mcp?: ZipEntryRecord; plugin?: ZipEntryRecord; cli?: boolean }>()
  for (const [name, record] of entries) {
    const mcp = MCP_PATH.exec(name)
    if (mcp !== null && mcp[1] !== undefined) {
      const dir = mcp[1]
      const bucket = byDir.get(dir) ?? {}
      bucket.mcp = record
      byDir.set(dir, bucket)
      continue
    }
    const cli = CLI_PATH.exec(name)
    if (cli !== null && cli[1] !== undefined) {
      const dir = cli[1]
      const bucket = byDir.get(dir) ?? {}
      bucket.cli = true
      byDir.set(dir, bucket)
      continue
    }
    const plugin = PLUGIN_PATH.exec(name)
    if (plugin !== null && plugin[1] !== undefined) {
      const dir = plugin[1]
      const bucket = byDir.get(dir) ?? {}
      bucket.plugin = record
      byDir.set(dir, bucket)
    }
  }
  // entries 只存真有 mcp.json 的目录（读取端点偏移）；cliDirs 记录仅有 cli.json 的套件目录名，
  // 供列表页直接识别为非 MCP 套件，避免用户点了才报「没有 mcp.json」。
  const kept: Record<string, PluginIndexBucket> = {}
  const cliDirs: string[] = []
  let count = 0
  for (const [dir, bucket] of byDir) {
    if (bucket.mcp !== undefined) {
      if (count >= MAX_INDEX_DIRS) continue
      const entry: PluginIndexBucket = { mcp: bucket.mcp }
      if (bucket.plugin !== undefined) entry.plugin = bucket.plugin
      kept[dir] = entry
      count += 1
      continue
    }
    if (bucket.cli === true && cliDirs.length < MAX_INDEX_DIRS) {
      cliDirs.push(dir)
    }
  }
  return { entries: kept, cliDirs }
}

/** 从 plugin.json 里抽出对面板有用的字段。缺哪项就落 null，不用空串冒充。 */
function readPluginManifest(text: string): ParsedPluginManifest | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = asRecord(raw)
  const extensions = asRecord(parsed?.extensions)
  const extension = asRecord(extensions?.['ai.workbuddy'])
  const display = asRecord(extension?.display)
  const policy = asRecord(extension?.policy)
  const policyServers = asRecord(policy?.mcpServers)
  const auth = asRecord(extension?.auth)
  const firstTimeout = ((): number | null => {
    if (policyServers === undefined) return null
    for (const value of Object.values(policyServers)) {
      const serverPolicy = asRecord(value)
      const rawTimeout = Number(serverPolicy?.timeout)
      if (!Number.isFinite(rawTimeout) || rawTimeout <= 0) continue
      // WorkBuddy plugin.json 实测混合使用「秒」（600 = 10 分钟）与「毫秒」（20000 / 30000）：
      // < 1000 明显是秒，换算成毫秒并封顶 600_000 ms，避免 qq-mail/lexiang/tencent-docs
      // 连上后全部工具在 0.6s 超时。
      const ms = rawTimeout < 1000 ? rawTimeout * 1000 : rawTimeout
      return Math.min(Math.round(ms), MAX_TIMEOUT_MS)
    }
    return null
  })()
  const list = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && item !== '')
      : []
  return {
    name: typeof display?.name === 'string' ? display.name : null,
    nameEn: typeof display?.name_en === 'string' ? display.name_en : null,
    descriptionZh: typeof display?.description_zh === 'string' ? display.description_zh : null,
    descriptionEn: typeof display?.description_en === 'string' ? display.description_en : null,
    examplesZh: list(display?.examples_zh),
    examplesEn: list(display?.examples_en),
    authMode: typeof auth?.mode === 'string' ? auth.mode : null,
    timeoutMs: firstTimeout,
    version: typeof parsed?.version === 'string' ? parsed.version : null,
    visibleIn: list(policy?.visible_in),
  }
}

/** 从 mcp.json 里抽出 server 定义。只取第一个（官方包每个连接器都只有一个）。 */
function readMcpManifest(text: string): ParsedMcpManifest | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = asRecord(raw)
  const servers = asRecord(parsed?.mcpServers)
  if (servers === undefined) return null
  const keys = Object.keys(servers)
  const serverName = keys[0]
  if (serverName === undefined) return null
  const server = asRecord(servers[serverName])
  if (server === undefined) return null
  return {
    serverName,
    url: typeof server.url === 'string' ? server.url : null,
    transport: typeof server.type === 'string' ? server.type : null,
    command: typeof server.command === 'string' ? server.command : null,
    args: Array.isArray(server.args) ? server.args.map(String) : null,
    env:
      server.env !== null && typeof server.env === 'object'
        ? (server.env as Record<string, string>)
        : null,
    headers:
      server.headers !== null && typeof server.headers === 'object'
        ? (server.headers as Record<string, string>)
        : null,
  }
}

/**
 * 建一个连接器插件包读取器。
 */
export function createConnectorPluginSource(
  options: ConnectorPluginSourceOptions = {},
): ConnectorPluginSource {
  const cacheDir = typeof options.cacheDir === 'string' ? options.cacheDir : ''
  const zipUrl = typeof options.zipUrl === 'string' ? options.zipUrl : DEFAULT_PLUGIN_ZIP_URL
  const indexTtlMs = Number.isFinite(Number(options.indexTtlMs))
    ? Math.max(60 * 1000, Number(options.indexTtlMs))
    : 24 * 60 * 60 * 1000
  const timeoutMs = Number.isFinite(Number(options.timeoutMs))
    ? Math.max(1000, Number(options.timeoutMs))
    : 20000
  const urlConfig: UrlConfig =
    options.urlConfig !== undefined &&
    options.urlConfig !== null &&
    typeof options.urlConfig === 'object'
      ? options.urlConfig
      : { allowHosts: [] }
  const fetchImpl: PluginFetchLike =
    typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  const logger = options.logger

  const indexPath = cacheDir === '' ? null : path.join(cacheDir, INDEX_FILENAME)

  /** 索引内存态。`{at, etag, totalBytes, entries}`；`entries[dir] = {mcp, plugin}`。 */
  let index: PluginIndexSnapshot | undefined
  /** 解出的连接器配置：dir → 规范化对象。列表翻页会反复命中同一批。 */
  const memory = new Map<string, ConnectorPluginConfig>()
  /** 同一目录的并发请求合并成一次。 */
  const inflight = new Map<string, Promise<ConnectorPluginConfig | undefined>>()

  function rememberEntry(dir: string, value: ConnectorPluginConfig): ConnectorPluginConfig {
    if (memory.size >= MAX_MEMORY_ENTRIES) {
      const oldest = memory.keys().next()
      if (oldest.done !== true) memory.delete(oldest.value)
    }
    memory.set(dir, value)
    return value
  }

  async function fetchRange(
    start: number,
    end?: number,
  ): Promise<{ buffer: Buffer; totalBytes: number; etag: string }> {
    assertAllowedUrl(zipUrl, urlConfig)
    const spec =
      start < 0
        ? `bytes=-${-start}`
        : end === undefined
          ? `bytes=${start}-`
          : `bytes=${start}-${end}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(zipUrl, {
        method: 'GET',
        headers: { Range: spec, 'Accept-Encoding': 'identity' },
        signal: controller.signal,
      })
      if (response.status === 200) {
        // 服务端忽略了 Range，回的是整包。绝不把 43 MB 读进内存，直接判不可用。
        throw new Error('连接器插件包不支持 Range 请求（服务端返回 200 而非 206）')
      }
      if (response.status !== 206) {
        throw new Error('连接器插件包 Range 请求失败：HTTP ' + response.status)
      }
      const contentRange = response.headers.get('content-range') ?? ''
      const totalBytes = Number(String(contentRange).split('/')[1])
      const buffer = Buffer.from(await response.arrayBuffer())
      return {
        buffer,
        totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
        etag: response.headers.get('etag') ?? '',
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 读尾部窗口 → 定位 EOCD → 必要时补取中央目录 → 建索引。 */
  async function buildIndex(): Promise<PluginIndexSnapshot> {
    const tail = await fetchRange(-TAIL_WINDOW_BYTES)
    const eocdOffset = findEndOfCentralDirectory(tail.buffer)
    if (eocdOffset < 0) throw new Error('连接器插件包不是有效的 zip：找不到中央目录结尾')

    const entryCount = tail.buffer.readUInt16LE(eocdOffset + 10)
    const directorySize = tail.buffer.readUInt32LE(eocdOffset + 12)
    const directoryOffset = tail.buffer.readUInt32LE(eocdOffset + 16)
    if (directorySize > MAX_CENTRAL_DIRECTORY_BYTES) {
      throw new Error('连接器插件包的中央目录过大（' + directorySize + ' 字节），拒绝解析')
    }
    if (entryCount === 0xffff || directoryOffset === 0xffffffff || directorySize === 0xffffffff) {
      throw new Error('连接器插件包使用 ZIP64 中央目录，当前不支持')
    }

    // 中央目录通常整段落在尾部窗口里；落在窗口外时按绝对偏移再取一次。
    const tailStart = Math.max(0, tail.totalBytes - tail.buffer.length)
    const relative = directoryOffset - tailStart
    const directoryBuffer =
      relative >= 0 && relative + directorySize <= tail.buffer.length
        ? tail.buffer.subarray(relative, relative + directorySize)
        : (await fetchRange(directoryOffset, directoryOffset + directorySize - 1)).buffer

    const built = buildIndexEntries(parseCentralDirectory(directoryBuffer))
    index = {
      at: nowMs(),
      etag: tail.etag,
      totalBytes: tail.totalBytes,
      entryCount,
      entries: built.entries,
      cliDirs: built.cliDirs,
    }
    memory.clear()
    return index
  }

  async function readIndexFile(): Promise<PluginIndexSnapshot | undefined> {
    if (indexPath === null) return undefined
    try {
      const raw: unknown = JSON.parse(await fs.readFile(indexPath, 'utf8'))
      const parsed = asRecord(raw)
      if (parsed?.version !== INDEX_VERSION) return undefined
      if (parsed.entries === null || typeof parsed.entries !== 'object') return undefined
      return {
        at: Number(parsed.at ?? 0),
        etag: typeof parsed.etag === 'string' ? parsed.etag : '',
        totalBytes: Number(parsed.totalBytes ?? 0),
        entryCount: Number(parsed.entryCount ?? 0),
        entries: parsed.entries as Record<string, PluginIndexBucket>,
        cliDirs: Array.isArray(parsed.cliDirs)
          ? parsed.cliDirs.filter((item): item is string => typeof item === 'string' && item !== '')
          : [],
      }
    } catch {
      return undefined
    }
  }

  async function writeIndexFile(snapshot: PluginIndexSnapshot): Promise<void> {
    if (indexPath === null) return
    try {
      await fs.mkdir(path.dirname(indexPath), { recursive: true })
      const payload = JSON.stringify({
        version: INDEX_VERSION,
        at: snapshot.at,
        etag: snapshot.etag,
        totalBytes: snapshot.totalBytes,
        entryCount: snapshot.entryCount,
        entries: snapshot.entries,
        cliDirs: snapshot.cliDirs ?? [],
      })
      const temp = `${indexPath}.${process.pid}.tmp`
      await fs.writeFile(temp, payload, 'utf8')
      await renameWithRetry(temp, indexPath)
    } catch (error) {
      // 索引可重建，写不进去只影响下次启动多一次请求，不该让整个目录不可用。
      logger?.warn?.('bazaar: could not persist connector plugin index: %s', String(error))
    }
  }

  /** 取索引：内存 → 缓存文件（未过期）→ 重建。 */
  async function ensureIndex(force = false): Promise<PluginIndexSnapshot> {
    if (force !== true && index !== undefined && nowMs() - index.at < indexTtlMs) return index
    if (force !== true && index === undefined) {
      const cached = await readIndexFile()
      if (cached !== undefined && nowMs() - cached.at < indexTtlMs) {
        index = cached
        return index
      }
    }
    const built = await buildIndex()
    await writeIndexFile(built)
    return built
  }

  /** 读一个条目：一次 Range 取「本地头 + 文件名 + 额外字段 + 压缩体」。 */
  async function readEntry(record: ZipEntryRecord): Promise<string> {
    if (record.size > MAX_ENTRY_BYTES) {
      throw new Error('连接器插件包条目过大（' + record.size + ' 字节），拒绝读取')
    }
    // 本地头 30 字节 + 文件名/额外字段（各 ≤ 64 KB，按 4 KB 取实测余量充足）+ 压缩体。
    const window = 30 + 4096 + record.compressedSize
    const slice = await fetchRange(record.localOffset, record.localOffset + window - 1)
    const buffer = slice.buffer
    if (buffer.length < 30 || buffer.readUInt32LE(0) !== LOCAL_SIGNATURE) {
      throw new Error('连接器插件包条目本地头无效（offset=' + record.localOffset + '）')
    }
    const nameLength = buffer.readUInt16LE(26)
    const extraLength = buffer.readUInt16LE(28)
    const dataStart = 30 + nameLength + extraLength
    const body = buffer.subarray(dataStart, dataStart + record.compressedSize)
    if (body.length < record.compressedSize) {
      throw new Error('连接器插件包条目被截断（offset=' + record.localOffset + '）')
    }
    // 0 = stored，8 = deflate。其余压缩方法官方包不用，遇到就当作不可读。
    if (record.method === 0) return toText(body)
    if (record.method !== 8) {
      throw new Error('连接器插件包条目使用了不支持的压缩方法：' + record.method)
    }
    const inflated = inflateRawSync(body, { maxOutputLength: MAX_ENTRY_BYTES })
    return toText(inflated)
  }

  /**
   * 取一个连接器的真实 MCP 配置。
   *
   * 返回 `{id, serverName, url, transport, timeoutMs, authMode, displayName, nameEn,
   * descriptionZh, descriptionEn, examplesZh, examplesEn, version, visibleIn}`；
   * 目录里没有这个连接器、或包内缺 mcp.json，返回 `undefined` 而不是抛。
   */
  async function getConnectorConfig(dir: unknown): Promise<ConnectorPluginConfig | undefined> {
    const key = dirKey(dir)
    if (key === '') return undefined
    const cached = memory.get(key)
    if (cached !== undefined) return cached
    const pending = inflight.get(key)
    if (pending !== undefined) return pending

    const task = (async (): Promise<ConnectorPluginConfig | undefined> => {
      let snapshot: PluginIndexSnapshot
      try {
        snapshot = await ensureIndex()
      } catch (error) {
        logger?.warn?.('bazaar: connector plugin index unavailable: %s', String(error))
        return undefined
      }
      const bucket = snapshot.entries[key]
      if (bucket === undefined) return undefined

      let mcp: ParsedMcpManifest | null
      try {
        mcp = readMcpManifest(await readEntry(bucket.mcp))
      } catch (error) {
        logger?.warn?.('bazaar: connector %s mcp.json unreadable: %s', key, String(error))
        return undefined
      }
      if (mcp === null) return undefined

      let plugin: ParsedPluginManifest | null = null
      if (bucket.plugin !== undefined) {
        try {
          plugin = readPluginManifest(await readEntry(bucket.plugin))
        } catch (error) {
          // plugin.json 只影响展示文案，读不到不该让连接器整个不可用。
          logger?.warn?.('bazaar: connector %s plugin.json unreadable: %s', key, String(error))
        }
      }

      return rememberEntry(key, {
        id: key,
        serverName: mcp.serverName,
        url: mcp.url,
        transport: mcp.transport,
        command: mcp.command,
        args: mcp.args,
        env: mcp.env,
        headers: mcp.headers,
        timeoutMs: plugin?.timeoutMs ?? null,
        authMode: plugin?.authMode ?? null,
        displayName: plugin?.name ?? null,
        nameEn: plugin?.nameEn ?? null,
        descriptionZh: plugin?.descriptionZh ?? null,
        descriptionEn: plugin?.descriptionEn ?? null,
        examplesZh: plugin?.examplesZh ?? [],
        examplesEn: plugin?.examplesEn ?? [],
        version: plugin?.version ?? null,
        visibleIn: plugin?.visibleIn ?? [],
      })
    })()

    inflight.set(key, task)
    try {
      return await task
    } finally {
      inflight.delete(key)
    }
  }

  /** 批量取：列表页一次要几十个。单个失败只丢那一个，不影响整页。 */
  async function getConnectorConfigs(dirs: unknown): Promise<Map<string, ConnectorPluginConfig>> {
    const list = Array.isArray(dirs) ? dirs : []
    const results = await Promise.all(
      list.map((dir) => getConnectorConfig(dir).catch(() => undefined)),
    )
    const map = new Map<string, ConnectorPluginConfig>()
    list.forEach((dir, position) => {
      const value = results[position]
      if (value !== undefined) map.set(dirKey(dir), value)
    })
    return map
  }

  /** 仅供状态展示与测试：索引当前是否可用、覆盖多少目录。 */
  async function describe(): Promise<PluginSourceDescribeResult> {
    try {
      const snapshot = await ensureIndex()
      return {
        available: true,
        url: zipUrl,
        dirs: Object.keys(snapshot.entries).length,
        totalBytes: snapshot.totalBytes,
        etag: snapshot.etag,
        at: snapshot.at,
        stale: nowMs() - snapshot.at >= indexTtlMs,
      }
    } catch (error) {
      return {
        available: false,
        url: zipUrl,
        reason: messageOf(error),
      }
    }
  }

  function classifyFromSnapshot(snapshot: PluginIndexSnapshot, dir: unknown): PluginDirKind {
    const key = dirKey(dir)
    if (key === '') return 'none'
    if (Object.hasOwn(snapshot.entries, key)) return 'mcp'
    if (Array.isArray(snapshot.cliDirs) && snapshot.cliDirs.includes(key)) return 'cli'
    return 'none'
  }

  async function classifyDir(dir: unknown): Promise<PluginDirKind | null> {
    try {
      const snapshot = await ensureIndex()
      return classifyFromSnapshot(snapshot, dir)
    } catch {
      return null
    }
  }

  /** 取索引分类视图（命中 24h 缓存零网络开销；索引不可用返回 null）。 */
  async function getIndexClassification(): Promise<PluginIndexClassification | null> {
    let snapshot: PluginIndexSnapshot
    try {
      snapshot = await ensureIndex()
    } catch {
      return null
    }
    const cliSet = new Set(Array.isArray(snapshot.cliDirs) ? snapshot.cliDirs : [])
    return {
      has(dir: unknown): boolean {
        const key = dirKey(dir)
        return key !== '' && (Object.hasOwn(snapshot.entries, key) || cliSet.has(key))
      },
      kindOf(dir: unknown): PluginDirKind {
        const key = dirKey(dir)
        if (key === '') return 'none'
        if (Object.hasOwn(snapshot.entries, key)) return 'mcp'
        if (cliSet.has(key)) return 'cli'
        return 'none'
      },
    }
  }

  return {
    zipUrl,
    indexPath,
    indexTtlMs,
    ensureIndex,
    classifyDir,
    getIndexClassification,
    getConnectorConfig,
    getConnectorConfigs,
    describe,
    /** 仅供测试：丢掉内存态，模拟冷启动。 */
    reset(): void {
      index = undefined
      memory.clear()
      inflight.clear()
    },
  }
}
