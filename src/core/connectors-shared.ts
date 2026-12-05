/**
 * src/core/connectors-shared.ts — 连接器层的纯函数与常量（从 connectors 拆出的只读段）。
 *
 * 这里只放「不依赖 controller 闭包」的判定与读取：连接器身份识别、插件工具前缀
 * 扫描、profile 目录定位、目录项命名归一、`dsh-mcp-connector` 共享存储的只读视图。
 * 会话门控与连接动作仍在 `connectors` 的 `createConnectorController()` 里
 * （红线：deny 只在 `connectorNamesFor()` 算，`applyNow()` 只调一次 `restrict`）。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PlainObject } from '../types/common.js'
import { resolveDshHome } from './util.js'

export const SELF_PACKAGE = 'dsh-bazaar'
const MAX_SCAN_FILES = 120
const MAX_SCAN_BYTES = 2 * 1024 * 1024
/** 目录连接器落地到 patch 后，宿主 MCP 桥的工具前缀。 */
export const MCP_PREFIX = 'mcp__'

export interface ConnectorPackageJson {
  description?: unknown
  dsh?: {
    connector?: unknown
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface ConnectorPluginRef {
  prefixes: readonly string[]
  [key: string]: unknown
}

export interface ConnectorServerSpec {
  serverName?: unknown
  [key: string]: unknown
}

export interface ConnectorAuthSpec {
  mode: string
  [key: string]: unknown
}

export interface ConnectorDescriptor {
  id?: unknown
  servers?: unknown
  auth?: unknown
  [key: string]: unknown
}

export interface SharedGrantRecord {
  key: string
  accessToken?: unknown
  accessTokenExpiresAt?: unknown
  refreshToken?: unknown
  connectorIds?: unknown
  account?: unknown
  scope?: unknown
  updatedAt?: unknown
  [key: string]: unknown
}

export interface SharedConnectionEntry {
  key: string
  connectorId: string
  serverName: string
  kind: string
  transport: string | null
  authMode: string
  enabled: boolean
  pendingAuthorization: boolean
  lastError: string | null
  authorized: boolean
  grantKey: string | null
  grantExpiresAt: number | null
  grantExpired: boolean
  updatedAt: number
}

export interface SharedConnectorState {
  available: boolean
  file: string
  journalDir: string
  connections: Map<string, SharedConnectionEntry>
  grants: Map<string, SharedGrantRecord>
  byConnector: Map<string, SharedConnectionEntry>
}

export interface ToolDefinitionLike {
  name?: unknown
  [key: string]: unknown
}

function isPlainObject(value: unknown): value is PlainObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 只保留字符串值：目录里的 env/headers/bindings 都应是 map<string,string>。 */
export function plainStringMap(input: unknown): Record<string, string> {
  if (!isPlainObject(input)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

export function isConnectorPackage(name: string, pkg?: ConnectorPackageJson | null): boolean {
  if (name === SELF_PACKAGE) return false
  if (pkg?.dsh?.connector === true) return true
  if (/(^dsh-(connect|ima)|mcp|connector|browser)/i.test(name)) return true
  const description = String(pkg?.description ?? '')
  return description.includes('连接器') || /MCP/i.test(description)
}

/** Collect tool-name prefixes a connector package registers. */
export function extractPrefixes(text: string): string[] {
  const set = new Set<string>()
  for (const match of text.matchAll(/mcp__([a-z0-9_-]{1,40})__/gi)) {
    const server = match[1]
    if (server !== undefined) set.add(`mcp__${server}__`)
  }
  const counts = new Map<string, number>()
  for (const match of text.matchAll(/name:\s*['"]([a-z][a-z0-9_]{2,48})['"]/g)) {
    const name = match[1]
    if (name === undefined || !name.includes('_')) continue
    const segment = name.split('_')[0]
    if (segment !== undefined) counts.set(segment, (counts.get(segment) ?? 0) + 1)
  }
  for (const [segment, count] of counts) {
    if (count >= 2) set.add(`${segment}_`)
  }
  return [...set]
}

export async function scanPackageLib(root: string): Promise<string[]> {
  const text = await (async () => {
    let total = 0
    let files = 0
    let collected = ''
    const walk = async (dir: string): Promise<void> => {
      if (files >= MAX_SCAN_FILES || total >= MAX_SCAN_BYTES) return
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (files >= MAX_SCAN_FILES || total >= MAX_SCAN_BYTES) return
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
          continue
        }
        if (!/\.(js|mjs|cjs)$/.test(entry.name)) continue
        const content = await fs.readFile(full, 'utf8').catch(() => '')
        files += 1
        total += content.length
        collected += content
      }
    }
    await walk(root)
    return collected
  })()
  return extractPrefixes(text)
}

export function connectorToolOwner<T extends ConnectorPluginRef>(
  name: string,
  plugins: readonly T[],
): T | undefined {
  for (const plugin of plugins) {
    for (const prefix of plugin.prefixes) {
      if (!name.startsWith(prefix)) continue
      // 只到第一段的前缀（`mcp_`、`dsh_`）不能接管同名的双下划线命名空间：
      // `mcp_` 属于 mcp_connector_* 这类插件自有工具，`mcp__<server>__` 是宿主
      // 的 MCP 工具。dsh-mcp-connector 曾因此把 280 个 mcp__ 工具都算成自己的，
      // 默认 provider 一失活就整片从会话里消失。
      if (prefix.endsWith('_') && name.charAt(prefix.length) === '_') continue
      return plugin
    }
  }
  return undefined
}

/**
 * Locate the active profile directory.
 *
 * The plugin file is loaded through pnpm's content-addressable store, so
 * walking up from `import.meta.url` lands in `.pnpm`, not in the profile. The
 * one stable landmark is `$DSH_HOME/profiles/<name>`; the real module URL
 * always sits below it.
 */
export function profileFromArgv(): string | undefined {
  const argv = Array.isArray(process.argv) ? process.argv : []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = argv[index + 1]
    if (arg === '--profile' && typeof next === 'string') return next
    if (typeof arg === 'string' && arg.startsWith('--profile=')) {
      return arg.slice('--profile='.length)
    }
  }
  return undefined
}

export function findProfileDir(): string | undefined {
  const profilesRoot = path.join(resolveDshHome(), 'profiles')
  const fromArgv = profileFromArgv()
  if (fromArgv !== undefined) {
    const candidate = path.join(profilesRoot, fromArgv)
    if (existsSync(path.join(candidate, 'node_modules'))) return candidate
  }
  let current = path.dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 10; depth += 1) {
    if (path.dirname(current) === profilesRoot) return current
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}

/**
 * `findProfileDir()` 也失败时的兜底：从本文件位置向上推 profile 根
 * （`dist/core/` 上两级 = 插件包根，再上两级 = `profiles/<name>` 候选，
 * 与旧 `lib/` 上三级完全等价）。只在 `options.profileDir` 未给且定位不到 profile 时用。
 */
export function packageRootFromModuleUrl(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
}

/** 目录项 `servers` 里的第一个 server，用来算工具前缀与默认传输。 */
export function primaryServer(
  connector: ConnectorDescriptor | null | undefined,
): ConnectorServerSpec | undefined {
  const list = Array.isArray(connector?.servers) ? connector.servers : []
  const first = list.find(
    (item): item is ConnectorServerSpec => item !== null && typeof item === 'object',
  )
  if (first === undefined) return undefined
  return first
}

/**
 * 目录连接器的 patch serverName：优先复用目录里声明的 serverName，
 * 否则从连接器 id 收敛成合法 serverName（工具前缀会变成 `mcp__<name>__`）。
 */
export function serverNameOf(
  connector: ConnectorDescriptor | null | undefined,
): string | undefined {
  const server = primaryServer(connector)
  const declared = typeof server?.serverName === 'string' ? server.serverName : ''
  const candidate = declared !== '' ? declared : String(connector?.id ?? '')
  const safe = candidate.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32)
  return safe === '' ? undefined : safe
}

/** 该连接器（落地到 patch 后）的工具前缀。 */
export function mcpPrefixOf(connector: ConnectorDescriptor | null | undefined): string | undefined {
  const name = serverNameOf(connector)
  return name === undefined ? undefined : `${MCP_PREFIX}${name}__`
}

/** 认证方式归一：目录里 `auth` 是对象，历史数据里可能是字符串。 */
export function authOf(connector: ConnectorDescriptor | null | undefined): ConnectorAuthSpec {
  const raw = connector?.auth
  if (raw !== null && typeof raw === 'object') {
    const record = raw as PlainObject
    const mode = typeof record.mode === 'string' && record.mode !== '' ? record.mode : 'none'
    return { ...record, mode }
  }
  if (typeof raw === 'string' && raw !== '') return { mode: raw }
  return { mode: 'none' }
}

export function nowMs(): number {
  return Date.now()
}

/**
 * 读取 `dsh-mcp-connector` 自己的存储，得到「连接器管理页里已经连接了什么」。
 *
 * 只读：不写对方任何表；读不到就当没有（返回 available:false），绝不因此报错。
 * 另外 grants 还有跨进程日志 `storages/mcp_connector_grants_v1/<sha256(key)>.json`，
 * 内容是 `{version:1, grant:{...}}`，比表里更新，所以按 key 覆盖。
 */
export async function readSharedConnectorState(dshHome: string): Promise<SharedConnectorState> {
  const file = path.join(dshHome, 'storages', 'mcp_connector.json')
  const journalDir = path.join(dshHome, 'storages', 'mcp_connector_grants_v1')
  const empty: SharedConnectorState = {
    available: false,
    file,
    journalDir,
    connections: new Map(),
    grants: new Map(),
    byConnector: new Map(),
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return empty
  }
  const tables =
    parsed !== null && typeof parsed === 'object' ? (parsed as PlainObject).tables : undefined
  const tablesObj =
    tables !== null && typeof tables === 'object' ? (tables as PlainObject) : undefined
  const connectionsRaw = tablesObj?.connections
  const grantsRaw = tablesObj?.grants
  const grantMap = new Map<string, SharedGrantRecord>()
  const collectGrant = (grant: unknown): void => {
    if (grant === null || typeof grant !== 'object') return
    const record = grant as PlainObject
    const key = typeof record.key === 'string' ? record.key : ''
    if (key !== '') grantMap.set(key, { ...record, key })
  }
  if (grantsRaw !== null && typeof grantsRaw === 'object') {
    for (const value of Object.values(grantsRaw as PlainObject)) collectGrant(value)
  }
  try {
    for (const name of await fs.readdir(journalDir)) {
      if (!name.endsWith('.json')) continue
      try {
        const doc: unknown = JSON.parse(await fs.readFile(path.join(journalDir, name), 'utf8'))
        if (doc !== null && typeof doc === 'object') {
          collectGrant((doc as PlainObject).grant)
        }
      } catch {
        // 单个日志文件坏了不影响整张视图：它的 grant 只是"未知"，不是"未授权"。
      }
    }
  } catch {
    // 没有 journal 目录是老版本/首次运行的常态。
  }

  const connections = new Map<string, SharedConnectionEntry>()
  const byConnector = new Map<string, SharedConnectionEntry>()
  if (connectionsRaw !== null && typeof connectionsRaw === 'object') {
    for (const value of Object.values(connectionsRaw as PlainObject)) {
      if (value === null || typeof value !== 'object') continue
      const record = value as PlainObject
      const key = typeof record.key === 'string' ? record.key : ''
      const connectorId = typeof record.connectorId === 'string' ? record.connectorId : ''
      if (key === '' || connectorId === '') continue
      const auth =
        record.auth !== null && typeof record.auth === 'object' ? (record.auth as PlainObject) : {}
      const grantKey = typeof auth.grantKey === 'string' ? auth.grantKey : ''
      const grant = grantMap.get(grantKey)
      const expiresAt = Number(grant?.accessTokenExpiresAt ?? 0) || 0
      const refreshable = typeof grant?.refreshToken === 'string' && grant.refreshToken !== ''
      const authorized =
        auth.mode === 'oauth'
          ? grant !== undefined && (expiresAt > nowMs() || refreshable)
          : (typeof auth.bearerToken === 'string' && auth.bearerToken !== '') ||
            (typeof auth.apiKeyValue === 'string' && auth.apiKeyValue !== '')
      const entry: SharedConnectionEntry = {
        key,
        connectorId,
        serverName: typeof record.serverName === 'string' ? record.serverName : connectorId,
        kind: typeof record.kind === 'string' ? record.kind : 'manual',
        transport: typeof record.transport === 'string' ? record.transport : null,
        authMode: typeof auth.mode === 'string' ? auth.mode : 'none',
        enabled: record.enabled !== false,
        pendingAuthorization: record.pendingAuthorization === true,
        lastError: typeof record.lastError === 'string' ? record.lastError : null,
        authorized,
        grantKey: grantKey === '' ? null : grantKey,
        grantExpiresAt: expiresAt === 0 ? null : expiresAt,
        grantExpired: expiresAt !== 0 && expiresAt <= nowMs(),
        updatedAt: Number(record.updatedAt ?? 0) || 0,
      }
      connections.set(key, entry)
      const previous = byConnector.get(connectorId)
      // 同一连接器可能有多条连接（多 server/multi-region）：保留能力最强的那个。
      if (
        previous === undefined ||
        (entry.authorized && !previous.authorized) ||
        (entry.enabled && !previous.enabled)
      ) {
        byConnector.set(connectorId, entry)
      }
    }
  }
  return { available: true, file, journalDir, connections, grants: grantMap, byConnector }
}

/** 统计某个工具前缀下的工具名；shared 连接要按对方声明的 serverName 前缀找。 */
export function toolNamesForPrefix(
  definitions: readonly (ToolDefinitionLike | null | undefined)[],
  prefix: string | undefined,
): string[] {
  if (prefix === undefined || prefix === '') return []
  const names: string[] = []
  for (const definition of definitions) {
    const name = typeof definition?.name === 'string' ? definition.name : ''
    if (name.startsWith(prefix)) names.push(name)
  }
  return names
}
