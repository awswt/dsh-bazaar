/**
 * 连接器的挂载通道（`docs/connector-market.md` §6）。
 *
 * 「点连接 → 当场生效」只有一条路可走：`ctx.loader` 的 `create/update/remove`。
 * 因此是双写：
 *
 *   1. `ctx.loader`：立刻挂载 / 卸载，**当前进程内即时生效**；
 *   2. `cordis.patch.yml`：落盘持久化，重启后仍在。
 *
 * 两者的顺序是刻意的：**先落盘，再挂载**。反过来的话，挂载成功而落盘失败会得到
 * 一个「本进程可用、重启即消失」的幽灵连接；先落盘失败则一步不动，错误干净。
 *
 * 为什么加载项里只放 `${credential:REF}` 模板、不放明文：见 `connector-credentials.ts`。
 *
 * 并发：`cordis.patch.yml` 是全 profile 共享的一份文档，读-改-写经由 `patch-writer.ts`
 * 串行队列 + SHA-256 版本校验防互相覆盖。
 */

import { createHash } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { CODES, fail, ok } from '../provider/errors.js'
import type { FailEnvelope, LoggerLike, OkEnvelope, PlainObject } from '../types/common.js'
import {
  MCP_PLUGIN_NAME,
  readMcpServers,
  removeMcpServer,
  setMcpDisabled,
  upsertMcpServers,
  validateServerName,
} from './mcp-patch.js'
import type { McpServerSpec } from './mcp-patch.js'
import { createPatchWriter } from './patch-writer.js'
import type { PatchWriteResult, PatchWriterFs } from './patch-writer.js'

export interface ConnectorTarget {
  transport?: string
  timeoutMs?: number
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  [key: string]: unknown
}

/**
 * 宿主 MCP 桥只支持 `stdio` 与 `streamable-http`。旧式 SSE 端点必须在本机转成
 * stdio；否则 `transport: sse` 会被 schema 拒绝，表现为连上了但 tools/list = 0。
 */
const LEGACY_SSE_BRIDGE = fileURLToPath(new URL('./legacy-sse-bridge.mjs', import.meta.url))

function nodeExecutable(): string {
  const resourcesPath = (process as { resourcesPath?: unknown }).resourcesPath
  if (typeof resourcesPath === 'string' && resourcesPath !== '') {
    const bundled = path.join(
      resourcesPath,
      'runtime',
      'primary-runtime',
      'dependencies',
      'node',
      'bin',
      process.platform === 'win32' ? 'node.exe' : 'node',
    )
    if (existsSync(bundled)) return bundled
  }
  return process.platform === 'win32' ? 'node.exe' : 'node'
}

export interface BuildEntryParams {
  serverName: string
  target: ConnectorTarget
  credentialRef?: string | null
  authMode?: string
}

export interface ProvisionedMcpSpec extends McpServerSpec {
  name: string
  transport: string
  failOnStartupError: boolean
  expandTemplates: boolean
  env?: Record<string, string>
  headers?: Record<string, string>
}

export interface ConnectorLoaderEntry {
  options?: {
    config?: PlainObject
    disabled?: boolean
  }
}

export interface ConnectorLoaderLike {
  resolve?: (id: string) => ConnectorLoaderEntry | undefined
  create: (options: {
    id: string
    name: string
    config: PlainObject
    disabled: boolean
  }) => Promise<unknown> | unknown
  update?: (
    id: string,
    options: { config?: PlainObject; disabled?: boolean },
  ) => Promise<unknown> | unknown
  remove: (id: string) => Promise<unknown> | unknown
}

export interface ProvisionerToolsServiceLike {
  definitions?: () => readonly unknown[]
  schemas?: () => readonly unknown[]
}

export interface ProvisionerContextLike {
  get?: (name: string) => unknown
  inject?: (deps: string[], callback: (scoped: { tools?: unknown }) => void) => unknown
  tools?: unknown
}

export interface ConnectorProvisionerOptions {
  ctx?: ProvisionerContextLike
  patchPath?: string
  resolvePatchPath?: () => string
  fs?: PatchWriterFs
  logger?: LoggerLike
}

export type PersistResult = OkEnvelope<{ added: boolean; updated: boolean }> | FailEnvelope
export type UnpersistResult = OkEnvelope<{ removed: boolean }> | FailEnvelope
export type MountResult =
  OkEnvelope<{ applied: boolean; created: boolean; reason?: string }> | FailEnvelope
export type UnmountResult = OkEnvelope<{ removed: boolean; reason?: string }> | FailEnvelope
export type SetDisabledResult = OkEnvelope<{ applied: boolean; reason?: string }> | FailEnvelope
export type ConnectResult =
  | OkEnvelope<{ persisted: true; applied: boolean; created: boolean }>
  | (FailEnvelope & { persisted?: boolean; applied?: boolean })
export type DisconnectResult =
  OkEnvelope<{ applied: true; persisted: true; removed: boolean }> | FailEnvelope
export type ListManagedResult = OkEnvelope<{ servers: string[] }> | FailEnvelope

export interface ProvisionerStatusResult {
  mounted: string[]
  missing: string[]
}

export interface ConnectorProvisioner {
  available: () => boolean
  entryIdFor: typeof entryIdFor
  serverNameFor: typeof serverNameFor
  buildEntry: typeof buildEntry
  connect: (params: { id: string; spec: McpServerSpec }) => Promise<ConnectResult>
  disconnect: (params: { id: string; serverName: string }) => Promise<DisconnectResult>
  mount: (params: { id: string; spec: McpServerSpec }) => Promise<MountResult>
  unmount: (id: string) => Promise<UnmountResult>
  setDisabled: (id: string, disabled: boolean) => Promise<SetDisabledResult>
  /**
   * loader 里该条目是否被标成 `disabled`。
   *
   * 与 `status()` 分开：被停用的条目仍然「存在」，但它不该被算成「可用」。
   * 列表/详情用它回答 `enabled`，避免把「已停用」显示成「可连接」。
   */
  entryDisabled: (id: string) => boolean
  setPatchDisabled: (serverName: string, disabled: boolean) => Promise<PatchWriteResult>
  persist: (spec: McpServerSpec) => Promise<PersistResult>
  unpersist: (serverName: string) => Promise<UnpersistResult>
  status: (ids: readonly string[]) => ProvisionerStatusResult
  /**
   * 某个 serverName 当前注册了多少个宿主工具。
   *
   * `null` 表示宿主 tools 服务还没就绪，不是「0 个工具」——调用方必须把两者
   * 分开处理，否则启动瞬间会把正常连接器误判成空挂载。
   */
  toolCountFor: (serverName: string) => number | null
  listManaged: () => Promise<ListManagedResult>
  readonly patchPath: string
}

/**
 * 本插件写入的 loader 条目 id 前缀。
 *
 * 与 `dsh-mcp-connector` 的 `mcp-<key>` 刻意不同：`bz-` 前缀让「这条是谁写的」
 * 一看就知道，卸载时也只清自己的。
 */
export const ENTRY_PREFIX = 'bz'

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorTextOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { message?: unknown }).message
    if (msg !== undefined && msg !== null) return String(msg)
  }
  return String(error)
}

function isConnectorLoader(value: unknown): value is ConnectorLoaderLike {
  if (value === undefined || value === null || typeof value !== 'object') return false
  const candidate = value as { create?: unknown; remove?: unknown }
  return typeof candidate.create === 'function' && typeof candidate.remove === 'function'
}

/**
 * 条目 id：`bz-<provider>-<connector>`，非法字符归成连字符并压到 32 位内
 * （宿主 `SERVER_NAME_PATTERN` 与 loader id 都吃不下更花的东西）。
 */
export function entryIdFor(providerId: unknown, connectorId: unknown): string {
  const slug = (value: unknown): string =>
    String(value ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
  const provider = slug(providerId) || 'p'
  const connector = slug(connectorId) || 'c'
  const raw = `${ENTRY_PREFIX}-${provider}-${connector}`
  if (raw.length <= 32) return raw
  // 超长时保留前缀与尾部哈希：截断会让 `qq-mail-connector-prod` 与
  // `qq-mail-connector-test` 变成同一个 id，那是比长名字更难查的故障。
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 6)
  return `${raw.slice(0, 25)}-${digest}`
}

/**
 * serverName：模型看到的工具前缀是 `mcp__<serverName>__*`，因此上限 32 且只能用
 * 字母数字下划线连字符。强制 `bz_` 开头是为了不与 `dsh-mcp-connector` 的
 * serverName 撞名——撞了宿主会抛 "already in use"，而两条连接各自看起来都正常。
 */
export function serverNameFor(
  providerId: unknown,
  connectorId: unknown,
  preferred?: unknown,
): string {
  const clean = (value: unknown): string =>
    String(value ?? '')
      .replace(/[^A-Za-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
  const candidate = clean(preferred)
  // 插件包里的 serverName 已经很短时优先沿用它：它常常带业务含义
  // （`tdx-finance`、`canva-mcp`），换掉会让人对不上上游文档。
  // 超长的走 slug 分支——直接截断会把两个不同连接器截成同一个名字。
  if (candidate !== '' && candidate.length <= 29) return 'bz_' + candidate
  const slug = clean(`${String(providerId ?? '')}-${String(connectorId ?? '')}`)
  const base = slug === '' ? 'connector' : slug
  if (base.length <= 29) return 'bz_' + base
  // 仍然太长：留头留尾各一段 + 短哈希，保证不同输入不会收敛到同一个 serverName。
  const digest = createHash('sha256').update(base).digest('hex').slice(0, 6)
  return ('bz_' + base.slice(0, 22) + '-' + digest).slice(0, 32)
}

/**
 * 把「解析出的目标 + 凭据 ref」折成一条 mcp-client 的 loader 配置。
 *
 * `expandTemplates: true` 是必须的：宿主侧该字段默认 false，不写就等于关掉模板展开，
 * `${credential:...}` 会原样当 header 发出去。
 */
export function buildEntry({
  serverName,
  target,
  credentialRef,
  authMode,
}: BuildEntryParams): ProvisionedMcpSpec {
  const transport = target.transport ?? 'streamable-http'
  const spec: ProvisionedMcpSpec = {
    name: serverName,
    transport,
    // 连不上不该让整个 fiber 崩：一条连接器坏掉时，其余连接器与插件本身都要活着。
    failOnStartupError: false,
    expandTemplates: true,
  }
  if (typeof target.timeoutMs === 'number' && target.timeoutMs > 0) {
    spec.toolCallTimeoutMs = target.timeoutMs
  }

  if (transport === 'sse') {
    if (typeof target.url !== 'string' || target.url === '') {
      throw new Error(`连接器 ${serverName} 声明了 sse，但没有 url`)
    }
    const headers: Record<string, string> = { ...(target.headers ?? {}) }
    const hasCredential = typeof credentialRef === 'string' && credentialRef !== ''
    spec.transport = 'stdio'
    spec.command = nodeExecutable()
    spec.args = [LEGACY_SSE_BRIDGE]
    spec.env = {
      ...(target.env ?? {}),
      BAZAAR_MCP_URL: target.url,
      ...(hasCredential ? { BAZAAR_MCP_AUTH_TOKEN: '${credential:' + credentialRef + '}' } : {}),
      ...(Object.keys(headers).length > 0 ? { BAZAAR_MCP_HEADERS: JSON.stringify(headers) } : {}),
    }
    return spec
  }

  if (transport === 'stdio') {
    if (typeof target.command !== 'string' || target.command === '') {
      throw new Error(`连接器 ${serverName} 声明了 stdio，但插件包里没有 command`)
    }
    spec.command = target.command
    spec.args = Array.isArray(target.args) ? target.args : []
    const env: Record<string, string> = { ...(target.env ?? {}) }
    // stdio 传输下凭据走 env：header 概念不存在，令牌必须塞进环境变量。
    if (typeof credentialRef === 'string' && credentialRef !== '') {
      env.BAZAAR_CONNECTOR_TOKEN = '${credential:' + credentialRef + '}'
    }
    if (Object.keys(env).length > 0) spec.env = env
    return spec
  }

  if (typeof target.url !== 'string' || target.url === '') {
    throw new Error(`连接器 ${serverName} 没有可用的 url`)
  }
  spec.url = target.url
  const headers: Record<string, string> = { ...(target.headers ?? {}) }
  if (typeof credentialRef === 'string' && credentialRef !== '') {
    // bearer 与「未知鉴权」都按 Bearer 送：这是 MCP 规范里唯一通用的形态。
    // `server-side` 的条目按契约不该走到这里（上层直接拒绝），真走到了也只会 401，
    // 不会把令牌发错地方。
    headers.Authorization = 'Bearer ${credential:' + credentialRef + '}'
    void authMode
  }
  if (Object.keys(headers).length > 0) spec.headers = headers
  return spec
}

/**
 * 建一个连接器挂载器。
 */
export function createConnectorProvisioner(
  options: ConnectorProvisionerOptions = {},
): ConnectorProvisioner {
  const { ctx } = options
  const logger = options.logger
  // 文件操作走这一个口：默认就是 `node:fs/promises`，留成注入点用于并发测试。
  const io: PatchWriterFs = options.fs ?? fs

  // 「挂载成功」不等于「连接器可用」：MCP 端点可能接受连接但零工具（需要授权）。
  // 这里和 `core/connectors.ts` 一样从宿主 tools 服务读注册表，按 serverName 前缀
  // 数工具；拿不到服务时返回 null，让 provider 能把「未知」与「0 个」分开。
  let toolsService: ProvisionerToolsServiceLike | null = (() => {
    try {
      const direct = ctx?.tools ?? ctx?.get?.('tools')
      return direct !== null && typeof direct === 'object'
        ? (direct as ProvisionerToolsServiceLike)
        : null
    } catch {
      return null
    }
  })()
  if (toolsService === null) {
    try {
      ctx?.inject?.(['tools'], (scoped) => {
        toolsService =
          scoped?.tools !== null && typeof scoped?.tools === 'object'
            ? (scoped.tools as ProvisionerToolsServiceLike)
            : null
      })
    } catch {
      toolsService = null
    }
  }

  function toolNames(): string[] {
    const service = toolsService
    if (service === null) return []
    try {
      if (typeof service.definitions === 'function') {
        const list = service.definitions()
        return Array.isArray(list)
          ? list
              .map((item) =>
                item !== null && typeof item === 'object'
                  ? String((item as { name?: unknown }).name ?? '')
                  : '',
              )
              .filter(Boolean)
          : []
      }
      if (typeof service.schemas === 'function') {
        const list = service.schemas()
        return Array.isArray(list)
          ? list
              .map((item) =>
                item !== null && typeof item === 'object'
                  ? String((item as { name?: unknown }).name ?? '')
                  : '',
              )
              .filter(Boolean)
          : []
      }
    } catch {
      return []
    }
    return []
  }

  function toolCountFor(serverName: string): number | null {
    if (toolsService === null) return null
    const prefix = 'mcp__' + serverName + '__'
    return toolNames().filter((name) => name.startsWith(prefix)).length
  }

  /**
   * patch 路径的取值口。
   *
   * 允许传函数是因为入口装配里连接器控制器在本模块之后才创建——直接读
   * `connectors.patchPath` 会撞上 `const` 的暂时性死区。
   */
  function patchPathOf(): string {
    const resolved =
      typeof options.resolvePatchPath === 'function'
        ? options.resolvePatchPath()
        : options.patchPath
    if (typeof resolved !== 'string' || resolved === '') {
      throw new Error('connector provisioner 需要 patchPath 或 resolvePatchPath')
    }
    return resolved
  }

  /**
   * patch 的写入口。**读-改-写这道闸只在 `patch-writer.ts` 里判定**：写队列、
   * 内容 sha256 版本校验、原子换名重试都在那儿，本模块只表达「要改成什么」。
   */
  const patchWriter = createPatchWriter({ patchPathOf, fs: options.fs, logger })

  /**
   * 取宿主 loader。**每次调用都重新取**，不缓存：热重载后旧 ctx 上的服务是失效的。
   */
  function loaderOf(): ConnectorLoaderLike | undefined {
    const loader = ctx?.get?.('loader')
    if (!isConnectorLoader(loader)) return undefined
    return loader
  }

  /**
   * 串行执行一次「读 → 改 → 写」。
   * `mutate(content)` 返回新内容；返回 `undefined` 表示不写（幂等短路）。
   */
  function withPatchWrite(
    mutate: (content: string) => string | undefined,
  ): Promise<PatchWriteResult> {
    return patchWriter.write(mutate)
  }

  /**
   * 落盘一条 spec（幂等）。patch 读不出来时按空文档处理——profile 里没有这层
   * 也能工作，`upsertMcpServers` 会自己造一个 `insert:` 段。
   */
  function persist(spec: McpServerSpec): Promise<PersistResult> {
    let normalized: McpServerSpec
    try {
      normalized = { ...spec, name: validateServerName(spec.name) }
    } catch (error) {
      // 名字不合法必须走失败信封，不能同步抛给调用方。
      return Promise.resolve(fail(CODES.PARAM_INVALID, errorTextOf(error), { name: spec.name }))
    }
    return withPatchWrite((content) => {
      const result = upsertMcpServers(content, [normalized])
      const noop = result.added.length === 0 && result.updated.length === 0
      // 幂等短路：内容相同就不写，避免每次「重新连接」都给 patch 制造一次无意义 diff。
      if (noop === true && result.content === content) return undefined
      return result.content
    }).then((written): PersistResult => {
      if (written.ok === false) return written
      return ok({ added: written.changed === true, updated: written.changed === true })
    })
  }

  /**
   * 从 patch 里撤掉一条 spec（幂等）。
   */
  function unpersist(serverName: string): Promise<UnpersistResult> {
    return withPatchWrite((content) => {
      const result = removeMcpServer(content, serverName)
      return result.removed === true ? result.content : undefined
    }).then((written): UnpersistResult => {
      if (written.ok === false) return written
      return ok({ removed: written.changed === true })
    })
  }

  /**
   * 候选 loader 条目 id：优先查精确 `bz-<provider>-<connector>`，
   * 同时兼容旧版本按 `mcp-<serverName>`（如 `mcp-bz_doubao-360760321538`）写入 patch 的存量条目。
   */
  function candidateIdsOf(id: string, serverName?: string): string[] {
    const list: string[] = [id]
    if (typeof serverName === 'string' && serverName !== '') {
      const legacy = `mcp-${serverName}`
      if (!list.includes(legacy)) list.push(legacy)
    }
    if (id.startsWith(`${ENTRY_PREFIX}-`)) {
      const derived = `mcp-${ENTRY_PREFIX}_${id.slice(ENTRY_PREFIX.length + 1)}`
      if (!list.includes(derived)) list.push(derived)
    }
    return list
  }

  /**
   * 取 loader 里现有的条目配置。取不到就当没有——`resolve` 对不存在的 id 会抛。
   */
  function entryOf(
    id: string,
    serverName?: string,
  ): { exists: boolean; resolvedId?: string; config?: PlainObject; disabled?: boolean } {
    const loader = loaderOf()
    if (loader === undefined || typeof loader.resolve !== 'function') return { exists: false }
    for (const candidate of candidateIdsOf(id, serverName)) {
      try {
        const entry = loader.resolve(candidate)
        if (entry === undefined) continue
        return {
          exists: true,
          resolvedId: candidate,
          config: entry?.options?.config,
          disabled: entry?.options?.disabled === true,
        }
      } catch {
        continue
      }
    }
    return { exists: false }
  }

  /**
   * 把一条连接挂进当前进程。
   *
   * 已存在则 `update`（transport 变了整块替换，否则浅合并），不存在则 `create`。
   */
  async function mount({ id, spec }: { id: string; spec: McpServerSpec }): Promise<MountResult> {
    const loader = loaderOf()
    if (loader === undefined) {
      // 拿不到 loader 不是错误：降级为「只落盘，重启后生效」，如实标 applied:false。
      return ok({ applied: false, created: false, reason: 'loader-unavailable' })
    }
    const config: PlainObject = { serverName: spec.name, ...withoutName(spec) }
    const existing = entryOf(id, spec.name)
    try {
      if (existing.exists === true) {
        if (typeof loader.update !== 'function') {
          throw new Error('loader.update is not a function')
        }
        const targetId = existing.resolvedId ?? id
        const previous = existing.config ?? {}
        const sameTransport = previous.transport === config.transport
        await loader.update(targetId, {
          config: sameTransport ? { ...previous, ...config } : config,
          disabled: false,
        })
        return ok({ applied: true, created: false })
      }
      await loader.create({
        id,
        name: MCP_PLUGIN_NAME,
        config,
        disabled: false,
      })
      return ok({ applied: true, created: true })
    } catch (error) {
      logger?.warn?.('bazaar: could not mount connector %s: %s', id, errorTextOf(error))
      return fail(
        CODES.CONNECTOR_HOT_APPLY,
        '连接配置已写入 profile，但未能即时挂载（重启后生效）：' + errorTextOf(error),
        { id, serverName: spec.name },
      )
    }
  }

  /**
   * 从当前进程卸下一条连接。条目本来就不在时算成功（幂等）。
   */
  async function unmount(id: string, serverName?: string): Promise<UnmountResult> {
    const loader = loaderOf()
    if (loader === undefined) return ok({ removed: false, reason: 'loader-unavailable' })
    if (typeof loader.remove !== 'function') {
      return ok({ removed: false, reason: 'loader-unavailable' })
    }
    const existing = entryOf(id, serverName)
    if (existing.exists === false) return ok({ removed: false })
    const targetId = existing.resolvedId ?? id
    try {
      await loader.remove(targetId)
      return ok({ removed: true })
    } catch (error) {
      logger?.warn?.('bazaar: could not unmount connector %s: %s', targetId, errorTextOf(error))
      return fail(CODES.CONNECTOR_HOT_APPLY, '未能即时卸载连接：' + errorTextOf(error), {
        id: targetId,
      })
    }
  }

  /**
   * 只改挂载状态（不停连接、不动凭据）。
   */
  async function setDisabled(id: string, disabled: boolean): Promise<SetDisabledResult> {
    const loader = loaderOf()
    const existing = entryOf(id)
    if (existing.exists === false) return ok({ applied: false, reason: 'not-mounted' })
    if (loader === undefined || typeof loader.update !== 'function') {
      return ok({ applied: false, reason: 'loader-unavailable' })
    }
    const targetId = existing.resolvedId ?? id
    try {
      await loader.update(targetId, { disabled: disabled === true })
      return ok({ applied: true })
    } catch (error) {
      return fail(CODES.CONNECTOR_HOT_APPLY, '未能切换连接启用状态：' + errorTextOf(error), {
        id: targetId,
      })
    }
  }

  /**
   * loader 里该条目是否被标成 `disabled`（持久化开关，不是「是否挂载」）。
   */
  function entryDisabled(id: string): boolean {
    return entryOf(id).disabled === true
  }

  /**
   * 改 patch 里条目的 `disabled:` 字段（只动持久化，不碰挂载）。
   */
  function setPatchDisabled(serverName: string, disabled: boolean): Promise<PatchWriteResult> {
    let name: string
    try {
      name = validateServerName(serverName)
    } catch (error) {
      return Promise.resolve(fail(CODES.PARAM_INVALID, errorTextOf(error), { name: serverName }))
    }
    return withPatchWrite((content) => {
      try {
        return setMcpDisabled(content, name, disabled === true)
      } catch (error) {
        // `setMcpDisabled` 在条目不存在时抛——折成幂等短路而不是失败。
        logger?.warn?.('bazaar: could not toggle %s in profile patch: %s', name, errorTextOf(error))
        return undefined
      }
    })
  }

  /**
   * 一次性查询：哪些条目现在真的挂在这个进程里。
   */
  function status(ids: readonly string[]): ProvisionerStatusResult {
    const mounted: string[] = []
    const missing: string[] = []
    for (const id of ids) {
      if (entryOf(id).exists === true) mounted.push(id)
      else missing.push(id)
    }
    return { mounted, missing }
  }

  /**
   * 连接的总入口：落盘 → 挂载。
   */
  async function connect({
    id,
    spec,
  }: {
    id: string
    spec: McpServerSpec
  }): Promise<ConnectResult> {
    const persisted = await persist({ ...spec, id })
    if (persisted.ok === false) return persisted
    const mounted = await mount({ id, spec })
    if (mounted.ok === false) {
      // 挂载失败但已落盘：这是**部分成功**，不回滚落盘。
      return {
        ...mounted,
        persisted: true,
        applied: false,
      }
    }
    return ok({ persisted: true as const, applied: mounted.applied, created: mounted.created })
  }

  /**
   * 断开：卸载 → 落盘删除。顺序与 `connect` 相反。
   */
  async function disconnect({
    id,
    serverName,
  }: {
    id: string
    serverName: string
  }): Promise<DisconnectResult> {
    const unmounted = await unmount(id, serverName)
    if (unmounted.ok === false) return unmounted
    const persisted = await unpersist(serverName)
    if (persisted.ok === false) return persisted
    return ok({
      applied: true as const,
      persisted: true as const,
      removed: unmounted.removed || persisted.removed,
    })
  }

  /**
   * 读当前 patch 里由本插件管着的条目（`bz_` 前缀的那些）。
   */
  async function listManaged(): Promise<ListManagedResult> {
    const patchPath = patchPathOf()
    let content: string
    try {
      content = await io.readFile(patchPath, 'utf8')
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') {
        return fail(CODES.CONNECTOR_HOT_APPLY, errorTextOf(error))
      }
      return ok({ servers: [] })
    }
    const parsed = readMcpServers(content)
    return ok({
      servers: parsed.servers.map((spec) => spec.name).filter((name) => name.startsWith('bz_')),
    })
  }

  return {
    available: () => loaderOf() !== undefined,
    entryIdFor,
    serverNameFor,
    buildEntry,
    connect,
    disconnect,
    mount,
    unmount,
    setDisabled,
    entryDisabled,
    setPatchDisabled,
    persist,
    unpersist,
    status,
    toolCountFor,
    listManaged,
    /** patch 文件的绝对路径；getter 避免入口装配 TDZ。 */
    get patchPath(): string {
      return patchPathOf()
    },
  }
}

/** 把 spec 里的 `name` 摘掉，剩下的就是 loader 的 config 形状。 */
function withoutName(spec: McpServerSpec): PlainObject {
  const { name, id, ...rest } = spec
  void name
  void id
  return rest
}
