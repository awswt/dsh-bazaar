/**
 * 连接器的挂载通道（`docs/connector-market.md` §6）。
 *
 * 「点连接 → 当场生效」只有一条路可走：`ctx.loader` 的 `create/update/remove`。
 * 写 profile 的 `cordis.patch.yml` 靠 HMR 自动 recompose 这条更漂亮的路，实测走不通
 * ——2026-11-29 用一条 stdio 探针往 patch 里追加条目、等 15 秒，宿主没有任何反应
 * （`docs/connector-market.md` §6.1 记了这次负结果与三种可疑原因）。所以是双写：
 *
 *   1. `ctx.loader`：立刻挂载 / 卸载，**当前进程内即时生效**；
 *   2. `cordis.patch.yml`：落盘持久化，重启后仍在。
 *
 * 两者的顺序是刻意的：**先落盘，再挂载**。反过来的话，挂载成功而落盘失败会得到
 * 一个「本进程可用、重启即消失」的幽灵连接——用户以为连上了，明天开机就没了。
 * 先落盘失败则一步不动，错误是干净的。
 *
 * 为什么加载项里只放 `${credential:REF}` 模板、不放明文：见 `connector-credentials.js`。
 *
 * 并发：`cordis.patch.yml` 是全 profile 共享的一份文档，`dsh-mcp-connector`、
 * `dsh-market` 等插件都在往里写。读-改-写必须串行 + 版本校验，否则两次并发连接
 * 会互相覆盖掉对方刚加的条目（`writePatch` 以前是无锁 tmp+rename，P1 补上了这道闸）。
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { CODES, fail, ok } from './provider/errors.js'
import { renameWithRetry } from './util.js'
import {
  MCP_PLUGIN_NAME,
  readMcpServers,
  removeMcpServer,
  upsertMcpServers,
  validateServerName,
} from './mcp-patch.js'

/**
 * 本插件写入的 loader 条目 id 前缀。
 *
 * 与 `dsh-mcp-connector` 的 `mcp-<key>` 刻意不同：两个插件都可能往同一个 profile 写
 * MCP 条目，id 撞上时 `loader.create` 会抛「已存在」，而报错信息里不会说清是谁的。
 * `bz-` 前缀让「这条是谁写的」一看就知道，卸载时也只清自己的。
 */
export const ENTRY_PREFIX = 'bz'

/**
 * patch 文件被别家改过时的错误文案。点名文件与「重新连接一次」这个动作，
 * 而不是让人对着一个 hash 发呆。
 */
function staleError(target) {
  return `profile patch changed since it was read: ${target}`
}

/**
 * 条目 id：`bz-<provider>-<connector>`，非法字符归成连字符并压到 32 位内
 * （宿主 `SERVER_NAME_PATTERN` 与 loader id 都吃不下更花的东西）。
 * @param {string} providerId provider 标识。
 * @param {string} connectorId 连接器标识。
 * @returns {string}
 */
export function entryIdFor(providerId, connectorId) {
  const slug = (value) =>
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
 * @param {string} providerId provider 标识。
 * @param {string} connectorId 连接器标识。
 * @param {string} [preferred] 插件包里声明的 serverName（可能已存在别人在用）。
 * @returns {string}
 */
export function serverNameFor(providerId, connectorId, preferred) {
  const clean = (value) =>
    String(value ?? '')
      .replace(/[^A-Za-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
  const candidate = clean(preferred)
  // 插件包里的 serverName 已经很短时优先沿用它：它常常带业务含义
  // （`tdx-finance`、`canva-mcp`），换掉会让人对不上上游文档。
  // 超长的走 slug 分支——直接截断会把两个不同连接器截成同一个名字。
  if (candidate !== '' && candidate.length <= 29) return 'bz_' + candidate
  const slug = clean(`${providerId}-${connectorId}`)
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
 * @param {object} params
 * @param {string} params.serverName 已校验的 serverName。
 * @param {object} params.target `resolveConnectorTarget` 的结果（含 url/transport/timeout）。
 * @param {string|null} params.credentialRef 令牌 ref；`null` 表示该连接器不需要令牌。
 * @param {string} params.authMode `oauth2-pkce` / `token` / `server-side` / `none`。
 * @returns {object} 可交给 `normalizeSpec` 的 spec。
 */
export function buildEntry({ serverName, target, credentialRef, authMode }) {
  const transport = target.transport ?? 'streamable-http'
  const spec = { name: serverName, transport }
  if (typeof target.timeoutMs === 'number' && target.timeoutMs > 0) {
    spec.toolCallTimeoutMs = target.timeoutMs
  }
  // 连不上不该让整个 fiber 崩：一条连接器坏掉时，其余连接器与插件本身都要活着。
  spec.failOnStartupError = false
  spec.expandTemplates = true

  if (transport === 'stdio') {
    if (typeof target.command !== 'string' || target.command === '') {
      throw new Error(`连接器 ${serverName} 声明了 stdio，但插件包里没有 command`)
    }
    spec.command = target.command
    spec.args = Array.isArray(target.args) ? target.args : []
    const env = { ...(target.env ?? {}) }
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
  const headers = { ...(target.headers ?? {}) }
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
 *
 * @param {object} options
 * @param {object|undefined} options.ctx 宿主 ctx（用于 `ctx.get('loader')`）。
 * @param {string} options.patchPath profile 的 `cordis.patch.yml` 绝对路径。
 * @param {object} [options.logger] 宿主 logger。
 * @returns {object} 窄接口。
 */
export function createConnectorProvisioner(options = {}) {
  const { ctx } = options
  const logger = options.logger
  // 文件操作走这一个口：默认就是 `node:fs/promises`。留成注入点是为了让用例能
  // 在「第一次读」与「落盘前第二次读」之间插一次外部写——那是版本校验唯一
  // 真正起作用的时刻，而在真实磁盘上复现这个窗口只能靠 sleep 赌运气。
  const io = options.fs ?? fs

  /**
   * patch 路径的取值口。
   *
   * 允许传函数是因为 `lib/index.js` 里连接器控制器在本模块之后才创建——直接读
   * `connectors.patchPath` 会撞上 `const` 的暂时性死区，而 `apply()` 是同步执行的，
   * 那一抛等于插件不加载。
   * @returns {string}
   */
  function patchPathOf() {
    const resolved =
      typeof options.resolvePatchPath === 'function'
        ? options.resolvePatchPath()
        : options.patchPath
    if (typeof resolved !== 'string' || resolved === '') {
      throw new Error('connector provisioner 需要 patchPath 或 resolvePatchPath')
    }
    return resolved
  }

  /** 每进程一条写队列：`cordis.patch.yml` 只有一个，读写必须串行。 */
  let writeQueue = Promise.resolve()

  /**
   * 取宿主 loader。**每次调用都重新取**，不缓存：热重载后旧 ctx 上的服务是失效的
   * （`connectors.js` 的 `reapply` 注释记过同一类坑）。
   * @returns {object|undefined}
   */
  function loaderOf() {
    const loader = ctx?.get?.('loader')
    if (loader === undefined || loader === null) return undefined
    if (typeof loader.create !== 'function' || typeof loader.remove !== 'function') {
      return undefined
    }
    return loader
  }

  /**
   * 串行执行一次「读 → 改 → 写」。`mutate(content)` 返回新内容；
   * 返回 `undefined` 表示不写（幂等短路）。
   *
   * 版本校验用的是**内容 sha256**，不是 mtime：同一个文件在同一毫秒内被改两次时
   * mtime 可能不变，而内容一定变。
   * @param {(content: string) => string|undefined} mutate
   * @returns {Promise<{ok: boolean, changed: boolean, code?: string, message?: string}>}
   */
  function withPatchWrite(mutate) {
    const task = writeQueue.then(async () => {
      const patchPath = patchPathOf()
      // 整段只有一个出口：任何裸异常都必须折成失败信封。`connect()` 的调用方
      // （面板路由、agent 工具）按 `ok === false` 分支，不会去 catch —— 一个
      // ENOENT 穿出去就是 500，而它本来只是一句「这次没写成」。
      try {
        let before = null
        try {
          before = await io.readFile(patchPath, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        const current = before ?? ''
        const version = createHash('sha256').update(current).digest('hex')
        const next = mutate(current)
        if (next === undefined) return ok({ changed: false })
        // 落盘前再读一次：自上一次读完到这个时刻，别的插件可能写过。
        let latest = ''
        try {
          latest = await io.readFile(patchPath, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        if (createHash('sha256').update(latest).digest('hex') !== version) {
          return fail(CODES.CONNECTOR_HOT_APPLY, staleError(patchPath), { patchPath })
        }
        await io.mkdir(path.dirname(patchPath), { recursive: true })
        const tmp = `${patchPath}.${process.pid}.tmp`
        await io.writeFile(tmp, next, 'utf8')
        // 换名必须走 `renameWithRetry`：Windows 上 `cordis.patch.yml` 常被别的插件、
        // 编辑器或杀毒扫描持有句柄，裸 `rename` 会抛一次 `EPERM`，而失败点在「原子替换」
        // 这一步——一次 `EPERM` 就等于这次连接白连（AGENTS.md 坑位 #6 记的是同一类事故，
        // 当时是 `lib/bundle.js` 的整树 rename）。注入的 `io.rename` 照样走重试循环，
        // 用例注入的假 rename 不会被绕过。
        await renameWithRetry(tmp, patchPath, {
          rename: typeof io.rename === 'function' ? io.rename : undefined,
        })
        return ok({ changed: true })
      } catch (error) {
        logger?.warn?.('bazaar: could not write %s: %s', patchPath, String(error?.message ?? error))
        return fail(
          CODES.CONNECTOR_HOT_APPLY,
          '写入 profile patch 失败：' + String(error?.message ?? error),
          {
            patchPath,
          },
        )
      }
    })
    // 队列不能因为一次失败就断掉：后面的写还得继续跑。
    writeQueue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  /**
   * 落盘一条 spec（幂等）。patch 读不出来时按空文档处理——profile 里没有这层
   * 也能工作，`upsertMcpServers` 会自己造一个 `insert:` 段。
   * @param {object} spec `normalizeSpec` 能吃的形状。
   * @returns {Promise<{ok: boolean, added: boolean, updated: boolean, code?: string, message?: string}>}
   */
  function persist(spec) {
    let normalized
    try {
      normalized = { ...spec, name: validateServerName(spec.name) }
    } catch (error) {
      // 名字不合法是调用方的问题，但它必须走失败信封：`persist` 的返回类型是
      // `Promise<信封>`，同步抛会让 `await` 变成 throw，调用方那条 `ok === false`
      // 分支永远不会执行，异常一路顶到 HTTP 层。
      return Promise.resolve(
        fail(CODES.PARAM_INVALID, String(error?.message ?? error), { name: spec.name }),
      )
    }
    return withPatchWrite((content) => {
      const result = upsertMcpServers(content, [normalized])
      const noop = result.added.length === 0 && result.updated.length === 0
      // 幂等短路：内容相同就不写，避免每次「重新连接」都给 patch 制造一次无意义 diff。
      if (noop === true && result.content === content) return undefined
      return result.content
    }).then((written) => {
      if (written.ok === false) return written
      return ok({ added: written.changed === true, updated: written.changed === true })
    })
  }

  /**
   * 从 patch 里撤掉一条 spec（幂等）。
   * @param {string} serverName 已校验的 serverName。
   * @returns {Promise<{ok: boolean, removed: boolean, code?: string, message?: string}>}
   */
  function unpersist(serverName) {
    return withPatchWrite((content) => {
      const result = removeMcpServer(content, serverName)
      return result.removed === true ? result.content : undefined
    }).then((written) => {
      if (written.ok === false) return written
      return ok({ removed: written.changed === true })
    })
  }

  /**
   * 取 loader 里现有的条目配置。取不到就当没有——`resolve` 对不存在的 id 会抛。
   * @param {string} id loader 条目 id。
   * @returns {{exists: boolean, config?: object, disabled?: boolean}}
   */
  function entryOf(id) {
    const loader = loaderOf()
    if (loader === undefined) return { exists: false }
    try {
      const entry = loader.resolve(id)
      return {
        exists: true,
        config: entry?.options?.config,
        disabled: entry?.options?.disabled === true,
      }
    } catch {
      return { exists: false }
    }
  }

  /**
   * 把一条连接挂进当前进程。
   *
   * 已存在则 `update`（transport 变了整块替换，否则浅合并——与 `dsh-mcp-connector`
   * 的 `provision` 同策略），不存在则 `create`。
   * @param {object} params
   * @param {string} params.id loader 条目 id（`entryIdFor` 的产物）。
   * @param {object} params.spec `normalizeSpec` 之后的 spec。
   * @returns {Promise<{ok: boolean, applied: boolean, created: boolean, code?: string, message?: string}>}
   */
  async function mount({ id, spec }) {
    const loader = loaderOf()
    if (loader === undefined) {
      // 拿不到 loader 不是错误：`lib/index.js` 对它是可选依赖，隔离 profile 或
      // 宿主版本变化时可能没有。此时降级为「只落盘，重启后生效」，并如实标 applied:false。
      return ok({ applied: false, created: false, reason: 'loader-unavailable' })
    }
    const config = { serverName: spec.name, ...withoutName(spec) }
    const existing = entryOf(id)
    try {
      if (existing.exists === true) {
        const previous = existing.config ?? {}
        const sameTransport = previous.transport === config.transport
        await loader.update(id, {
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
      logger?.warn?.(
        'bazaar: could not mount connector %s: %s',
        id,
        String(error?.message ?? error),
      )
      return fail(
        CODES.CONNECTOR_HOT_APPLY,
        '连接配置已写入 profile，但未能即时挂载（重启后生效）：' + String(error?.message ?? error),
        { id, serverName: spec.name },
      )
    }
  }

  /**
   * 从当前进程卸下一条连接。条目本来就不在时算成功（幂等）。
   * @param {string} id loader 条目 id。
   * @returns {Promise<{ok: boolean, removed: boolean, code?: string, message?: string}>}
   */
  async function unmount(id) {
    const loader = loaderOf()
    if (loader === undefined) return ok({ removed: false, reason: 'loader-unavailable' })
    if (typeof loader.remove !== 'function')
      return ok({ removed: false, reason: 'loader-unavailable' })
    if (entryOf(id).exists === false) return ok({ removed: false })
    try {
      await loader.remove(id)
      return ok({ removed: true })
    } catch (error) {
      logger?.warn?.(
        'bazaar: could not unmount connector %s: %s',
        id,
        String(error?.message ?? error),
      )
      return fail(
        CODES.CONNECTOR_HOT_APPLY,
        '未能即时卸载连接：' + String(error?.message ?? error),
        {
          id,
        },
      )
    }
  }

  /**
   * 只改挂载状态（不停连接、不动凭据）。停用走这里：条目留在 patch 里，
   * 重启后仍是停用，与「移除但保留全局配置」的语义一致。
   * @param {string} id loader 条目 id。
   * @param {boolean} disabled 是否停用。
   * @returns {Promise<{ok: boolean, applied: boolean}>}
   */
  async function setDisabled(id, disabled) {
    const loader = loaderOf()
    const existing = entryOf(id)
    if (existing.exists === false) return ok({ applied: false, reason: 'not-mounted' })
    if (loader === undefined || typeof loader.update !== 'function') {
      return ok({ applied: false, reason: 'loader-unavailable' })
    }
    try {
      await loader.update(id, { disabled: disabled === true })
      return ok({ applied: true })
    } catch (error) {
      return fail(
        CODES.CONNECTOR_HOT_APPLY,
        '未能切换连接启用状态：' + String(error?.message ?? error),
        {
          id,
        },
      )
    }
  }

  /**
   * 一次性查询：哪些条目现在真的挂在这个进程里。
   *
   * 面板靠它区分「配置写好了但还没挂上」与「已经生效」，这比只看 patch 文件诚实。
   * @param {string[]} ids 候选条目 id。
   * @returns {{mounted: string[], missing: string[]}}
   */
  function status(ids) {
    const mounted = []
    const missing = []
    for (const id of ids) {
      if (entryOf(id).exists === true) mounted.push(id)
      else missing.push(id)
    }
    return { mounted, missing }
  }

  /**
   * 连接的总入口：落盘 → 挂载。
   * @param {object} params
   * @param {string} params.id loader 条目 id。
   * @param {object} params.spec 待写入的 spec。
   * @returns {Promise<object>} 带 `applied` / `persisted` 的结果。
   */
  async function connect({ id, spec }) {
    const persisted = await persist(spec)
    if (persisted.ok === false) return persisted
    const mounted = await mount({ id, spec })
    if (mounted.ok === false) {
      // 挂载失败但已落盘：这是**部分成功**，不是失败。回滚落盘反而更糟——
      // 用户重启一次本可以生效，回滚后连这个机会都没了。
      return {
        ...mounted,
        persisted: true,
        applied: false,
      }
    }
    return ok({ persisted: true, applied: mounted.applied, created: mounted.created })
  }

  /**
   * 断开：卸载 → 落盘删除。顺序与 `connect` 相反，理由对称：
   * 先卸载是本进程立刻不可用，落盘失败时最多留下一条「重启后又出现」的条目，
   * 而不会出现「本该断开却仍在跑」。
   * @param {object} params
   * @param {string} params.id loader 条目 id。
   * @param {string} params.serverName 已校验的 serverName。
   * @returns {Promise<object>}
   */
  async function disconnect({ id, serverName }) {
    const unmounted = await unmount(id)
    if (unmounted.ok === false) return unmounted
    const persisted = await unpersist(serverName)
    if (persisted.ok === false) return persisted
    return ok({ applied: true, persisted: true, removed: unmounted.removed || persisted.removed })
  }

  /**
   * 读当前 patch 里由本插件管着的条目（`bz-` 前缀的那些）。
   * 面板要能在「本库授权记录丢了」时如实报出「配置还在」。
   * @returns {Promise<{ok: boolean, servers: string[], content?: string}>}
   */
  async function listManaged() {
    const patchPath = patchPathOf()
    let content
    try {
      content = await io.readFile(patchPath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT')
        return fail(CODES.CONNECTOR_HOT_APPLY, String(error?.message ?? error))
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
    persist,
    unpersist,
    status,
    listManaged,
    /** patch 文件的绝对路径；也是 getter，理由同 `listManaged`。 */
    get patchPath() {
      return patchPathOf()
    },
  }
}

/** 把 spec 里的 `name` 摘掉，剩下的就是 loader 的 config 形状。 */
function withoutName(spec) {
  const { name, ...rest } = spec
  void name
  return rest
}
