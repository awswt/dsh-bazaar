/**
 * lib/connectors-shared.js — 连接器层的纯函数与常量（从 connectors.js 拆出的只读段）。
 *
 * 这里只放「不依赖 controller 闭包」的判定与读取：连接器身份识别、插件工具前缀
 * 扫描、profile 目录定位、目录项命名归一、`dsh-mcp-connector` 共享存储的只读视图。
 * 会话门控与连接动作仍在 `connectors.js` 的 `createConnectorController()` 里
 * （红线：deny 只在 `connectorNamesFor()` 算，`applyNow()` 只调一次 `restrict`）。
 *
 * 搬移约束：全部函数为命名导出、行为与搬移前逐字一致；`findProfileDir()` 的
 * `import.meta.url` 起点从 connectors.js 变为本文件——两者同在 `lib/` 下，
 * 向上找 `$DSH_HOME/profiles` 的 dirname 链起点等价，行为不变。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshHome } from './util.js'

export const SELF_PACKAGE = 'dsh-bazaar'
const MAX_SCAN_FILES = 120
const MAX_SCAN_BYTES = 2 * 1024 * 1024
/** 目录连接器落地到 patch 后，宿主 MCP 桥的工具前缀。 */
export const MCP_PREFIX = 'mcp__'

/** 只保留字符串值：目录里的 env/headers/bindings 都应是 map<string,string>。 */
export function plainStringMap(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

export function isConnectorPackage(name, pkg) {
  if (name === SELF_PACKAGE) return false
  if (pkg?.dsh?.connector === true) return true
  if (/(^dsh-(connect|ima)|mcp|connector|browser)/i.test(name)) return true
  const description = String(pkg?.description ?? '')
  return description.includes('连接器') || /MCP/i.test(description)
}

/** Collect tool-name prefixes a connector package registers. */
export function extractPrefixes(text) {
  const set = new Set()
  for (const match of text.matchAll(/mcp__([a-z0-9_-]{1,40})__/gi)) {
    set.add(`mcp__${match[1]}__`)
  }
  const counts = new Map()
  for (const match of text.matchAll(/name:\s*['"]([a-z][a-z0-9_]{2,48})['"]/g)) {
    const name = match[1]
    if (!name.includes('_')) continue
    const segment = name.split('_')[0]
    counts.set(segment, (counts.get(segment) ?? 0) + 1)
  }
  for (const [segment, count] of counts) {
    if (count >= 2) set.add(`${segment}_`)
  }
  return [...set]
}

export async function scanPackageLib(root) {
  const text = await (async () => {
    let total = 0
    let files = 0
    let collected = ''
    const walk = async (dir) => {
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

export function connectorToolOwner(name, plugins) {
  for (const plugin of plugins) {
    for (const prefix of plugin.prefixes) {
      if (name.startsWith(prefix)) return plugin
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
export function profileFromArgv() {
  const argv = Array.isArray(process.argv) ? process.argv : []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--profile' && typeof argv[index + 1] === 'string') return argv[index + 1]
    if (typeof arg === 'string' && arg.startsWith('--profile='))
      return arg.slice('--profile='.length)
  }
  return undefined
}

export function findProfileDir() {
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
 * （`lib/` 的上两级 = 插件包根，其上级 = `profiles/<name>` 的上级候选）。
 * 只在 `options.profileDir` 未给且定位不到 profile 时用。
 */
export function packageRootFromModuleUrl() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
}

/** 目录项 `servers` 里的第一个 server，用来算工具前缀与默认传输。 */
export function primaryServer(connector) {
  const list = Array.isArray(connector?.servers) ? connector.servers : []
  const first = list.find((item) => item !== null && typeof item === 'object')
  if (first === undefined) return undefined
  return first
}

/**
 * 目录连接器的 patch serverName：优先复用目录里声明的 serverName，
 * 否则从连接器 id 收敛成合法 serverName（工具前缀会变成 `mcp__<name>__`）。
 */
export function serverNameOf(connector) {
  const server = primaryServer(connector)
  const declared = typeof server?.serverName === 'string' ? server.serverName : ''
  const candidate = declared !== '' ? declared : String(connector?.id ?? '')
  const safe = candidate.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32)
  return safe === '' ? undefined : safe
}

/** 该连接器（落地到 patch 后）的工具前缀。 */
export function mcpPrefixOf(connector) {
  const name = serverNameOf(connector)
  return name === undefined ? undefined : `${MCP_PREFIX}${name}__`
}

/** 认证方式归一：目录里 `auth` 是对象，历史数据里可能是字符串。 */
export function authOf(connector) {
  const raw = connector?.auth
  if (raw !== null && typeof raw === 'object') {
    const mode = typeof raw.mode === 'string' && raw.mode !== '' ? raw.mode : 'none'
    return { ...raw, mode }
  }
  if (typeof raw === 'string' && raw !== '') return { mode: raw }
  return { mode: 'none' }
}

export function nowMs() {
  return Date.now()
}

/**
 * 读取 `dsh-mcp-connector` 自己的存储，得到「连接器管理页里已经连接了什么」。
 *
 * 为什么需要这条桥：连接器有两套入口——本插件（写 profile patch）与
 * `dsh-mcp-connector` 的 `/mcp-connector/ui`（写 `storages/mcp_connector.json`
 * 的 connections/grants，OAuth 也由它完成）。两边都能让宿主的
 * `@deepseek-ai/dsh-mcp-client` 挂上同一批 `mcp__<serverName>__*` 工具，但状态
 * 各自存一份。不读这一份，用户明明在管理页授权成功，本插件却显示"尚未连接"。
 *
 * 只读：不写对方任何表；读不到就当没有（返回 available:false），绝不因此报错。
 * 表结构见 dsh-mcp-connector `lib/schema.js`：
 *   connections[key] = {key, connectorId, kind, auth{mode,grantKey}, serverName,
 *                        enabled, pendingAuthorization, lastError, updatedAt}
 *   grants[key]      = {key, accessToken, accessTokenExpiresAt, refreshToken,
 *                        connectorIds[], account, scope, updatedAt}
 * 另外 grants 还有跨进程日志 `storages/mcp_connector_grants_v1/<sha256(key)>.json`，
 * 内容是 `{version:1, grant:{...}}`，比表里更新，所以按 key 覆盖。
 */
export async function readSharedConnectorState(dshHome) {
  const file = path.join(dshHome, 'storages', 'mcp_connector.json')
  const journalDir = path.join(dshHome, 'storages', 'mcp_connector_grants_v1')
  const empty = {
    available: false,
    file,
    journalDir,
    connections: new Map(),
    grants: new Map(),
    byConnector: new Map(),
  }
  let parsed
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return empty
  }
  const tables = parsed?.tables
  const connectionsRaw = tables?.connections
  const grantsRaw = tables?.grants
  const grantMap = new Map()
  const collectGrant = (grant) => {
    if (grant === null || typeof grant !== 'object') return
    const key = typeof grant.key === 'string' ? grant.key : ''
    if (key !== '') grantMap.set(key, grant)
  }
  if (grantsRaw !== null && typeof grantsRaw === 'object') {
    for (const value of Object.values(grantsRaw)) collectGrant(value)
  }
  try {
    for (const name of await fs.readdir(journalDir)) {
      if (!name.endsWith('.json')) continue
      try {
        const doc = JSON.parse(await fs.readFile(path.join(journalDir, name), 'utf8'))
        collectGrant(doc?.grant)
      } catch {
        // 单个日志文件坏了不影响整张视图：它的 grant 只是"未知"，不是"未授权"。
      }
    }
  } catch {
    // 没有 journal 目录是老版本/首次运行的常态。
  }

  const connections = new Map()
  const byConnector = new Map()
  if (connectionsRaw !== null && typeof connectionsRaw === 'object') {
    for (const value of Object.values(connectionsRaw)) {
      if (value === null || typeof value !== 'object') continue
      const key = typeof value.key === 'string' ? value.key : ''
      const connectorId = typeof value.connectorId === 'string' ? value.connectorId : ''
      if (key === '' || connectorId === '') continue
      connections.set(key, value)
      const auth = value.auth !== null && typeof value.auth === 'object' ? value.auth : {}
      const grantKey = typeof auth.grantKey === 'string' ? auth.grantKey : ''
      const grant = grantMap.get(grantKey)
      const expiresAt = Number(grant?.accessTokenExpiresAt ?? 0) || 0
      const refreshable = typeof grant?.refreshToken === 'string' && grant.refreshToken !== ''
      const authorized =
        auth.mode === 'oauth'
          ? grant !== undefined && (expiresAt > nowMs() || refreshable)
          : (typeof auth.bearerToken === 'string' && auth.bearerToken !== '') ||
            (typeof auth.apiKeyValue === 'string' && auth.apiKeyValue !== '')
      const entry = {
        key,
        connectorId,
        serverName: typeof value.serverName === 'string' ? value.serverName : connectorId,
        kind: typeof value.kind === 'string' ? value.kind : 'manual',
        transport: typeof value.transport === 'string' ? value.transport : null,
        authMode: typeof auth.mode === 'string' ? auth.mode : 'none',
        enabled: value.enabled !== false,
        pendingAuthorization: value.pendingAuthorization === true,
        lastError: typeof value.lastError === 'string' ? value.lastError : null,
        authorized,
        grantKey: grantKey === '' ? null : grantKey,
        grantExpiresAt: expiresAt === 0 ? null : expiresAt,
        grantExpired: expiresAt !== 0 && expiresAt <= nowMs(),
        updatedAt: Number(value.updatedAt ?? 0) || 0,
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
export function toolNamesForPrefix(definitions, prefix) {
  if (prefix === undefined || prefix === '') return []
  const names = []
  for (const definition of definitions) {
    const name = typeof definition?.name === 'string' ? definition.name : ''
    if (name.startsWith(prefix)) names.push(name)
  }
  return names
}
