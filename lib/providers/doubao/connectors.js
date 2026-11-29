/**
 * 豆包连接器域（connectorMarket）。
 *
 * 三条实测结论决定了这里的形状，改之前先读：
 *
 * 1. **市场轴与已装轴是两个接口。** 市场侧是 `store/list_plugin`（`data.plugins = {items,
 *    has_more}`，条目带 `connectors[]`，每个 connector 里 `mcp_config` 是**明文**的
 *    `{endpoint, headers, transport_type}`）；已装侧是 `connector/list_by_user`
 *    （`data.items[]`，条目自带 `connector_id`/`auth_status`/`connect_status`）。两边靠
 *    `connector_id` 关联，所以列表要把市场条目与已装状态做一次 join，不能只看一边。
 *
 * 2. **`mcp_config` 不是必有的。** 161 条真实连接器里 150 条有明文 `mcp_config`、11 条没有
 *    （走豆包侧 OAuth，端点不下发到本机）。所以读 `item.mcp_config.xxx` 之前必须判 undefined，
 *    直接 `.slice()` 会 `TypeError`。没有 `mcp_config` 的一律落 `needs-config`，并在
 *    `lastReason` 里说清「该连接器走豆包侧 OAuth，本机拿不到端点」——静默当成能连是最坏的选择。
 *
 * 3. **授权走豆包自己的 OAuth，但凭据不回本机。** `connector/oauth/authorize_url` 会给出真实
 *    授权链接，可 `redirect_uri` 指向 `api.doubao-dev.com/.../callback/personal/...`——授权码由
 *    豆包侧收走，token 永远不落到本机。所以 `authorize`/`poll`/`cancel` 的语义是「帮用户在豆包
 *    侧完成授权」，成功时一律 `applied:false`（本机没挂载任何东西）。假装 `applied:true` 会让
 *    用户以为会话里多出了工具，实际什么也没有。
 *
 * 4. **`copy-config` 才是能落到本机的那条路。** 挂载 MCP server 要写 `cordis.patch.yml` 并让
 *    loader 热挂，那是编排层 `lib/connector-provision.js` 的职责，provider 按依赖方向不能碰。
 *    所以只有自带明文 `mcp_config.headers` 的连接器（实测 327 条里 27 条）能给出一段可直接粘贴
 *    的配置；其余 `connect`/`disconnect`/`enable`/`disable` 仍显式报
 *    `CONNECTOR_ACTION_UNSUPPORTED`，而不是假装连上。
 */

import fsp from 'node:fs/promises'
import path from 'node:path'

import { CODES, fail, ok } from '../../provider/errors.js'
import { removeFileQuietly } from '../../util.js'

export const PROVIDER_ID = 'doubao'

/** 12 个契约动作。前七个真做，其余显式报不支持（原因见文件头第 3、4 条）。 */
const SUPPORTED_ACTIONS = ['list', 'state', 'copy-config', 'refresh', 'authorize', 'poll', 'cancel']

const UNSUPPORTED_ACTIONS = ['remove', 'connect', 'disconnect', 'enable', 'disable']

const PLUGIN_LIST = '/alice/office/skills/manage/store/list_plugin'
const CONNECTOR_LIST = '/alice/office/skills/manage/connector/list_by_user'
const CONNECTOR_DETAIL = '/alice/office/skills/manage/connector/get_detail'
const OAUTH_AUTHORIZE_URL = '/alice/office/skills/manage/connector/oauth/authorize_url'
const OAUTH_STATUS = '/alice/office/skills/manage/connector/oauth/status'

/** 授权完成后跳回豆包自己的技能市场页，用户不用回来找我们。 */
const OAUTH_RETURN_URL = 'https://www.doubao.com/chat/skills'

const SKILL_TYPE = 5
const UPSTREAM_PAGE_SIZE = 50
const MAX_PAGES = 12
const CACHE_FILE = 'connectors.json'
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000

/** `transport_type` 是数字枚举：1 = streamable-http，2 = SSE。缺省按 streamable-http 处理。 */
const TRANSPORT_BY_TYPE = { 1: 'streamable-http', 2: 'sse' }

/** `auth_type` 是数字枚举，映射到契约允许的字符串域（docs/connector-market.md）。 */
const AUTH_TYPE_BY_CODE = {
  0: 'none',
  1: 'token',
  2: 'oauth',
  3: 'api-key',
  4: 'bearer',
  5: 'server-side',
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function transportOf(mcpConfig) {
  if (mcpConfig === undefined || mcpConfig === null) return ''
  const raw = mcpConfig.transport_type
  if (typeof raw === 'string' && raw !== '') {
    const lowered = raw.toLowerCase()
    if (lowered === 'sse' || lowered === 'streamable-http' || lowered === 'http') return lowered
  }
  return TRANSPORT_BY_TYPE[Number(raw)] ?? 'streamable-http'
}

function authTypeOf(item) {
  const code = Number(item?.auth_type)
  if (Number.isFinite(code) === true && AUTH_TYPE_BY_CODE[code] !== undefined) {
    return AUTH_TYPE_BY_CODE[code]
  }
  const desc = asString(item?.auth_desc).toLowerCase()
  if (desc.includes('oauth')) return 'oauth'
  if (desc.includes('dcr')) return 'oauth'
  return ''
}

/**
 * 把「市场插件条目里的一个 connector」与「已装清单里的同 id 条目」合成一条契约形状的连接器。
 *
 * `installed` 只影响展示用的 `enabled`/`authStatus`，不影响 `state` 的主判定——`state` 只回答
 * 「这台机器上能不能挂起来」，而挂载的前提是有明文端点。
 */
export function describeConnector(connector, context = {}) {
  const id = asString(connector?.connector_id) || asString(connector?.id)
  const installed = context.installed
  const mcpConfig = connector?.mcp_config
  const hasConfig = mcpConfig !== undefined && mcpConfig !== null && typeof mcpConfig === 'object'
  const endpoint = hasConfig ? asString(mcpConfig.endpoint) : ''
  const headers =
    hasConfig && mcpConfig.headers !== null && typeof mcpConfig.headers === 'object'
      ? { ...mcpConfig.headers }
      : {}
  const displayName = asString(connector?.display_name) || asString(connector?.name) || id
  const summary =
    asString(connector?.display_description) ||
    asString(connector?.description) ||
    asString(connector?.summary)

  // Q3 的判定：有明文 mcp_config 才能在本机挂起来，没有就只能是 needs-config。
  const state = hasConfig === true && endpoint !== '' ? 'connectable' : 'needs-config'
  const reason =
    state === 'needs-config'
      ? {
          code: 'needs-config',
          message:
            '该连接器走豆包侧 OAuth 授权，端点不下发到本机：本机拿不到 mcp_config，无法挂载。请在豆包客户端内授权后使用。',
        }
      : null

  return {
    id,
    name: asString(connector?.name) || displayName,
    displayName,
    vendor: asString(context.vendor) || asString(connector?.vendor_name) || 'doubao',
    category: asString(context.pluginName) || asString(connector?.category),
    summary,
    examplesZh: asArray(connector?.examples_zh).filter((value) => typeof value === 'string'),
    authType: authTypeOf(connector),
    serverName: hasConfig ? asString(headers.server_name) : '',
    url: endpoint,
    transport: transportOf(mcpConfig),
    timeoutMs: 0,
    pluginSha256: '',
    pluginSize: 0,
    state,
    toolCount: 0,
    credentialRef: null,
    external: false,
    lastReason: reason,
    // 以下为本 provider 自用字段，视图层不消费；`copy-config` 靠它们拼出可粘贴的片段。
    headers,
    installed: installed === undefined ? null : installed,
    enabled: installed === undefined ? false : installed.enabled === true,
    authStatus: installed === undefined ? null : (installed.auth_status ?? null),
    connectStatus: installed === undefined ? null : (installed.connect_status ?? null),
    pluginId: asString(context.pluginId),
    source: 'doubao',
  }
}

/**
 * 把市场插件条目拍平成「连接器 + 所属插件上下文」的数组。
 * 一个插件（如「飞书企业号」）可带多个 connector，全部展开，插件信息作上下文透传。
 */
function flattenPlugins(plugins) {
  const rows = []
  for (const plugin of asArray(plugins)) {
    const pluginId = asString(plugin?.plugin_id) || asString(plugin?.id)
    const pluginName = asString(plugin?.display_name) || asString(plugin?.name)
    for (const connector of asArray(plugin?.connectors)) {
      rows.push({
        connector,
        context: { pluginId, pluginName, vendor: asString(plugin?.vendor_name) },
      })
    }
  }
  return rows
}

function indexInstalled(items) {
  const map = new Map()
  for (const item of asArray(items)) {
    const id = asString(item?.connector_id) || asString(item?.id)
    if (id !== '') map.set(id, item)
  }
  return map
}

/**
 * 拼一段可直接粘进 `cordis.patch.yml` 的 mcp server 配置。
 * `serverName` 用 `dz_` 前缀（豆包），避免与 `bz_`（bazaar/workbuddy）撞名。
 */
export function buildPatchSnippet(item) {
  const slug = String(item.id)
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  const serverName = 'dz_' + (slug === '' ? 'connector' : slug)
  const lines = [
    'plugins:',
    '  "@deepseek-ai/dsh-mcp-client":',
    '    servers:',
    '      ' + serverName + ':',
    '        transport: ' + (item.transport === '' ? 'streamable-http' : item.transport),
    '        url: ' + item.url,
  ]
  const headerKeys = Object.keys(item.headers ?? {})
  if (headerKeys.length > 0) {
    lines.push('        headers:')
    for (const key of headerKeys) {
      const value = item.headers[key]
      if (typeof value !== 'string') continue
      lines.push('          ' + key + ': ' + JSON.stringify(value))
    }
  }
  return { serverName, snippet: lines.join('\n') + '\n' }
}

export function createDoubaoConnectors(options = {}) {
  const { http, paths, logger, ttlMs } = options
  if (http === undefined || typeof http.post !== 'function') {
    throw new Error('createDoubaoConnectors 需要 http（createDoubaoHttp 的返回值）')
  }
  const cacheDir = typeof paths?.cache === 'string' ? paths.cache : ''
  const cacheFile = cacheDir === '' ? '' : path.join(cacheDir, CACHE_FILE)
  const ttl = Number.isFinite(Number(ttlMs)) === true ? Number(ttlMs) : DEFAULT_TTL_MS

  let memory = null
  let memoryAt = 0
  let diskChecked = false

  function isFresh(at) {
    return at > 0 && Date.now() - at < ttl
  }

  async function readDisk() {
    if (typeof cacheDir !== 'string' || cacheDir === '') return null
    const file = path.join(cacheDir, CACHE_FILE)
    try {
      const text = await fsp.readFile(file, 'utf8')
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed?.items) !== true) return null
      return { items: parsed.items, savedAt: Number(parsed.savedAt) || 0 }
    } catch {
      return null
    }
  }

  async function writeDisk(items) {
    if (typeof cacheDir !== 'string' || cacheDir === '') return
    const file = path.join(cacheDir, CACHE_FILE)
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true })
      await fsp.writeFile(file, JSON.stringify({ savedAt: Date.now(), items }, null, 0), {
        encoding: 'utf8',
        mode: 0o600,
      })
    } catch (error) {
      logger?.warn?.('豆包连接器缓存写盘失败：' + String(error?.message ?? error))
    }
  }

  async function fetchPluginPage(pageToken) {
    const body = {
      keyword: '',
      page_size: UPSTREAM_PAGE_SIZE,
      page_token: pageToken,
      plugin_type_filters: [],
      skill_type_filters: [SKILL_TYPE],
    }
    const outcome = await http.post(PLUGIN_LIST, body)
    if (outcome?.ok === false) return outcome
    const data = outcome?.data?.data ?? outcome?.data ?? {}
    const plugins = data.plugins ?? {}
    return {
      ok: true,
      rows: flattenPlugins(plugins.items),
      hasMore: plugins.has_more === true,
      // 上游翻页游标叫 next_page_token（实测 plugins 的键只有 has_more/items/next_page_token/total）；
      // 读 page_token 会恒得空串，于是每轮都拿第一页 —— 表现为「连接器只有 51 条」而不是报错。
      next: asString(plugins.next_page_token) || asString(data.next_page_token),
    }
  }

  async function fetchInstalled() {
    const outcome = await http.post(CONNECTOR_LIST, {
      page_size: 100,
      page_token: '',
      skill_type_filters: [1, SKILL_TYPE],
    })
    if (outcome?.ok === false) return outcome
    const data = outcome?.data?.data ?? outcome?.data ?? {}
    return { ok: true, items: asArray(data.items) }
  }

  async function fetchAll() {
    const rows = []
    let pageToken = ''
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const outcome = await fetchPluginPage(pageToken)
      if (outcome.ok === false) return outcome
      rows.push(...outcome.rows)
      if (outcome.hasMore !== true || outcome.next === '') break
      pageToken = outcome.next
    }
    const installed = await fetchInstalled()
    if (installed.ok === false) return installed
    const byId = indexInstalled(installed.items)
    const items = rows.map(({ connector, context }) => {
      const id = asString(connector?.connector_id) || asString(connector?.id)
      return describeConnector(connector, { ...context, installed: byId.get(id) })
    })
    return { ok: true, items }
  }

  async function load(loadOptions = {}) {
    const refresh = loadOptions.refresh === true
    if (refresh !== true && memory !== null && isFresh(memoryAt) === true) {
      return { ok: true, items: memory, savedAt: memoryAt, source: 'memory' }
    }
    if (refresh !== true && diskChecked === false) {
      diskChecked = true
      const disk = await readDisk()
      if (disk !== null && isFresh(disk.savedAt) === true) {
        memory = disk.items
        memoryAt = disk.savedAt
        return { ok: true, items: memory, savedAt: memoryAt, source: 'cache' }
      }
    }
    const live = await fetchAll()
    if (live.ok === false) {
      // 上游不可用时宁可用旧缓存并标注 stale，也不要把「拿不到」说成「没有连接器」。
      if (memory !== null) {
        return {
          ok: true,
          items: memory,
          savedAt: memoryAt,
          source: 'stale',
          stale: true,
          warning: live.message,
        }
      }
      return live
    }
    memory = live.items
    memoryAt = Date.now()
    await writeDisk(live.items)
    return { ok: true, items: live.items, savedAt: memoryAt, source: 'live' }
  }

  /**
   * 作废缓存。**必须连磁盘快照一起删。**
   *
   * 只把 `diskChecked` 置回 false 只能让下一次 load() 「重新读一遍盘」——盘上那份
   * `connectors.json` 若仍在 TTL 内就照样被复用，于是 invalidate() 看起来生效、
   * 实际还是旧数据（这正是「连接器 refresh 后仍只有 51 条」的成因之一）。
   * 删盘 fire-and-forget 以保持同步签名。
   */
  function invalidate() {
    memory = null
    memoryAt = 0
    diskChecked = false
    void removeFileQuietly(cacheFile)
  }

  function filter(items, query, status) {
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    const wanted = typeof status === 'string' ? status.trim().toLowerCase() : ''
    if (needle === '' && wanted === '') return items
    return items.filter((item) => {
      if (needle !== '') {
        const text = [
          item.id,
          item.name,
          item.displayName,
          item.vendor,
          item.summary,
          item.category,
        ]
          .filter((value) => typeof value === 'string')
          .join(' ')
          .toLowerCase()
        if (text.includes(needle) === false) return false
      }
      if (wanted !== '') {
        if (wanted === 'enabled') return item.enabled !== false
        if (wanted === 'disabled') return item.enabled === false
        if (wanted !== item.state) return false
      }
      return true
    })
  }

  async function listConnectors(params = {}) {
    const loaded = await load({ refresh: params.refresh === true })
    if (loaded.ok === false) return loaded
    const items = filter(loaded.items, params.query, params.status)
    const categories = Array.from(
      new Set(items.map((item) => item.category).filter((v) => v !== '')),
    )
    const outcome = {
      ok: true,
      items,
      total: items.length,
      matchedTotal: items.length,
      hasMore: false,
      categories,
      source: loaded.source,
    }
    if (loaded.stale === true) {
      outcome.stale = true
      outcome.warning = loaded.warning
    }
    return outcome
  }

  async function findOne(connectorId) {
    const loaded = await load({})
    if (loaded.ok === false) return loaded
    const item = loaded.items.find((row) => row.id === connectorId)
    if (item === undefined) {
      return fail(
        CODES.CONNECTOR_NOT_FOUND,
        '豆包连接器市场里没有 id 为 "' + connectorId + '" 的连接器',
        { providerId: PROVIDER_ID, connectorId },
      )
    }
    return { ok: true, item }
  }

  async function getConnector(params = {}) {
    const connectorId = asString(params.connectorId) || asString(params.id)
    if (connectorId === '') {
      return fail(CODES.PARAM_INVALID, 'getConnector 需要 connectorId', { field: 'connectorId' })
    }
    const found = await findOne(connectorId)
    if (found.ok === false) return found
    return ok({ item: found.item })
  }

  async function detailOf(connectorId) {
    const outcome = await http.post(CONNECTOR_DETAIL, {
      connector_id: connectorId,
      skill_type: SKILL_TYPE,
    })
    if (outcome?.ok === false) return outcome
    return { ok: true, detail: outcome?.data?.data ?? outcome?.data ?? {} }
  }

  /**
   * 向豆包要一条授权链接。
   *
   * 返回两种形状，都来自同一接口，靠响应里出现哪个字段区分：
   * - `authorize_url` 非空：普通 OAuth，打开链接即可，豆包侧没有可轮询的会话。
   * - `authorize_url` 为空 + `auth_check_poll_config.attempt_id`：扫码/确认型，必须拿 attempt_id
   *   轮询 `oauth/status` 才知道结果。实测 327 条里只有「企业微信」是这种。
   */
  async function requestAuthUrl(connectorId) {
    const outcome = await http.post(OAUTH_AUTHORIZE_URL, {
      connector_id: connectorId,
      skill_type: SKILL_TYPE,
      success_return_url: OAUTH_RETURN_URL,
      failure_return_url: OAUTH_RETURN_URL,
    })
    if (outcome?.ok === false) return outcome
    const data = outcome?.data?.data ?? outcome?.data ?? {}
    const config = data.auth_check_poll_config ?? {}
    const intervalMs = Number(config.poll_interval_ms)
    return {
      ok: true,
      authorizeUrl: asString(data.authorize_url),
      attemptId: asString(config.attempt_id),
      interval: Number.isFinite(intervalMs) === true && intervalMs > 0 ? intervalMs / 1000 : 5,
    }
  }

  async function queryAuthStatus(connectorId, attemptId) {
    return http.post(OAUTH_STATUS, {
      connector_id: connectorId,
      skill_type: SKILL_TYPE,
      attempt_id: attemptId,
    })
  }

  /**
   * 授权：把真实链接交给前端打开，或交出 attempt_id 让前端轮询。
   *
   * 一律 `applied:false`——豆包的 `redirect_uri` 指向 `api.doubao-dev.com`，授权码由豆包侧收走，
   * token 不落到本机，本机因此挂不出 MCP server。这里如实说「在豆包侧可用」，不说「已连接」。
   */
  async function authorizeConnector(connectorId, item) {
    if (item.state !== 'connectable') {
      return fail(
        CODES.CONNECTOR_ACTION_UNSUPPORTED,
        '连接器 "' +
          item.displayName +
          '" 没有下发 mcp_config，豆包侧也没有可发起的授权：' +
          (item.lastReason?.message ?? ''),
        { providerId: PROVIDER_ID, connectorId, state: item.state },
      )
    }
    const granted = await requestAuthUrl(connectorId)
    if (granted.ok === false) return granted
    if (granted.authorizeUrl !== '') {
      // `mode:'manual'` 让前端走「给出链接、不自动轮询」那条分支：豆包侧没有会话可查。
      return ok({
        connectorId,
        mode: 'manual',
        authorizeUrl: granted.authorizeUrl,
        applied: false,
        providerSide: true,
        message: '已生成授权链接：在浏览器里完成授权后，该连接器即可在豆包会话内使用。',
      })
    }
    if (granted.attemptId !== '') {
      return ok({
        connectorId,
        mode: 'oauth',
        authorizeUrl: '',
        sessionId: granted.attemptId,
        interval: granted.interval,
        applied: false,
        providerSide: true,
        message: '已发起授权：请在豆包侧完成扫码/确认，本机会自动检测结果。',
      })
    }
    return fail(
      CODES.MARKET_UNAVAILABLE,
      '豆包没有为连接器 "' + item.displayName + '" 返回授权链接，也没有可轮询的授权会话',
      { providerId: PROVIDER_ID, connectorId },
    )
  }

  /**
   * 轮询授权结果。
   *
   * 上游只回 `{status, attempt_status?, failure_message?}`，**成功码无从反推**（`status:2` 在成功与
   * 失败两种场景都出现过）。所以判据只有一条：有 `failure_message` 就是失败，没有就继续等——
   * 宁可让前端多轮询几次，也不要把「还不知道」说成「成功」。
   */
  async function pollConnectorAuth(connectorId, attemptId) {
    if (attemptId === '') {
      // 链接型：豆包侧没有会话可查，用户点「我已完成」就是唯一信号。
      return ok({
        connectorId,
        done: true,
        success: true,
        applied: false,
        providerSide: true,
        message: '已按你的确认记为完成：该连接器现在可在豆包会话内使用（本机未挂载 MCP server）。',
      })
    }
    const outcome = await queryAuthStatus(connectorId, attemptId)
    if (outcome?.ok === false) {
      const upstreamCode = Number(outcome.upstreamCode)
      if (upstreamCode === 710010702) {
        return ok({
          connectorId,
          done: true,
          success: false,
          expired: true,
          applied: false,
          message: '豆包侧的授权会话已失效，请重新发起授权。',
        })
      }
      return outcome
    }
    const data = outcome?.data?.data ?? outcome?.data ?? {}
    const failure = asString(data.failure_message)
    if (failure !== '') {
      return ok({ connectorId, done: true, success: false, applied: false, message: failure })
    }
    return ok({ connectorId, done: false })
  }

  async function connectorAction(params = {}) {
    const action = typeof params.action === 'string' ? params.action.trim() : ''
    if (action === '') {
      return fail(
        CODES.PARAM_INVALID,
        '连接器动作必选：action 必须是 ' + SUPPORTED_ACTIONS.concat(UNSUPPORTED_ACTIONS).join('/'),
        { field: 'action', supported: SUPPORTED_ACTIONS.concat(UNSUPPORTED_ACTIONS) },
      )
    }
    if (action === 'list') return listConnectors(params)
    if (action === 'refresh') {
      invalidate()
      return listConnectors({ ...params, refresh: true })
    }
    if (UNSUPPORTED_ACTIONS.includes(action) === true) {
      return fail(
        CODES.CONNECTOR_ACTION_UNSUPPORTED,
        '豆包连接器的 "' +
          action +
          '" 会改写宿主连接器配置，provider 侧不做；请用 action=authorize 在豆包侧完成授权，或用 action=copy-config 取一段可直接粘贴的 cordis patch 配置。',
        { providerId: PROVIDER_ID, action, supported: SUPPORTED_ACTIONS },
      )
    }

    const connectorId = asString(params.connectorId) || asString(params.id)
    if (connectorId === '') {
      return fail(CODES.PARAM_INVALID, action + ' 需要 connectorId', { field: 'connectorId' })
    }
    const found = await findOne(connectorId)
    if (found.ok === false) return found
    const item = found.item

    if (action === 'authorize') return authorizeConnector(connectorId, item)
    if (action === 'poll') {
      return pollConnectorAuth(connectorId, asString(params.authorizeSessionId))
    }
    if (action === 'cancel') {
      // 豆包没有取消授权的接口；本机停轮询就够，别编一个不存在的上游调用。
      return ok({
        connectorId,
        cancelled: true,
        message: '已停止本机轮询；豆包侧的授权会话会自行过期。',
      })
    }
    if (action === 'state') {
      return ok({
        connectorId,
        state: item.state,
        enabled: item.enabled,
        lastReason: item.lastReason,
      })
    }
    if (action === 'copy-config') {
      if (item.state !== 'connectable') {
        return fail(
          CODES.CONNECTOR_ACTION_UNSUPPORTED,
          '连接器 "' +
            item.displayName +
            '" 没有可用的 mcp_config：' +
            (item.lastReason?.message ?? ''),
          { providerId: PROVIDER_ID, connectorId, state: item.state },
        )
      }
      const built = buildPatchSnippet(item)
      const detail = await detailOf(connectorId)
      return ok({
        connectorId,
        serverName: built.serverName,
        transport: item.transport,
        url: item.url,
        snippet: built.snippet,
        // 详情接口的 auth 字段比列表全（含 auth_fields），失败不影响主要交付。
        authHint: detail.ok === true ? (detail.detail?.auth_type ?? null) : null,
      })
    }
    return fail(CODES.CONNECTOR_ACTION_UNSUPPORTED, '未实现的连接器动作：' + action, {
      providerId: PROVIDER_ID,
      action,
      supported: SUPPORTED_ACTIONS,
    })
  }

  return { listConnectors, getConnector, connectorAction, load, invalidate }
}
