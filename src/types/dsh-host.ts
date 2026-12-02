/**
 * DeepSeek Harness（DSH）宿主运行期的最小结构化类型定义。
 *
 * 纪律：
 * - 零运行期 import `@deepseek-ai/*`，也不将其写入 package.json dependencies；
 * - 所有消费方通过 `import type` 引入本文件，经 verbatimModuleSyntax 保证编译后完全擦除。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Disposer, FetchLike, LoggerLike, PlainObject } from './common.js'

export interface HttpRequestLike {
  method?: string
  url?: string
  headers: Record<string, string | string[] | undefined>
  on: (event: string, listener: (...args: unknown[]) => void) => unknown
  destroy?: () => unknown
  [Symbol.asyncIterator]?: () => AsyncIterableIterator<Buffer | string>
}

export interface HttpResponseLike {
  statusCode?: number
  headersSent?: boolean
  writableEnded?: boolean
  writeHead: (
    statusCode: number,
    headers?: Record<string, string | number | readonly string[]>,
  ) => unknown
  setHeader?: (name: string, value: string | number | readonly string[]) => unknown
  end: (chunk?: string | Buffer | Uint8Array) => unknown
}

export type HttpHandler = (
  request: IncomingMessage | HttpRequestLike,
  response: ServerResponse | HttpResponseLike,
) => void | Promise<void>

export interface WebServerRoute {
  kind?: 'exact' | 'prefix'
  path: string
  handler: HttpHandler
}

export interface WebServerService {
  register: (route: WebServerRoute) => Disposer | void
  routes?: Map<string, unknown> | Record<string, unknown>
  exactRoutes?: Map<string, unknown>
  prefixRoutes?: Map<string, unknown>
  address?: () => { port?: number; host?: string } | string | null
  port?: number
  origin?: string
}

export interface CredentialRecord {
  name?: string
  value?: string
  secret?: string
  type?: string
  description?: string
  metadata?: PlainObject
  [key: string]: unknown
}

export interface CredentialsService {
  get?: (
    name: string,
  ) => Promise<string | CredentialRecord | undefined> | string | CredentialRecord | undefined
  resolve?: (name: string) => Promise<string | undefined> | string | undefined
  has?: (name: string) => Promise<boolean> | boolean
  list?: () => Promise<Array<string | CredentialRecord>> | Array<string | CredentialRecord>
  set?: (name: string, value: string, options?: PlainObject) => Promise<void> | void
  delete?: (name: string) => Promise<boolean | void> | boolean | void
  remove?: (name: string) => Promise<boolean | void> | boolean | void
  modifyRecord?: (
    name: string,
    updater: (
      current: CredentialRecord | undefined,
    ) => CredentialRecord | undefined | null | Promise<CredentialRecord | undefined | null>,
  ) => Promise<unknown>
}

export interface LoaderService {
  load?: (config: PlainObject) => Promise<unknown> | unknown
  unload?: (id: string) => Promise<unknown> | unknown
  reload?: (id?: string) => Promise<unknown> | unknown
  has?: (id: string) => boolean
  list?: () => unknown[]
  entries?: () => Iterable<[string, unknown]>
  patchFile?: string
  configFile?: string
  getPatchPath?: () => string
}

export interface ToolInfoLike {
  name: string
  plugin?: string
  source?: string
  metadata?: PlainObject
  [key: string]: unknown
}

export interface ToolsService {
  register: (tool: PlainObject) => Disposer | void
  list?: () => ToolInfoLike[]
  get?: (name: string) => ToolInfoLike | undefined
  restrict?: (options: { deny?: string[]; allow?: string[] }) => Disposer | void
  filter?: (predicate: (tool: ToolInfoLike) => boolean) => Disposer | void
}

export interface SystemPromptService {
  section?: (section: PlainObject) => Disposer | void
  register?: (section: PlainObject | ((...args: unknown[]) => unknown)) => Disposer | void
  add?: (section: PlainObject) => Disposer | void
  provide?: (section: PlainObject) => Disposer | void
}

export interface SkillsService {
  list?: (options?: { cwd?: string; scope?: undefined }) => unknown
  register?: (skill: PlainObject) => Disposer | void
  registerProvider?: (factory: unknown) => unknown
  restrict?: (options: PlainObject) => Disposer | void
  filter?: (predicate: (skill: PlainObject) => boolean) => Disposer | void
  addDir?: (dir: string) => Disposer | void
  [key: string]: unknown
}

export interface CommandsService {
  register: (command: PlainObject) => Disposer | void
}

export interface AgentLike {
  id?: string
  sessionId?: string
  session?: { id?: string; cwd?: string; workspace?: string; header?: { cwd?: string } }
  cwd?: string
  workspace?: string
  ctx?: HostContext
  tools?: ToolsService
  disposed?: boolean
  [key: string]: unknown
}

export interface AgentsService {
  list?: () => AgentLike[]
  get?: (id: string) => AgentLike | undefined
  all?: () => Iterable<AgentLike>
}

export interface HostContext {
  logger?: LoggerLike
  tools?: ToolsService
  agents?: AgentsService
  systemPrompt?: SystemPromptService
  skills?: SkillsService
  commands?: CommandsService
  webServer?: WebServerService
  credentials?: CredentialsService
  loader?: LoaderService
  bazaar?: unknown
  inject?: (
    deps: readonly string[],
    callback: (scoped: HostContext) => void | Disposer,
  ) => Disposer | void
  get?: <T = unknown>(name: string) => T | undefined
  provide?: (name: string, service: unknown) => void
  plugin?: (
    plugin: unknown,
    config?: unknown,
  ) =>
    | Promise<{ dispose?: () => Promise<void> | void }>
    | { dispose?: () => Promise<void> | void }
    | Disposer
    | void
  effect?: (callback: () => Disposer | void, label?: string) => Disposer | void
  on?: (event: string, listener: (...args: unknown[]) => void) => Disposer | void
  once?: (event: string, listener: (...args: unknown[]) => void) => Disposer | void
  emit?: (event: string, ...args: unknown[]) => void
  dispose?: () => void
  [key: string]: unknown
}

export interface BazaarPluginConfig {
  enabled?: boolean
  marketMode?: string
  marketBaseUrl?: string
  manifestPath?: string
  portalBaseUrl?: string
  portalPrefix?: string
  timeoutMs?: number
  retries?: number
  cacheTtlMs?: number
  staleWhileErrorMs?: number
  authMode?: string
  providerId?: string
  defaultProvider?: string
  credentialRef?: string
  headerName?: string
  headerPrefix?: string
  connectorRegion?: string
  allowHosts?: string[]
  allowInsecureLoopback?: boolean
  allowPublicMarketAuth?: boolean
  maxPromptChars?: number
  maxSelectedSkills?: number
  githubClientId?: string
  oauthClients?: Record<string, PlainObject>
  dataDir?: string
  dshHome?: string
  accountsDir?: string
  cacheDir?: string
  localRoots?: string[]
  fetchImpl?: FetchLike
  providers?: Record<string, PlainObject>
  [key: string]: unknown
}
