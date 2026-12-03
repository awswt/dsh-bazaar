/**
 * 两屏端到端：本地假集市服务 + 真实 `dist/client.js` 组件，不访问公网。
 *
 * 假服务只做三件事：按真实路由表应答、把每个请求记进 `requests`（「发没发请求」
 * 是断言对象）、按 `config` 注入失败/冲突/未声明等场景。服务端语义（缺 region、
 * 空 activeProviders、跨库同名冲突）在这里镜像实现，真实实现由 `test/webui.test.ts`
 * 与 `test/skill-install.test.ts` 各自断言；本文件断言的是界面侧的四态与拒绝路径。
 */
import assert from 'node:assert/strict'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import test from 'node:test'

import {
  createDocument,
  createHarness,
  loadClientModule,
  type Harness,
  type TestDocument,
  type UiNode,
} from './ui-harness.ts'

interface ProviderFixture {
  id: string
  displayName: string
  capabilities: {
    expertMarket: boolean
    skillMarket: boolean
    memoryMarket: boolean
    connectorMarket: boolean
    account: boolean
  }
}

interface RecordedRequest {
  method: string | undefined
  pathname: string
  search: URLSearchParams
  body: Record<string, unknown> | null
}

interface CacheMetric {
  entries: number
  bytes: number
}

interface BazaarState {
  providers: ProviderFixture[]
  activeProviders: string[]
  requests: RecordedRequest[]
  failStatus: Set<string>
  failExperts: Set<string>
  authRequiredProviders?: Set<string>
  credentialConfigured: Record<string, boolean>
  cache: Record<string, CacheMetric>
  accounts: Record<string, Array<Record<string, unknown>>>
  pendingLogins: Record<string, Array<Record<string, unknown>>>
  pendingPolls: number
  expert: Record<string, unknown> | null
  installed: Record<string, string>
  disabledProviders: Set<string>
  customExperts?: Array<Record<string, unknown>>
  totalExperts?: number
  expertsHasMore?: boolean
  skillIdMap?: Record<string, string>
  skillSlugMap?: Record<string, string>
  extraSkills?: Array<Record<string, unknown>>
  connectorItems?: Array<Record<string, unknown>>
  defaultProvider?: string
  initialized?: boolean
  failState?: boolean
  installedSkillCount?: number
  connectOutcome?: 'applied' | 'pending-restart' | 'needs-token'
  disconnectOutcome?: 'removed' | 'absent' | 'pending-restart'
}

interface BazaarService {
  state: BazaarState
  baseUrl: string
  close: () => Promise<void>
}

interface BootedUi {
  harness: Harness
  document: TestDocument
  internals: Record<string, unknown>
  readonly tree: UiNode
  settle: () => Promise<UiNode>
  click: (attr: string, value: string) => Promise<UiNode>
  find: (attr: string, value: string) => UiNode | null
  waitFor: (attr: string, value: string, timeoutMs?: number) => Promise<UiNode | null>
  texts: () => string
}

const findDialog = (ui: BootedUi): UiNode | null =>
  ui.tree.find((node) => node.props.role === 'dialog' && node.props['aria-modal'] === 'true')

const findDialogButton = (ui: BootedUi, label: string): UiNode | null =>
  findDialog(ui)?.find(
    (node) => node.kind === 'host' && node.type === 'button' && node.text.trim() === label,
  ) ?? null

const WORKBUDDY: ProviderFixture = {
  id: 'workbuddy',
  displayName: 'WorkBuddy 专家库',
  capabilities: {
    expertMarket: true,
    skillMarket: true,
    memoryMarket: true,
    connectorMarket: true,
    account: true,
  },
}

const DEMO: ProviderFixture = {
  id: 'demo',
  displayName: '示例库',
  capabilities: {
    expertMarket: true,
    skillMarket: true,
    memoryMarket: false,
    connectorMarket: true,
    account: true,
  },
}

const REGION_MISSING_MESSAGE = '登录区域必选：region 必须是 cn（国内版）或 global（国际版）'

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw === '') return null
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return { __invalid: raw }
  }
}

function expert(name: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return Object.assign({ id: 'ex_' + name, name, description: name + '的描述', skills: 2 }, extra)
}

/** 假集市：状态放在 `config` 上，测试可以先改再 flush。 */
function createBazaar(config?: Partial<BazaarState>): {
  state: BazaarState
  handle: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>
} {
  const state: BazaarState = {
    providers: [WORKBUDDY, DEMO],
    activeProviders: [],
    requests: [],
    failStatus: new Set(),
    failExperts: new Set(),
    credentialConfigured: { workbuddy: true, demo: false },
    cache: {
      workbuddy: { entries: 3, bytes: 2048 },
      demo: { entries: 0, bytes: 0 },
    },
    accounts: { workbuddy: [], demo: [] },
    pendingLogins: { workbuddy: [], demo: [] },
    pendingPolls: 0,
    expert: null,
    installed: { pdf: 'workbuddy' },
    // 全局启用开关：缺省全启用，只有显式写进来的 id 才关闭（与
    // `preferences` 的「只记 false」口径一致）。
    disabledProviders: new Set(),
    ...config,
  }
  const statusOf = (providerId: string) => {
    const provider = state.providers.find((item) => item.id === providerId)
    const configured = state.credentialConfigured[providerId] === true
    const cache = state.cache[providerId] ?? { entries: 0, bytes: 0 }
    return {
      ok: true,
      provider: Object.assign({}, provider, {
        active: state.activeProviders.includes(providerId),
      }),
      credential: {
        name: 'BAZAAR_' + providerId.toUpperCase().replace(/-/g, '_') + '_TOKEN',
        derived: true,
        mode: 'auto',
        configured,
        source: configured ? 'credentials' : 'none',
        writable: false,
        masked: configured ? '••••9f3c' : '',
      },
      cache: {
        dir: '/tmp/bazaar/providers/' + providerId + '/cache',
        entries: cache.entries,
        bytes: cache.bytes,
        truncated: false,
      },
    }
  }
  const expertsGroup = (providerId: string, query: string, categoryId: string) => {
    // 平铺入口跨库搜索时不带 provider，夹具回落到第一家，等价于真实服务端的全库遍历。
    const provider = state.providers.find((item) => item.id === providerId) ?? state.providers[0]
    if (provider === undefined) {
      throw new Error('no provider configured in fixture')
    }
    if (state.authRequiredProviders?.has(providerId) === true) {
      return {
        providerId,
        displayName: provider.displayName,
        capabilities: provider.capabilities,
        status: 'error',
        code: 'BAZAAR_PORTAL_AUTH_REQUIRED',
        message: '尚未完成 WorkBuddy 市场认证，请点击「立即登录认证」完成网页授权',
        items: [],
        total: 0,
        matchedTotal: 0,
        hasMore: false,
      }
    }
    if (state.failExperts.has(providerId) === true) {
      return {
        providerId,
        displayName: provider.displayName,
        capabilities: provider.capabilities,
        status: 'error',
        code: 'BAZAAR_PROVIDER_THROWN',
        message: '示例库上游 500：只有这一家失败',
        items: [],
        total: 0,
        matchedTotal: 0,
        hasMore: false,
      }
    }
    // 两家都返回同名专家：逼出 qualify() 的 provider 前缀。
    const baseRows = Array.isArray(state.customExperts)
      ? state.customExperts.map((item) => Object.assign({ providerId }, item))
      : [expert('数据工程师', { providerId, categoryId: 'eng' })]
    const filtered = baseRows.filter((item) => {
      if (query !== '' && String(item.name ?? '').includes(query) !== true) return false
      if (categoryId !== '' && item.categoryId !== categoryId) return false
      return true
    })
    return {
      providerId,
      displayName: provider.displayName,
      capabilities: provider.capabilities,
      status: 'ok',
      items: filtered.map((item) =>
        Object.assign({}, item, {
          qualifiedName: provider.displayName + ' · ' + String(item.name ?? ''),
        }),
      ),
      total: Number(state.totalExperts ?? baseRows.length),
      matchedTotal: filtered.length,
      hasMore: state.expertsHasMore === true && query === '',
    }
  }
  // 与真实服务端一致：技能列表只聚合各 provider 自己的 skillMarket。记忆能力已下线，
  // 夹具不再产出 memoryMarket 来源，否则用例会测一个界面上根本不存在的东西。
  const skillsGroup = (providerId: string) => {
    const provider = state.providers.find((item) => item.id === providerId)
    if (provider === undefined) {
      throw new Error('unknown provider in skillsGroup: ' + providerId)
    }
    return {
      providerId,
      displayName: provider.displayName,
      capabilities: provider.capabilities,
      status: 'ok',
      total: 1,
      sources: { skillMarket: { status: 'ok', total: 1 } },
      items: [
        {
          providerId,
          id: state.skillIdMap?.pdf ?? 'skill_pdf_001',
          slug: 'pdf',
          description: '把 PDF 转成可检索文本',
          source: 'skillMarket',
          installed: state.installed.pdf !== undefined,
          installedBy: state.installed.pdf ?? null,
        },
        ...(Array.isArray(state.extraSkills)
          ? state.extraSkills.map((item) => Object.assign({ providerId }, item))
          : []),
      ],
    }
  }
  const accountsGroup = (providerId: string) => {
    const rows = state.accounts[providerId] ?? []
    const found = state.providers.find((item) => item.id === providerId)
    return {
      providerId,
      displayName: found?.displayName,
      status: 'ok',
      items: rows.map((row) => Object.assign({ providerId }, row)),
      total: rows.length,
      // 真实 listAccounts 把 provider 的 pending 登录会话投影到分组上（用户还没扫码
      // 完成的那几条）。前端重挂后靠它续上轮询，所以夹具必须也带出来。
      pending: state.pendingLogins[providerId] ?? [],
    }
  }
  const connectorsGroup = (providerId: string) => {
    const provider = state.providers.find((item) => item.id === providerId)
    if (provider === undefined) {
      throw new Error('unknown provider in connectorsGroup: ' + providerId)
    }
    // 连接器行默认给一条老的「已连接」形状；要测六态（connectable / needs-config /
    // unsupported…）就先用 `connectorItems` 换掉整组条目。
    const rows =
      state.connectorItems === undefined
        ? [
            {
              providerId,
              id: 'github',
              name: 'GitHub',
              transport: 'http',
              tools: [{ name: 'search' }, { name: 'read' }],
              state: { connected: providerId === 'workbuddy' },
            },
          ]
        : state.connectorItems.map((row) => Object.assign({ providerId }, row))
    return {
      providerId,
      displayName: provider.displayName,
      status: 'ok',
      items: rows,
      total: rows.length,
    }
  }

  /**
   * 一次请求要问哪几家库。
   *
   * 真实服务端（`provider/domains` 的 `targetGroups`）不带 `provider` 时按本会话
   * 活跃集逐家问；带一个 `provider` 时只问那一家（单库重试用这条）。夹具必须镜像这个
   * 语义，否则「多库并列」在测试里永远是单库，冲突与分区失败都测不出来。
   */
  function targetProviderIds(url: URL): string[] {
    const only = url.searchParams.get('provider')
    if (only !== null && only !== '') return [only]
    if (state.activeProviders.length > 0) return state.activeProviders.slice()
    return state.providers.map((provider) => provider.id)
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const body = request.method === 'POST' ? await readBody(request) : null
    state.requests.push({
      method: request.method,
      pathname: url.pathname,
      search: url.searchParams,
      body,
    })
    const reqPath = url.pathname

    if (reqPath === '/dsh-bazaar/providers' && request.method === 'GET') {
      sendJson(response, 200, {
        ok: true,
        items: state.providers.map((provider) =>
          Object.assign({}, provider, {
            active: state.activeProviders.includes(provider.id),
            // 全局开关（设置页），与「本会话选了没」是两件事：禁用时 active 恒 false。
            enabled: state.disabledProviders.has(provider.id) !== true,
            storedActive: state.activeProviders.includes(provider.id),
          }),
        ),
        activeProviders: state.activeProviders.slice(),
        storedActiveProviders: state.activeProviders.slice(),
        disabledProviders: state.providers
          .map((provider) => provider.id)
          .filter((id) => state.disabledProviders.has(id) === true),
        defaultProvider: state.defaultProvider ?? '',
        ...(state.initialized === undefined ? {} : { initialized: state.initialized }),
      })
      return true
    }
    if (reqPath === '/dsh-bazaar/providers/active' && request.method === 'POST') {
      const next = body === null || body === undefined ? undefined : body.activeProviders
      if (Array.isArray(next) !== true) {
        sendJson(response, 400, {
          ok: false,
          code: 'BAZAAR_PARAM_INVALID',
          error: 'activeProviders 必须是字符串数组',
          field: 'activeProviders',
        })
        return true
      }
      const nextIds = next as string[]
      const unknown = nextIds.find((id) => state.providers.some((item) => item.id === id) !== true)
      if (unknown !== undefined) {
        sendJson(response, 400, {
          ok: false,
          code: 'BAZAAR_PROVIDER_UNKNOWN',
          error: '未知专家库 ' + String(unknown),
        })
        return true
      }
      // 空数组是合法空态：服务端不拒绝。
      state.activeProviders = nextIds.slice()
      if (state.initialized !== undefined) state.initialized = true
      sendJson(response, 200, {
        ok: true,
        sessionId: body?.sessionId,
        activeProviders: nextIds.slice(),
      })
      return true
    }
    if (reqPath === '/dsh-bazaar/state' && request.method === 'GET') {
      // 状态读失败是独立场景：不是某一家库报错，而是整份面板状态拿不到。
      if (state.failState === true) {
        sendJson(response, 500, {
          ok: false,
          code: 'BAZAAR_UPSTREAM_FAILED',
          message: '状态读取失败：上游 503',
        })
        return true
      }
      sendJson(response, 200, {
        ok: true,
        state: {
          sessionId: url.searchParams.get('sessionId') ?? '',
          revision: 1,
          applied: true,
          activeProviders: state.activeProviders.slice(),
          experts: state.expert === null ? [] : [state.expert],
          expert: state.expert,
          skills: { globalMode: 'selected', globalNames: [], expertNames: [] },
          skillCount: 0,
          installedSkillCount: state.installedSkillCount ?? 0,
          categories: [
            { id: 'eng', name: '工程' },
            { id: 'data', name: '数据' },
          ],
          warning: null,
          warnings: [],
        },
      })
      return true
    }
    if (reqPath === '/dsh-bazaar/experts' && request.method === 'GET') {
      sendJson(response, 200, {
        ok: true,
        groups: targetProviderIds(url).map((providerId) =>
          expertsGroup(
            providerId,
            url.searchParams.get('query') ?? '',
            url.searchParams.get('categoryId') ?? '',
          ),
        ),
        items: [],
        activeProviders: state.activeProviders.slice(),
        matchedTotal: 1,
        page: 1,
        pageSize: 24,
        hasMore: false,
      })
      return true
    }
    if (reqPath === '/dsh-bazaar/skill-market' && request.method === 'GET') {
      sendJson(response, 200, {
        ok: true,
        groups: targetProviderIds(url).map((providerId) => skillsGroup(providerId)),
        items: [],
        total: 1,
        activeProviders: state.activeProviders.slice(),
        page: 1,
        pageSize: 24,
        hasMore: false,
        workspace: '/tmp/ws',
        installed: ['pdf'],
      })
      return true
    }
    if (reqPath === '/dsh-bazaar/skill-install' && request.method === 'POST') {
      const skillId = String(body?.skillId ?? '')
      const providerId = String(body?.providerId ?? '')
      const owner = state.installed[skillId]
      if (owner !== undefined && owner !== providerId && body?.force !== true) {
        sendJson(response, 409, {
          ok: false,
          code: 'BAZAAR_SKILL_NAME_CONFLICT',
          error: '技能 pdf 已由 ' + owner + ' 安装',
          field: 'skillId',
        })
        return true
      }
      state.installed[skillId] = providerId
      sendJson(response, 200, { ok: true, providerId, slug: skillId })
      return true
    }
    if (reqPath === '/dsh-bazaar/skill-uninstall' && request.method === 'POST') {
      const slug = body?.slug
      if (typeof slug !== 'string' || slug === '') {
        sendJson(response, 400, {
          ok: false,
          code: 'BAZAAR_PARAM_INVALID',
          error: 'slug 必填',
          field: 'slug',
        })
        return true
      }
      for (const key of Object.keys(state.installed)) {
        if (key === slug || (state.skillSlugMap ?? {})[key] === slug) delete state.installed[key]
      }
      sendJson(response, 200, { ok: true, providerId: body?.providerId, slug })
      return true
    }
    if (reqPath === '/dsh-bazaar/select' && request.method === 'POST') {
      state.expert = {
        id: body?.expertId,
        providerId: body?.providerId,
        displayName: '数据工程师',
        name: '数据工程师',
      }
      sendJson(response, 200, { ok: true, sessionId: body?.sessionId, expert: state.expert })
      return true
    }
    if (reqPath === '/dsh-bazaar/off' && request.method === 'POST') {
      state.expert = null
      sendJson(response, 200, { ok: true, sessionId: body?.sessionId, expert: null })
      return true
    }

    const providerMatch = /^\/dsh-bazaar\/providers\/([^/]+)\/(.+)$/.exec(reqPath)
    if (providerMatch !== null) {
      const providerId = decodeURIComponent(providerMatch[1] ?? '')
      const sub = providerMatch[2] ?? ''
      if (sub === 'status' && request.method === 'GET') {
        if (state.failStatus.has(providerId) === true) {
          sendJson(response, 500, {
            ok: false,
            code: 'BAZAAR_PROVIDER_THROWN',
            error: '示例库状态读取失败：注入的 500',
          })
          return true
        }
        sendJson(response, 200, statusOf(providerId))
        return true
      }
      if (sub === 'enabled') {
        if (state.providers.some((item) => item.id === providerId) !== true) {
          sendJson(response, 400, {
            ok: false,
            code: 'BAZAAR_PROVIDER_UNKNOWN',
            error: '未知专家库 ' + providerId,
            registered: state.providers.map((item) => item.id),
          })
          return true
        }
        if (request.method === 'GET') {
          sendJson(response, 200, {
            ok: true,
            providerId,
            enabled: state.disabledProviders.has(providerId) !== true,
          })
          return true
        }
        if (request.method === 'POST') {
          if (typeof body?.enabled !== 'boolean') {
            sendJson(response, 400, {
              ok: false,
              code: 'BAZAAR_PARAM_INVALID',
              error: 'enabled 必须是布尔值',
              field: 'enabled',
            })
            return true
          }
          if (body.enabled === true) state.disabledProviders.delete(providerId)
          else state.disabledProviders.add(providerId)
          sendJson(response, 200, {
            ok: true,
            providerId,
            enabled: state.disabledProviders.has(providerId) !== true,
          })
          return true
        }
      }
      if (sub === 'accounts' && request.method === 'GET') {
        sendJson(response, 200, {
          ok: true,
          groups: [accountsGroup(providerId)],
          items: [],
          activeProviders: state.activeProviders.slice(),
        })
        return true
      }
      if (sub === 'accounts/action' && request.method === 'POST') {
        if (body?.action === 'login') {
          const region =
            body.region === undefined || body.region === null || body.region === ''
              ? 'cn'
              : String(body.region)
          if (region !== 'cn' && region !== 'global') {
            sendJson(response, 400, {
              ok: false,
              code: 'BAZAAR_PARAM_INVALID',
              error: REGION_MISSING_MESSAGE,
              field: 'region',
              admitted: ['cn', 'global'],
            })
            return true
          }
          state.pendingLogins[providerId] = [
            { loginId: 'bz_login_1', region, expiresAtMs: Date.now() + 600_000 },
          ]
          sendJson(response, 200, {
            ok: true,
            action: 'login',
            result: {
              loginId: 'bz_login_1',
              verificationUri: 'https://www.codebuddy.cn/login?state=s1',
              region,
            },
          })
          return true
        }
        if (body?.action === 'poll') {
          // 真实上游对「还没扫码」回 `{code:11217, msg:'login ing...'}`，服务端把它原样
          // 放进 `result`（见 wb-login 的 pollLogin）。`pendingPolls` 让夹具先回
          // 若干次 pending，用来验证前端不会把 pending 当失败停掉轮询。
          if (state.pendingPolls > 0) {
            state.pendingPolls -= 1
            sendJson(response, 200, {
              ok: true,
              action: 'poll',
              result: { done: false, pending: true, code: 11217, message: 'login ing...' },
            })
            return true
          }
          state.accounts[providerId] = [
            {
              accountId: 'acc-own-1',
              nickname: '自有认证账号',
              region: 'cn',
              expiresAt: Date.now() + 3600_000,
              expired: false,
              hasToken: true,
              hasRefreshToken: true,
              usable: true,
            },
          ]
          state.pendingLogins[providerId] = []
          state.authRequiredProviders?.delete(providerId)
          sendJson(response, 200, {
            ok: true,
            action: 'poll',
            result: { done: true, account: state.accounts[providerId]?.[0] },
          })
          return true
        }
        if (body?.action === 'remove') {
          state.accounts[providerId] = []
          sendJson(response, 200, { ok: true, action: 'remove', result: { removed: true } })
          return true
        }
        sendJson(response, 200, { ok: true, action: body?.action, result: {} })
        return true
      }
      if (sub === 'connectors' && request.method === 'GET') {
        sendJson(response, 200, {
          ok: true,
          groups: [connectorsGroup(providerId)],
          items: [],
          activeProviders: state.activeProviders.slice(),
          query: '',
          status: '',
        })
        return true
      }
      if (sub === 'connectors/action' && request.method === 'POST') {
        // 连接器动作夹具：`connect` 要能分三种结局——直接连上（applied true）、
        // 只写进 profile 等重启（applied false）、以及端点要令牌（needsToken）。
        // 三态靠 `state.connectOutcome` 选，默认直接连上。
        if (body?.action === 'connect') {
          const outcome = state.connectOutcome ?? 'applied'
          if (outcome === 'needs-token') {
            sendJson(response, 200, {
              ok: true,
              action: 'connect',
              done: false,
              needsToken: true,
              credentialRef: 'doubao:connector:' + String(body.id),
              credentialLabel: '访问令牌',
              credentialHelp: '令牌只存在本机凭据库，不写进 profile 配置。',
              message: '该连接器需要访问令牌，请填写后重试',
            })
            return true
          }
          sendJson(response, 200, {
            ok: true,
            action: 'connect',
            done: true,
            applied: outcome === 'applied',
            message: '',
          })
          return true
        }
        // disconnect 的信封与真实 provider 对齐：`removed`/`applied` 平铺在顶层
        // （`ok()` 就是平铺），前端 kit 直接读这两个字段分三档文案。
        if (body?.action === 'disconnect') {
          sendJson(response, 200, {
            ok: true,
            action: 'disconnect',
            done: true,
            removed: state.disconnectOutcome !== 'absent',
            applied: state.disconnectOutcome !== 'pending-restart',
            id: body.id,
          })
          return true
        }
        sendJson(response, 200, {
          ok: true,
          action: body?.action,
          result: { removed: body?.action === 'remove' },
        })
        return true
      }
      if (sub === 'cache/clear' && request.method === 'POST') {
        const cache = state.cache[providerId] ?? { entries: 0, bytes: 0 }
        const removed = cache.entries
        state.cache[providerId] = { entries: 0, bytes: 0 }
        sendJson(response, 200, {
          ok: true,
          dir: '/tmp/bazaar/providers/' + providerId + '/cache',
          removedEntries: removed,
          existed: true,
        })
        return true
      }
    }
    sendJson(response, 404, { ok: false, code: 'BAZAAR_NOT_FOUND', error: 'no route ' + reqPath })
    return true
  }

  return { state, handle }
}

async function startBazaar(config?: Partial<BazaarState>): Promise<BazaarService> {
  const bazaar = createBazaar(config)
  const server = http.createServer((request, response) => {
    void bazaar.handle(request, response).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      sendJson(response, 500, { ok: false, error: message })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('unexpected server address')
  }
  return {
    state: bazaar.state,
    baseUrl: 'http://127.0.0.1:' + String(address.port) + '/',
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** 起一个 UI：真实 dist/client.js + 假服务，返回树与工具函数。 */
async function bootScreen(
  service: BazaarService,
  screen: 'settings' | 'composer' | 'session',
  props?: Record<string, unknown>,
): Promise<BootedUi> {
  const harness = createHarness()
  const document = createDocument(service.baseUrl)
  const win: Record<string, unknown> = {}
  ;(globalThis as { document?: unknown; window?: unknown }).document = document
  ;(globalThis as { document?: unknown; window?: unknown }).window = win
  // settle() 必须等真实 HTTP 往返结束，而不是靠「多刷几轮」猜：
  // 这里给 fetch 记在途计数，只有归零后 index 还会再走几轮把 json()/setState 收干净。
  // 在途计数必须把「读 body」也算进去：fetch() 只等到响应头就 resolve，`await response.json()`
  // 还要再排一次队。只数 fetch 的话，响应头到了、inflight 已归零，而组件卡在 json() 里，下一个
  // 请求还没发出——全量跑时 CPU 被别的文件抢，settle 的静默窗口正好落在这段空档里，于是提前返回
  // 半渲染的树（表现为「提示文案还没出现」这种偶发红）。这里把 json()/text() 也包进同一计数，
  // 计数归零就意味着整条取数链真的走完了。
  let inflight = 0
  const realFetch = globalThis.fetch
  function countBody(response: Response): Response {
    if (response === null || typeof response !== 'object') return response
    const mutable = response as unknown as Record<string, unknown>
    for (const method of ['json', 'text'] as const) {
      const orig = mutable[method]
      if (typeof orig !== 'function') continue
      const bound = (orig as () => Promise<unknown>).bind(response)
      mutable[method] = function countedBodyRead(): Promise<unknown> {
        inflight += 1
        return bound().finally(() => {
          inflight -= 1
        })
      }
    }
    return response
  }
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    inflight += 1
    return realFetch
      .apply(globalThis, args)
      .then(countBody)
      .finally(() => {
        inflight -= 1
      })
  }) as typeof fetch
  const loaded = await loadClientModule(harness, { document, window: win })
  const internals = loaded.exports.__internals
  const h = harness.React.createElement
  const component =
    screen === 'settings'
      ? internals.SettingsScreen
      : screen === 'composer'
        ? internals.ComposerEntry
        : internals.SessionPanel
  harness.mount(h(component, props ?? { sessionId: 's1' }))
  const mustTree = (): UiNode => {
    const t = harness.tree
    assert.notEqual(t, null, 'harness.tree 尚未渲染')
    return t as UiNode
  }
  const ui: BootedUi = {
    harness,
    document,
    internals,
    get tree() {
      return mustTree()
    },
    async settle() {
      // 判「静了」要同时满足两件事：没有在途的取数动作，且连续几轮渲染出来的文本不再变化。
      let quiet = 0
      let previous: string | null = null
      for (let round = 0; round < 600; round += 1) {
        await harness.flush()
        const snapshot = mustTree().text
        if (inflight === 0 && snapshot === previous) {
          quiet += 1
          if (quiet >= 6) return mustTree()
        } else {
          quiet = 0
        }
        previous = snapshot
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      return mustTree()
    },
    /** 点一个带 data-* 钩子的控件，并等它引发的请求全部落定。 */
    async click(attr, value) {
      const node = mustTree().byAttr(attr, value)
      assert.notEqual(node, null, '找不到控件 ' + attr + '=' + value)
      const target = node as UiNode
      assert.notEqual(
        target.props.disabled,
        true,
        '控件 ' + attr + '=' + value + ' 是禁用态，不该被点',
      )
      await harness.fire(target, 'onClick', { target: {}, currentTarget: {} })
      await ui.settle()
      return target
    },
    find(attr, value) {
      return mustTree().byAttr(attr, value)
    },
    /**
     * 等某个控件出现。`settle()` 判静用的是「在途归零 + 文本连续不变」，它能覆盖绝大多数
     * 取数链，但覆盖不了「这一轮 flush 里控件还没被渲染、而下一次渲染要等某个微任务」的
     * 边界——全量跑（几十个文件抢 CPU）时偶发，单独跑永远复现不出来。控件存在性断言用
     * 这个包一层：它不放松断言（超时仍然失败），只是把「恰好这一帧」换成「有界等待」。
     */
    async waitFor(attr, value, timeoutMs) {
      const budget = timeoutMs === undefined ? 8000 : timeoutMs
      const deadline = Date.now() + budget
      for (;;) {
        const node = mustTree().byAttr(attr, value)
        if (node !== null) return node
        const left = deadline - Date.now()
        if (left <= 0) return null
        await new Promise((resolve) => setTimeout(resolve, 10))
        // 每次只借一小段预算给 settle()：切成小片后单次 settle 最多占 250ms，剩下的
        // 预算仍然留给后续轮次；真不出现时照旧超时失败，断言强度不变。
        await Promise.race([
          ui.settle(),
          new Promise((resolve) => setTimeout(resolve, Math.min(250, left))),
        ])
      }
    },
    texts() {
      return mustTree().text
    },
  }
  await ui.settle()
  return ui
}

function requestsTo(service: BazaarService, suffix: string): RecordedRequest[] {
  return service.state.requests.filter((item) => item.pathname.endsWith(suffix))
}

test('屏 A：页签由注册表驱动，每页签固定四块，凭据只读', async () => {
  const service = await startBazaar()
  try {
    const ui = await bootScreen(service, 'settings')
    const tabs = ui.tree.findAll((node) => node.props.role === 'tab')
    assert.equal(tabs.length, 2, '一个 provider 一个页签')
    assert.deepEqual(
      tabs.map((node) => node.props['aria-selected']),
      ['true', 'false'],
      '首屏选中第一家，且 aria-selected 标明状态',
    )
    assert.equal(tabs[0]?.props['aria-controls'], 'pane-workbuddy')
    const tablist = ui.tree.find((node) => node.props.role === 'tablist')
    assert.notEqual(tablist, null, '页签条必须是 role=tablist')

    // 主区只保留账号摘要与连接器；凭据/缓存收进高级折叠区，但仍保留只读凭据契约。
    const headings = ui.tree
      .findAll((node) => node.kind === 'host' && node.type === 'h4')
      .map((node) => node.text.trim())
    assert.deepEqual(headings, ['账号与登录', '连接器', '宿主凭据', '本地缓存'])

    // 凭据值只读：role=textbox + aria-readonly，且块内没有可编辑控件
    const credentialValue = ui.tree.find(
      (node) => node.props.role === 'textbox' && node.props['aria-readonly'] === 'true',
    )
    assert.notEqual(credentialValue, null, '凭据值必须以只读 textbox 呈现')
    assert.equal(credentialValue?.text.includes('••••'), true, '凭据值必须脱敏')
    // 凭据块不得出现可编辑 input；连接器搜索框是唯一允许的输入（它不属于凭据块）。
    const editableInputs = ui.tree
      .findAll((node) => node.kind === 'host' && node.type === 'input')
      .filter((node) => node.props['data-connector-search'] === undefined)
    assert.equal(editableInputs.length, 0, '凭据块不得出现可编辑 input')

    // 切页签：示例库凭据未配置 → 登录按钮禁用并写出原因
    await ui.click('id', 'tab-demo')
    const login = ui.find('data-login', 'demo')
    assert.notEqual(login, null)
    assert.equal(login?.props.disabled, true, '凭据未配置时登录必须禁用')
    assert.equal(login?.props['aria-disabled'], 'true')
    assert.equal(ui.texts().includes('禁用：凭据未配置'), true)
  } finally {
    await service.close()
  }
})

test('屏 A：Provider 栏内建全局启用开关，禁用后写明它不在会话面板显示', async () => {
  const service = await startBazaar()
  try {
    const ui = await bootScreen(service, 'settings')
    const toggle = ui.find('data-settings-switch', 'workbuddy')
    assert.notEqual(toggle, null, '每个 Provider 页签都要有全局启用开关')
    assert.equal(toggle?.props.role, 'switch')
    assert.equal(toggle?.props['aria-checked'], 'true', '缺省即启用')
    assert.equal(toggle?.props['aria-label'], '启用 WorkBuddy 专家库')

    const before = requestsTo(service, '/enabled').length
    await ui.click('data-settings-switch', 'workbuddy')
    const writes = requestsTo(service, '/enabled').slice(before)
    assert.equal(writes.length, 1, '点一下写一次')
    assert.equal(writes[0]?.pathname.endsWith('/providers/workbuddy/enabled'), true)
    assert.deepEqual(writes[0]?.body, { providerId: 'workbuddy', enabled: false })

    // 禁用后：开关翻转 + 页签带「已禁用」+ banner 说清后果（不是只靠颜色）
    const off = ui.find('data-settings-switch', 'workbuddy')
    assert.equal(off?.props['aria-checked'], 'false')
    assert.equal(off?.props['data-on'], 'false')
    assert.equal(ui.texts().includes('已禁用 · 不在会话面板显示'), true, '要写清禁用后的效果')
    assert.equal(ui.find('id', 'tab-workbuddy')?.props['data-disabled'], 'true')

    // 全局开关是机器级：禁用不动本会话已有的选择（由 storedActive 承载）。
    assert.equal(
      ui.texts().includes('会话里已做的选择会被冻结保留，重新启用即恢复'),
      true,
      '要说明禁用不是清空会话选择',
    )

    // 再点一次恢复启用
    const beforeOn = requestsTo(service, '/enabled').length
    await ui.click('data-settings-switch', 'workbuddy')
    const onWrites = requestsTo(service, '/enabled').slice(beforeOn)
    assert.equal(onWrites.length, 1)
    assert.deepEqual(onWrites[0]?.body, { providerId: 'workbuddy', enabled: true })
    assert.equal(ui.find('data-settings-switch', 'workbuddy')?.props['aria-checked'], 'true')
  } finally {
    await service.close()
  }
})

test('屏 B：全部 Provider 被全局禁用时给空态引导，且一条条目请求都不发', async () => {
  const service = await startBazaar({ disabledProviders: new Set(['workbuddy', 'demo']) })
  try {
    const ui = await bootScreen(service, 'session')
    assert.equal(ui.texts().includes('所有 Provider 都已在设置页禁用'), true, '全禁用要说明原因')
    assert.equal(
      ui.texts().includes('请前往「设置 → 集市」启用至少一个 Provider'),
      true,
      '要指路，而不是只报「空」',
    )
    assert.notEqual(ui.find('data-goto-settings', 'true'), null, '要给前往设置页的入口')
    assert.equal(requestsTo(service, '/experts').length, 0, '一家都不显示就不该取条目')
    assert.equal(
      ui.tree.findAll((node) => node.props['data-provider-switch'] !== undefined).length,
      0,
      '被全局禁用的库连开关都不出现',
    )
  } finally {
    await service.close()
  }
})

test('屏 A：注册表为空时整块空态，且不渲染页签条', async () => {
  const service = await startBazaar({ providers: [] })
  try {
    const ui = await bootScreen(service, 'settings')
    assert.equal(ui.tree.findAll((node) => node.props.role === 'tab').length, 0)
    assert.equal(ui.texts().includes('暂无已注册的专家库'), true)
    assert.equal(ui.texts().includes('空数据'), true)
  } finally {
    await service.close()
  }
})

test('屏 A：单库失败只红自己，切页签不污染别人，重试与重放各自只打一家', async () => {
  const service = await startBazaar({ failStatus: new Set(['demo']) })
  try {
    const ui = await bootScreen(service, 'settings')
    const statusCalls = () =>
      service.state.requests.filter((item) => item.pathname.endsWith('/status'))
    // 首屏只加载当前页签（workbuddy），demo 尚未请求。
    assert.equal(statusCalls().length, 1, '只加载当前页签')
    assert.equal(statusCalls()[0]?.pathname.includes('/workbuddy/'), true)

    // 切到 demo：只有它自己报错，另一家页签与内容不受影响
    await ui.click('id', 'tab-demo')
    assert.equal(statusCalls().length, 2)
    assert.equal(ui.find('id', 'tab-demo')?.props['data-error'], 'true', 'demo 页签自己标出错')
    assert.equal(ui.find('id', 'tab-workbuddy')?.props['data-error'], 'false', '另一家页签不受影响')
    assert.equal(ui.texts().includes('示例库 加载失败'), true, '本页签显示错误态')
    assert.equal(ui.texts().includes('只有本页签内容报错'), true, '错误态要写清影响面')

    // 切回 workbuddy：内容还在，且不重新请求，也没有把 demo 的错误态重置
    await ui.click('id', 'tab-workbuddy')
    assert.equal(ui.texts().includes('加载失败'), false)
    assert.equal(ui.texts().includes('WorkBuddy 专家库'), true)
    assert.equal(statusCalls().length, 2, '切换页签不应重新请求')

    // 重试只重发当前这家
    service.state.failStatus.delete('demo')
    await ui.click('id', 'tab-demo')
    assert.equal(statusCalls().length, 2, '回到仍在错误态的页签也不自动重试')
    const retry = ui.find('data-retry-settings', 'demo')
    assert.notEqual(retry, null)
    await ui.harness.fire(retry, 'onClick', {})
    await ui.settle()
    const afterRetry = statusCalls()
    assert.equal(
      afterRetry.filter((item) => item.pathname.includes('/demo/')).length,
      2,
      'demo 被请求两次（首次 + 重试）',
    )
    assert.equal(
      afterRetry.filter((item) => item.pathname.includes('/workbuddy/')).length,
      1,
      '另一家只有首次那一次',
    )
    assert.equal(ui.texts().includes('示例库 加载失败'), false, '重试成功后错误消失')

    // 重放加载态：可重复观察 loading，且只影响本页签
    const replay = ui.find('data-replay-settings', 'demo')
    assert.notEqual(replay, null, '就绪态要能重放加载态')
    await ui.harness.fire(replay, 'onClick', {})
    await ui.settle()
    assert.equal(
      statusCalls().filter((item) => item.pathname.includes('/demo/')).length,
      3,
      '重放会重新取一次本页签数据',
    )
    assert.equal(ui.texts().includes('加载中'), false, '重放结束后回到就绪态')
  } finally {
    await service.close()
  }
})

test('屏 A：清理缓存与退出登录都要二次确认，取消不执行', async () => {
  const service = await startBazaar({
    accounts: {
      workbuddy: [
        {
          accountId: 'acc-1',
          nickname: '演示账号',
          region: 'cn',
          expiresAt: Date.now() + 3600_000,
          expired: false,
          hasRefreshToken: true,
          usable: true,
        },
      ],
      demo: [],
    },
  })
  try {
    const ui = await bootScreen(service, 'settings')
    const clear = await ui.waitFor('data-clear-cache', 'workbuddy')
    assert.notEqual(clear, null)
    await ui.harness.fire(clear, 'onClick', {})
    await ui.settle()
    const dialog = findDialog(ui)
    assert.notEqual(dialog, null, '清理缓存必须先弹确认')
    assert.equal(dialog?.text.includes('清理 WorkBuddy 专家库 的缓存'), true)
    assert.equal(dialog?.text.includes('其他专家库不受影响'), true, '确认文案要写清范围')
    // 取消：不发请求
    const cancel = findDialogButton(ui, '取消')
    await ui.harness.fire(cancel, 'onClick', {})
    await ui.settle()
    assert.equal(requestsTo(service, '/cache/clear').length, 0, '取消后不得发出清理请求')

    // 确认：发一次
    await ui.harness.fire(ui.find('data-clear-cache', 'workbuddy'), 'onClick', {})
    await ui.settle()
    await ui.click('data-confirm', 'clear-cache')
    await ui.settle()
    assert.equal(requestsTo(service, '/cache/clear').length, 1)

    // 退出登录：先取消，再确认
    const logout = ui.find('data-logout', 'workbuddy')
    assert.notEqual(logout, null, '已登录状态要提供退出登录')
    await ui.harness.fire(logout, 'onClick', {})
    await ui.settle()
    const logoutDialog = ui.tree.find(
      (node) => node.props.role === 'dialog' && node.text.includes('退出 WorkBuddy 专家库 的账号'),
    )
    assert.notEqual(logoutDialog, null)
    assert.equal(logoutDialog?.text.includes('当前会话的选择不受影响'), true)
    const logoutCancel = findDialogButton(ui, '取消')
    await ui.harness.fire(logoutCancel, 'onClick', {})
    await ui.settle()
    assert.equal(
      requestsTo(service, '/accounts/action').filter((item) => item.body?.action === 'remove')
        .length,
      0,
    )
    await ui.harness.fire(ui.find('data-logout', 'workbuddy'), 'onClick', {})
    await ui.settle()
    await ui.click('data-confirm', 'logout')
    await ui.settle()
    assert.equal(
      requestsTo(service, '/accounts/action').filter((item) => item.body?.action === 'remove')
        .length,
      1,
    )
  } finally {
    await service.close()
  }
})

test('登录轮询：上游 11217「还没扫码」是等待而不是失败，轮询不停、授权完成后自动生效', async () => {
  // 反向控制：判据本身必须先能识别出「done+code」才算终态，否则下面的 UI 断言即使
  // 全绿也可能是「什么都没判」。两条一起断言，扫描器写坏了不会静默通过。
  const service = await startBazaar({
    initialized: false,
    authRequiredProviders: new Set(['workbuddy']),
  })
  try {
    const probeUi = await bootScreen(service, 'settings')
    const pendingLoginError = probeUi.internals.pendingLoginError as (
      result: Record<string, unknown>,
    ) => { code?: string } | null
    assert.equal(
      pendingLoginError({ done: false, pending: true, code: 11217, message: 'login ing...' }),
      null,
      'done:false 的 11217 必须是等待，不能被当成失败',
    )
    assert.equal(pendingLoginError({ done: true, account: { uid: 'u1' } }), null, '成功后无错误')
    const terminal = pendingLoginError({
      done: true,
      code: 'BAZAAR_LOGIN_EXPIRED',
      error: 'sign-in session not found',
    })
    assert.notEqual(terminal, null, 'done:true 且带 code/error 才是终态失败')
    assert.equal(terminal?.code, 'BAZAAR_LOGIN_EXPIRED')

    // 屏 A：先连着等待两次，第三次才授权完成。
    service.state.pendingPolls = 2
    const settingsUi = await bootScreen(service, 'settings')
    const settingsLoginBtn = settingsUi.find('data-login', 'workbuddy')
    assert.notEqual(settingsLoginBtn, null, '未认证时设置页要有登录入口')
    await settingsUi.click('data-login', 'workbuddy')
    assert.equal(
      settingsUi.find('data-login-poll', 'workbuddy') !== null ||
        settingsUi.texts().includes('等待你在浏览器中完成网页授权'),
      true,
      '发起后应进入等待授权态',
    )

    // 手动推进轮询：前两次都是 pending，界面必须仍停在等待态而不是报错。
    await settingsUi.click('data-login-poll', 'workbuddy')
    assert.equal(settingsUi.texts().includes('登录失败'), false, 'pending 不能被渲染成登录失败')
    await settingsUi.click('data-login-poll', 'workbuddy')
    assert.equal(settingsUi.texts().includes('登录失败'), false, '连续 pending 仍然不是失败')
    // 第三次：上游放行，账号落盘并刷新。
    if (settingsUi.find('data-login-poll', 'workbuddy') !== null) {
      await settingsUi.click('data-login-poll', 'workbuddy')
    }
    assert.equal(
      settingsUi.texts().includes('已认证'),
      true,
      '授权完成后设置页必须显示已认证（而不是停在未认证）',
    )
    const polls = requestsTo(service, '/accounts/action').filter(
      (item) => item.body?.action === 'poll',
    )
    assert.equal(polls.length >= 3, true, '至少轮询三次：两次 pending、一次成功')
  } finally {
    await service.close()
  }
})

test('登录轮询：设置页在等待授权期间被关掉再打开，仍会按服务端 pending 续上轮询并自动变已认证', async () => {
  // 服务端把未完成的登录会话留在进程内（`/accounts` 的 `pending`），前端原本只在
  // 发起登录的那一次渲染里持有 loginId。关掉设置页再打开就等于丢掉它——用户已经
  // 在浏览器里扫完码，却没有任何组件再去问一次，界面永远停在「未认证」。
  const service = await startBazaar({
    initialized: false,
    authRequiredProviders: new Set(['workbuddy']),
  })
  try {
    const first = await bootScreen(service, 'settings')
    await first.click('data-login', 'workbuddy')
    // 关掉页面：卸载会停掉轮询定时器（真实宿主切走 slot 也是这条路径）。
    first.harness.mount(null)
    await first.settle()

    assert.equal(
      service.state.pendingLogins.workbuddy?.length,
      1,
      '登录会话仍在服务端挂起，这是重挂能续上的前提',
    )

    // 重新打开设置页：不点任何按钮，只靠 pending 恢复。
    const second = await bootScreen(service, 'settings')
    const recovered = second.find('data-login-poll', 'workbuddy')
    assert.notEqual(recovered, null, '重挂后应回到「等待授权」态而不是「未认证」')

    // 再等一轮定时器（1500ms）让轮询真正打出去并成功。
    await new Promise((resolve) => setTimeout(resolve, 1700))
    await second.settle()
    assert.equal(second.texts().includes('已认证'), true, '续上的轮询完成后必须自动变成已认证')
    const polls = requestsTo(service, '/accounts/action').filter(
      (item) => item.body?.action === 'poll',
    )
    assert.equal(polls.length >= 1, true, '重挂后必须真的发出轮询请求')
  } finally {
    await service.close()
  }
})

test('屏 A 与屏 B：零表单单凭证认证，且未认证时上浮面板与完整工作台均可就地一键完成认证并自动刷出列表', async () => {
  const service = await startBazaar({
    initialized: false,
    authRequiredProviders: new Set(['workbuddy']),
  })
  try {
    // 1. 屏 A 设置页：无区域下拉框，直接显示「未认证」+「立即登录认证」
    const settingsUi = await bootScreen(service, 'settings')
    assert.equal(settingsUi.find('data-region', 'workbuddy'), null, '不再渲染区域必选下拉框')
    assert.equal(settingsUi.texts().includes('未认证'), true)
    const settingsLoginBtn = settingsUi.find('data-login', 'workbuddy')
    assert.notEqual(settingsLoginBtn, null)
    assert.equal(settingsLoginBtn?.props.disabled, false)

    // 显式传非法 region 仍被服务端以 BAZAAR_PARAM_INVALID 拦截
    const bypass = await fetch(service.baseUrl + 'dsh-bazaar/providers/workbuddy/accounts/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'workbuddy', action: 'login', region: 'mars' }),
    })
    const bypassBody = (await bypass.json()) as { code?: string; field?: string }
    assert.equal(bypass.status, 400)
    assert.equal(bypassBody.code, 'BAZAAR_PARAM_INVALID')
    assert.equal(bypassBody.field, 'region')

    // 2. 屏 B 会话上浮面板：未认证时显示中文引导并提供就地「立即登录认证」，完成后自动拉出专家列表
    const composerUi = await bootScreen(service, 'composer', { sessionId: 's-inline-auth' })
    const expertPill = composerUi.tree.find(
      (node) => node.props['data-kind'] === 'expert' && node.type === 'button',
    )
    await composerUi.harness.fire(expertPill, 'onClick', {})
    await composerUi.settle()
    assert.equal(composerUi.texts().includes('WorkBuddy 专家库 尚未完成市场认证'), true)

    await composerUi.click('data-inline-login', 'workbuddy')
    assert.equal(composerUi.texts().includes('等待浏览器完成认证'), true)
    assert.equal(composerUi.texts().includes('https://www.codebuddy.cn/login?state=s1'), true)

    await composerUi.click('data-inline-poll', 'workbuddy')
    assert.equal(
      composerUi.texts().includes('数据工程师'),
      true,
      '就地认证完成后自动刷新出市场条目',
    )
  } finally {
    await service.close()
  }
})

test('屏 B：来源开关组可选（不是必填），全不选时给空态入口，且服务端接受空集', async () => {
  const service = await startBazaar()
  try {
    const ui = await bootScreen(service, 'session')
    const group = ui.find('aria-label', '本会话来源开关')
    assert.notEqual(group, null, '来源开关组要有可读名称')
    assert.equal(group?.props.role, 'group')
    assert.equal(group?.props['aria-required'], undefined, '开关组不得标 aria-required')
    assert.equal(
      ui.tree.findAll((node) => node.props['aria-required'] === 'true').length,
      0,
      '屏 B 没有任何必填字段',
    )

    // 开关是 `button role="switch"`：文字状态写在旁边，不只靠颜色。
    const switches = ui.tree.findAll((node) => node.props['data-provider-switch'] !== undefined)
    assert.equal(switches.length, 2, '每个已注册 provider 一个来源开关')
    assert.equal(switches[0]?.props.role, 'switch')
    assert.equal(switches[0]?.props['aria-checked'], 'false')
    assert.equal(ui.texts().includes('未选'), true, '开关要带文字状态')

    assert.equal(ui.texts().includes('尚未选择本会话的来源'), true, '全不选是合法空态')

    // 打开第一家：写入活跃集
    await ui.click('data-provider-switch', 'workbuddy')
    const writes = requestsTo(service, '/providers/active')
    assert.equal(writes.length >= 1, true)
    assert.deepEqual(writes.at(-1)?.body?.activeProviders, ['workbuddy'])

    // 再点一次关掉：回到空态，服务端接受空数组
    await ui.click('data-provider-switch', 'workbuddy')
    const afterClear = requestsTo(service, '/providers/active').at(-1)
    assert.deepEqual(afterClear?.body?.activeProviders, [], '清空是合法空态')
    assert.equal(ui.texts().includes('尚未选择本会话的来源'), true, '清空后回到空态')
    assert.equal(ui.texts().includes('当前使用'), false)
  } finally {
    await service.close()
  }
})

/** 找不到就是用例前提坏了：取控件的同时给出可读的失败信息。 */
function mustFind(ui: BootedUi, attr: string, value: string): UiNode {
  const node = ui.find(attr, value)
  assert.notEqual(node, null, '找不到控件 ' + attr + '=' + value)
  return node as UiNode
}

function mustDialog(ui: BootedUi, what: string): UiNode {
  const dialog = findDialog(ui)
  assert.notEqual(dialog, null, what)
  return dialog as UiNode
}

test('屏 B：多库分组并列、跨库同名冲突禁用安装、技能分区只列各库自己的技能市场', async () => {
  const service = await startBazaar()
  try {
    const ui = await bootScreen(service, 'session')
    // 来源开关是 `button role="switch"`：点一下即切换，不是勾选框的 onChange。
    await ui.click('data-provider-switch', 'workbuddy')
    await ui.click('data-provider-switch', 'demo')
    // 技能在「技能」页签下：工作台按域分页签，默认停在「专家」。
    await ui.click('data-domain-tab', 'skill')

    assert.equal(ui.texts().includes('WorkBuddy 专家库'), true)
    assert.equal(ui.texts().includes('示例库'), true)

    // 冲突：示例库里的 pdf 已由 WorkBuddy 安装 → 安装禁用 + 原因 + 查看已有安装
    assert.equal(ui.texts().includes('冲突'), true)
    const blocked = ui.tree.findAll(
      (node) =>
        node.kind === 'host' &&
        node.type === 'button' &&
        node.text.trim() === '安装' &&
        node.props.disabled === true,
    )
    assert.equal(blocked.length >= 1, true, '冲突条目的安装按钮必须禁用')
    assert.equal(
      ui.texts().includes('查看已有安装（已被 WorkBuddy 专家库 安装）'),
      true,
      '冲突要给「查看已有安装」入口并写明是谁装的',
    )
    assert.equal(ui.texts().includes('跨来源同名不覆盖'), true, '冲突说明要写清为什么不覆盖')
    const installCallsBefore = requestsTo(service, '/skill-install').length
    assert.equal(installCallsBefore, 0, '冲突条目点不动，也就不会发安装请求')

    // 记忆能力已下线：技能分区只列各库自己的技能市场，界面上不应再有任何记忆入口。
    assert.equal(
      ui.texts().includes('记忆'),
      false,
      '技能分区不该再出现「记忆市场」段落或「记忆」标签',
    )
    const skillTabs = ui.tree.findAll((node) => node.props['data-category-tab'] !== undefined)
    assert.equal(
      skillTabs.some((node) => node.text.trim() === '记忆能力'),
      false,
      '「记忆能力」分类标签必须已移除',
    )
    assert.equal(
      skillTabs.length > 0 && skillTabs.every((node) => node.text.trim() !== '记忆能力'),
      true,
    )

    // 服务端仍会拒绝越权安装：直接 POST 拿到 409，与界面禁用形成双重保障。
    const conflictResponse = await fetch(service.baseUrl + 'dsh-bazaar/skill-install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', providerId: 'demo', skillId: 'pdf', force: false }),
    })
    assert.equal(conflictResponse.status, 409)
    const conflictBody = (await conflictResponse.json()) as { code?: string }
    assert.equal(conflictBody.code, 'BAZAAR_SKILL_NAME_CONFLICT')
  } finally {
    await service.close()
  }
})

test('屏 B：单分区失败只红自己，重试只重发该库，搜索与分类只在本分区内筛', async () => {
  const service = await startBazaar({ failExperts: new Set(['demo']) })
  try {
    const ui = await bootScreen(service, 'session')
    await ui.click('data-provider-switch', 'workbuddy')
    await ui.click('data-provider-switch', 'demo')

    assert.equal(ui.texts().includes('只有这一家失败'), true, '失败分区要显示原因')
    assert.equal(ui.texts().includes('只有本分区报错'), true, '要说清影响面')
    assert.equal(ui.texts().includes('WorkBuddy 专家库 · 数据工程师'), true, '另一家照常显示条目')

    // 单库重试：只重发失败的那一家，带 provider=demo。
    service.state.failExperts.delete('demo')
    const retry = ui.find('data-retry-group', 'demo')
    assert.notEqual(retry, null)
    const before = requestsTo(service, '/experts').length
    await ui.harness.fire(retry, 'onClick', {})
    await ui.settle()
    const after = requestsTo(service, '/experts').slice(before)
    assert.equal(after.length, 1, '重试只发一次')
    assert.equal(after[0]?.search.get('provider'), 'demo', '且只重发失败那一家')
    assert.equal(ui.texts().includes('只有这一家失败'), false, '重试成功后错误消失')

    // 搜索与分类都是本地区间筛：不发新请求，也不把别的库卷进来。
    const search = ui.find('data-modal-search', 'true')
    assert.notEqual(search, null, '工作台要有统一的筛选框')
    const searchBefore = requestsTo(service, '/experts').length
    await ui.harness.type(mustFind(ui, 'data-modal-search', 'true'), '数据')
    await ui.settle()
    assert.equal(
      requestsTo(service, '/experts').length,
      searchBefore,
      '筛选是本地筛，敲字不该再请求一遍服务端',
    )
    assert.equal(ui.texts().includes('数据工程师'), true)

    const chipBefore = requestsTo(service, '/experts').length
    await ui.click('data-category-tab', 'eng')
    assert.equal(requestsTo(service, '/experts').length, chipBefore, '分类同样是本地筛')
    assert.equal(ui.texts().includes('数据工程师'), true, 'eng 分类下条目仍在')
  } finally {
    await service.close()
  }
})

test('屏 B：当前使用 / 已选 / 未启用来源三种态互相可区分，providerId 只读', async () => {
  const service = await startBazaar()
  try {
    const ui = await bootScreen(service, 'session')
    // 一家都没选时：不列任何条目，先给「尚未选择来源」这个可操作的空态。
    assert.equal(
      ui.texts().includes('尚未选择本会话的来源'),
      true,
      '未选来源要说明原因，而不是假装它在加载',
    )
    assert.equal(
      ui.texts().includes('勾选上方任意来源即可展示对应能力'),
      true,
      '未选不等于没有内容，要给可操作的下一步',
    )

    await ui.click('data-provider-switch', 'workbuddy')
    // 选中一家后：条目可选
    const choose = ui.tree.findAll(
      (node) => node.kind === 'host' && node.type === 'button' && node.text.trim() === '选择',
    )
    assert.equal(choose.length >= 1, true, '不禁用时给「选择」按钮')
    const selectRequests = requestsTo(service, '/select').length
    await ui.harness.fire(choose[0] ?? null, 'onClick', {})
    await ui.settle()
    assert.equal(requestsTo(service, '/select').length, selectRequests + 1)
    assert.equal(ui.texts().includes('当前使用'), true, '选中后要标「当前使用」')
    // 「已选/未选」这类字眼已从条目行移除：选中态靠「当前使用」标签 + 「退出」按钮表达，
    // 再叠一句「已选」等于同一件事说两遍。这里钉住「条目行不再出现独立的『已选』标记」。
    // （提示条里的「已选择 X」是动作回执，不是行内状态标记，不算。）
    const staleMarks = ui.tree.findAll(
      (node) => node.text.trim() === '已选' || node.text.trim() === '未选',
    )
    assert.deepEqual(
      staleMarks.map((node) => node.text.trim()),
      [],
      '选中态不该再出现「已选/未选」字样',
    )
    const chosen = ui.tree.findAll(
      (node) => node.kind === 'host' && node.type === 'button' && node.text.trim() === '退出',
    )
    assert.ok(chosen.length >= 1, '当前专家要给「退出」按钮，而不是只留一个禁用标记')
    assert.equal(chosen[0]?.props.disabled, false, '「退出」在非 busy 时可点')

    // providerId 以只读徽标出现（不是可编辑输入）
    const ids = ui.tree.findAll(
      (node) => node.props['data-kind'] === 'muted' && node.text.trim() === 'workbuddy',
    )
    assert.equal(ids.length >= 1, true, '分组头要有只读 providerId 徽标')
  } finally {
    await service.close()
  }
})

test('上浮面板：三个胶囊各自切换，搜索走本地筛，完整面板入口常驻', async () => {
  const service = await startBazaar()
  try {
    const ui = await bootScreen(service, 'composer')

    // 输入栏只留三个胶囊，顺序固定 expert / skill / connector（provider 入口已移除）。
    const pills = ui.tree.findAll(
      (node) => node.props['data-kind'] !== undefined && node.props['data-active'] !== undefined,
    )
    assert.deepEqual(
      pills.map((node) => node.props['data-kind']),
      ['expert', 'skill', 'connector'],
    )
    assert.equal(ui.find('data-popover-search', 'expert'), null, '未点胶囊时不展开面板')
    // 「完整面板」是常驻图标按钮，不占胶囊位。
    assert.notEqual(ui.find('aria-label', '打开能力集市完整面板'), null)

    // 一家都没选时：面板给引导空态，不请求条目列表。
    const before = requestsTo(service, '/experts').length
    await ui.click('data-kind', 'expert')
    assert.equal(ui.texts().includes('尚未选择会话来源'), true)
    assert.equal(requestsTo(service, '/experts').length, before, '没有活跃来源就不该发列表请求')

    // 选一家来源后展开专家：面板按来源过滤，条目出现。
    await ui.click('data-provider', 'workbuddy')
    await ui.settle()
    assert.notEqual(ui.find('data-popover-search', 'expert'), null)
    assert.equal(ui.texts().includes('数据工程师'), true, '选了来源后该库条目出现')

    // 搜索是本地筛：不发新请求。
    const searchBefore = requestsTo(service, '/experts').length
    await ui.harness.type(mustFind(ui, 'data-popover-search', 'expert'), '不存在')
    await ui.settle()
    assert.equal(requestsTo(service, '/experts').length, searchBefore, '输入不触发请求')
    assert.equal(ui.texts().includes('未找到匹配的专家'), true, '本地筛出空集要给空态')

    // 点同一个胶囊收起。
    await ui.click('data-kind', 'expert')
    assert.equal(ui.find('data-popover-search', 'expert'), null, '再次点击应收起面板')
  } finally {
    await service.close()
  }
})

test('胶囊技能计数读会话状态：首次渲染/切会话都显示 2，不需要点开技能浮层', async () => {
  const service = await startBazaar({ installedSkillCount: 2 })
  try {
    const ui = await bootScreen(service, 'composer')
    const pill = ui.find('data-kind', 'skill')
    assert.notEqual(pill, null, '技能胶囊必须存在')
    const node = pill as UiNode
    assert.equal(node.text.includes('技能'), true)
    assert.equal(
      node.text.includes('· 2'),
      true,
      '计数必须来自 /state.installedSkillCount，而不是市场域',
    )
    assert.equal(
      requestsTo(service, '/skill-market').length,
      0,
      '没点开技能浮层就不该请求技能市场；计数不能依赖域加载',
    )
  } finally {
    await service.close()
  }
})

test('上浮面板：新会话 initialized=false 自动激活已启用来源，选专家后可退出，报错不谎报空集', async () => {
  const service = await startBazaar({
    initialized: false,
    disabledProviders: new Set(['demo']),
    expertsHasMore: true,
    totalExperts: 100,
    customExperts: [
      expert('数据工程师', { categoryId: 'eng' }),
      expert('财报分析师', { categoryId: 'data' }),
    ],
  })
  try {
    const ui = await bootScreen(service, 'composer')
    // 自动激活了唯一启用的 workbuddy，不激活被全局禁用的 demo。
    assert.deepEqual(service.state.activeProviders, ['workbuddy'])

    // 点开专家胶囊立刻看到专家列表，不需要手动勾选来源。
    await ui.click('data-kind', 'expert')
    assert.equal(ui.texts().includes('数据工程师'), true)

    // 选择专家，再点退出按钮调用 /dsh-bazaar/off 成功退出。
    await ui.click('data-pick-expert', 'workbuddy:ex_数据工程师')
    assert.notEqual(ui.find('data-clear-current-expert', 'true'), null)
    const offBefore = requestsTo(service, '/off').length
    await ui.click('data-clear-current-expert', 'true')
    assert.equal(requestsTo(service, '/off').length, offBefore + 1)
    assert.equal(ui.find('data-clear-current-expert', 'true'), null)

    // 当市场有更多条（hasMore）时，按 Enter 触发服务端全库搜索。
    await ui.harness.type(mustFind(ui, 'data-popover-search', 'expert'), '财报')
    const beforeEnter = requestsTo(service, '/experts').length
    await ui.harness.fire(ui.find('data-popover-search', 'expert'), 'onKeyDown', { key: 'Enter' })
    await ui.settle()
    const afterEnter = requestsTo(service, '/experts').slice(beforeEnter)
    assert.equal(afterEnter.length >= 1, true, '有更多条目时按 Enter 必须发服务端查询')
    assert.equal(afterEnter.at(-1)?.search.get('query'), '财报')
    assert.equal(ui.texts().includes('财报分析师'), true)

    // 全部活跃库报错时必须呈现真实错误态，绝不谎报「未找到匹配的专家」。
    service.state.failExperts.add('workbuddy')
    await ui.click('data-reset-filters', 'expert').catch(() => {})
    await ui.harness.fire(ui.find('data-popover-search', 'expert'), 'onKeyDown', { key: 'Enter' })
    await ui.settle()
    assert.equal(ui.texts().includes('专家读取失败'), true)
    assert.equal(ui.texts().includes('未找到匹配的专家'), false)
  } finally {
    await service.close()
  }
})

test('上浮面板：安装技能提交真实 skill_id 而非 slug，本地已装专家行按 plugin 也能高亮选中态', async () => {
  const service = await startBazaar({
    initialized: false,
    disabledProviders: new Set(['demo']),
    installed: {},
    extraSkills: [
      {
        id: 'skill_987654321',
        slug: 'docx-tools',
        name: 'Docx 工具',
        description: '处理 Word 文档',
        source: 'skillMarket',
        installed: false,
      },
    ],
    customExperts: [
      {
        id: 'ai-agent-engineer',
        plugin: 'ai-agent-engineer',
        name: '程枢',
        description: 'AI Agent 工程师',
      },
    ],
    expert: {
      id: 'ex_zYK6DThTcjqH',
      plugin: 'ai-agent-engineer',
      providerId: 'workbuddy',
      displayName: '程枢',
    },
  })
  try {
    const ui = await bootScreen(service, 'composer')

    // 专家浮层里合并的本地行 id='ai-agent-engineer'，虽然与 currentExpert.id='ex_zYK6DThTcjqH' 不同，
    // 但同 provider 下 plugin 相同，必须高亮显示「当前使用」与「退出」。
    await ui.click('data-kind', 'expert')
    assert.equal(ui.texts().includes('当前使用'), true, 'plugin 匹配应高亮当前使用')
    assert.notEqual(ui.find('data-clear-expert', 'workbuddy'), null, '行内应出现退出按钮')

    // 切到技能浮层并点击安装 docx-tools：发往 /skill-install 的必须是真实 skill_id。
    await ui.click('data-kind', 'skill')
    await ui.click('data-install-skill', 'workbuddy:docx-tools')
    const installCalls = requestsTo(service, '/skill-install')
    assert.equal(installCalls.length, 1)
    assert.equal(installCalls[0]?.body?.skillId, 'skill_987654321')
  } finally {
    await service.close()
  }
})

test('屏 A：连接器按 stateKey 分流——能自连的给「连接」，端点没下发的只说清原因，不再给复制片段', async () => {
  const service = await startBazaar({
    connectorItems: [
      {
        id: 'notion',
        name: 'Notion',
        transport: 'http',
        tools: [{ name: 'search' }],
        stateKey: 'connectable',
        connected: false,
        mountable: true,
        state: { connected: false },
      },
      {
        id: 'wecom',
        name: '企业微信',
        transport: 'sse',
        tools: [],
        stateKey: 'needs-config',
        connected: false,
        mountable: false,
        state: { connected: false },
      },
      {
        id: 'wecom-cli',
        name: '企业微信托管',
        transport: 'sse',
        tools: [],
        stateKey: 'needs-config',
        connected: false,
        mountable: false,
        providerHosted: true,
        state: { connected: false },
      },
    ],
  })
  try {
    const ui = await bootScreen(service, 'settings')

    // ① 端点已下发：给「可连接」标签与「连接」按钮，不是「授权」。
    assert.equal(ui.texts().includes('可连接'), true, 'connectable 要标「可连接」')
    const connect = ui.find('data-connect-connector', 'workbuddy:notion')
    assert.notEqual(connect, null, 'connectable 行必须有「连接」按钮')
    assert.equal(
      ui.find('data-authorize-connector', 'workbuddy:notion'),
      null,
      '能自连的条目不该再给「授权」——豆包的令牌永远不回本机，那条路到不了可用状态',
    )

    // ② 端点没下发：只给「仅豆包内可用」，不给任何按钮——给了也连不上。
    assert.equal(
      ui.texts().includes('只能在豆包内使用'),
      true,
      '不可挂载的行要说清只能在豆包内使用',
    )
    assert.equal(
      ui.find('data-authorize-connector', 'workbuddy:wecom'),
      null,
      '没有 mcp_config 的条目不该给「授权」按钮',
    )

    // ②-2 云端托管不再出现在设置页：没有「显示云端托管」入口，也不占计数与列表。
    assert.equal(
      ui.find('data-connector-hosted', 'workbuddy'),
      null,
      '设置页不再给云端托管入口——不可操作的条目不该展示',
    )
    assert.equal(
      ui.texts().includes('企业微信托管'),
      false,
      'providerHosted 条目必须被过滤掉，不能出现在任何一行',
    )
    assert.equal(ui.texts().includes('豆包云端托管'), false)
    assert.equal(
      ui.texts().includes('已连接 0 · 可操作 2'),
      true,
      '计数要按过滤后的可操作条目算，云端 22 项不占名额',
    )

    // ③ 复制片段这类「让用户自己拼配置」的入口已经全删。
    assert.equal(
      ui.tree.findAll((node) => node.text.trim().includes('复制片段')).length,
      0,
      '「复制片段」是把配置拼装的活推回给用户，界面不该再有这个入口',
    )
    assert.equal(ui.tree.findAll((node) => node.text.trim().includes('复制配置片段')).length, 0)

    // ④ 点「连接」发的是 connect 动作（不是 authorize），成功后刷新该库连接器。
    const before = requestsTo(service, '/connectors/action').length
    await ui.click('data-connect-connector', 'workbuddy:notion')
    const after = requestsTo(service, '/connectors/action')
    assert.equal(after.length, before + 1, '点「连接」必须发一次连接器动作')
    assert.equal(after.at(-1)?.body?.action, 'connect')
    assert.equal(after.at(-1)?.body?.id, 'notion')
    assert.equal(ui.texts().includes('已连接，连接器已挂进宿主 MCP'), true)

    // ⑤ 端点要令牌时弹同一个令牌表单，而不是把 400 直接甩给用户。
    service.state.connectOutcome = 'needs-token'
    await ui.click('data-connect-connector', 'workbuddy:notion')
    assert.notEqual(
      ui.find('data-connector-token-submit', 'notion'),
      null,
      'provider 回 needsToken 时必须弹出令牌表单',
    )
  } finally {
    await service.close()
  }
})

test('屏 A：defaultProvider 为空串时不误报未注册警告，配置未知 id 时如实提示', async () => {
  const emptyDefault = await startBazaar({ defaultProvider: '' })
  try {
    const ui = await bootScreen(emptyDefault, 'settings')
    assert.equal(
      ui.texts().includes('未注册：已回落为首个已注册的专家库'),
      false,
      '未配置默认专家库（空串）不得显示未注册错误提示',
    )
  } finally {
    await emptyDefault.close()
  }

  const missingDefault = await startBazaar({ defaultProvider: 'ghost-lib' })
  try {
    const ui = await bootScreen(missingDefault, 'settings')
    assert.equal(
      ui.texts().includes('默认专家库 ghost-lib 未注册'),
      true,
      '显式配置了未注册的 defaultProvider 时必须给出纠正提示',
    )
  } finally {
    await missingDefault.close()
  }
})

test('屏 B 胶囊：卸载技能必须先过确认框，取消不发请求、确认才发一次', async () => {
  const service = await startBazaar({
    initialized: false,
    disabledProviders: new Set(['demo']),
    // 夹具里 pdf 技能已装（`installed.pdf`），行 id 与 slug 都是 `pdf`。
    // 「slug 优先于市场 id」这条判据由 `test/client-skill-actions.test.ts` 单测覆盖，
    // 这里只验确认框这道闸。
    installed: { pdf: 'workbuddy' },
  })
  try {
    const ui = await bootScreen(service, 'composer')
    await ui.click('data-kind', 'skill')

    const uninstall = await ui.waitFor('data-uninstall-skill', 'workbuddy:pdf')
    assert.notEqual(uninstall, null, '已安装的技能行必须有「卸载」入口')
    await ui.harness.fire(uninstall, 'onClick', {})
    await ui.settle()

    const dialog = mustDialog(ui, '卸载会删磁盘目录，必须先弹确认')
    assert.equal(dialog.text.includes('卸载技能'), true, '确认框标题要说明动作')
    assert.equal(
      dialog.text.includes('.dsh/skills/pdf/'),
      true,
      '确认文案要写出真正会被删的目录（按 slug，不是市场 id）',
    )

    // 取消：一个字节都不动。
    const cancel = findDialogButton(ui, '取消')
    assert.notEqual(cancel, null)
    await ui.harness.fire(cancel, 'onClick', {})
    await ui.settle()
    assert.equal(requestsTo(service, '/skill-uninstall').length, 0, '取消后不得发出卸载请求')
    assert.notEqual(ui.find('data-uninstall-skill', 'workbuddy:pdf'), null, '行还在')

    // 确认：发一次，且 slug 是磁盘目录名。
    await ui.harness.fire(ui.find('data-uninstall-skill', 'workbuddy:pdf'), 'onClick', {})
    await ui.settle()
    await ui.click('data-confirm', 'uninstall-skill')
    await ui.settle()
    const calls = requestsTo(service, '/skill-uninstall')
    assert.equal(calls.length, 1, '确认后只发一次')
    assert.equal(calls[0]?.body?.slug, 'pdf', '卸载按 slug 定位目录，不能拿市场 id 去删')
  } finally {
    await service.close()
  }
})

test('屏 B 胶囊：已连接连接器给「断开」，且断开必须先过确认框（两屏共用同一判定）', async () => {
  // 这块此前零覆盖：`RowActions` 的已连接分支只给「停用」，没有任何断开入口，
  // 而 `docs/connector-market.md` 的权限矩阵写的是「主按钮 本会话停用 / 次按钮 断开」。
  // 判定收敛到 `connectorActionPlan()` 之后两屏同时拿到断开，这里守屏 B 的那一半。
  const service = await startBazaar({
    initialized: false,
    disabledProviders: new Set(['demo']),
    connectorItems: [
      {
        id: 'notion',
        name: 'Notion',
        transport: 'http',
        tools: [{ name: 'search' }],
        stateKey: 'connected',
        connected: true,
        mountable: true,
        state: { connected: true },
      },
      {
        id: 'figma',
        name: 'Figma',
        transport: 'http',
        tools: [],
        stateKey: 'connectable',
        connected: false,
        mountable: true,
        state: { connected: false },
      },
    ],
  })
  try {
    const ui = await bootScreen(service, 'composer')
    await ui.click('data-kind', 'connector')

    // ① 已连接行：主按钮是「停用」（本会话级），次按钮是「断开」（真卸挂载）。
    const disconnect = await ui.waitFor('data-disconnect-connector', 'workbuddy:notion')
    assert.notEqual(disconnect, null, '已连接的连接器必须给「断开」——这是权限矩阵里的次按钮')
    assert.equal(disconnect?.text.trim(), '断开')
    assert.notEqual(ui.find('data-toggle-connector', 'notion'), null, '主按钮仍是本会话「停用」')

    // ② 可连接行不该冒出断开：两个动作的语义差一层（一个挂端点、一个卸挂载）。
    assert.equal(
      ui.find('data-disconnect-connector', 'workbuddy:figma'),
      null,
      '可连接的行不能给「断开」——它本来就还没挂上',
    )

    // ③ 断开是不可逆的（卸挂载 + 删令牌），点一下必须只弹确认框，不发请求。
    const before = requestsTo(service, '/connectors/action').length
    await ui.harness.fire(disconnect, 'onClick', {})
    await ui.settle()
    const dialog = mustDialog(ui, '断开必须先弹确认框')
    assert.equal(dialog.text.includes('断开连接器'), true, '确认框标题要说明动作')
    assert.equal(dialog.text.includes('Notion'), true, '确认文案要写出是哪一条连接器')
    assert.equal(
      requestsTo(service, '/connectors/action').length,
      before,
      '只弹确认框、还没点确认时不得发请求',
    )

    // ④ 取消：一个字节都不动。
    const cancel = findDialogButton(ui, '取消')
    assert.notEqual(cancel, null)
    await ui.harness.fire(cancel, 'onClick', {})
    await ui.settle()
    assert.equal(requestsTo(service, '/connectors/action').length, before, '取消后不得发出断开请求')

    // ⑤ 确认：发一次 disconnect，动作名与 id 都要对。
    await ui.harness.fire(ui.find('data-disconnect-connector', 'workbuddy:notion'), 'onClick', {})
    await ui.settle()
    await ui.click('data-confirm', 'disconnect-connector')
    await ui.settle()
    const writes = requestsTo(service, '/connectors/action').slice(before)
    assert.equal(writes.length, 1, '确认后只发一次断开')
    assert.equal(writes[0]?.body?.action, 'disconnect')
    assert.equal(writes[0]?.body?.id, 'notion')
    assert.equal(ui.texts().includes('已断开连接器'), true, '成功后要说清结果')

    // ⑥ 幂等成功（本来就没挂载）不能报成失败——provider 回 `removed:false`。
    service.state.disconnectOutcome = 'absent'
    await ui.harness.fire(ui.find('data-disconnect-connector', 'workbuddy:notion'), 'onClick', {})
    await ui.settle()
    await ui.click('data-confirm', 'disconnect-connector')
    await ui.settle()
    assert.equal(
      ui.texts().includes('本来就没有挂载'),
      true,
      'removed:false 是幂等成功，不能说成失败',
    )
  } finally {
    await service.close()
  }
})

test('屏 B：面板状态读不到时整屏说出来，且重试只重发一次状态请求', async () => {
  const service = await startBazaar({ failState: true })
  try {
    const ui = await bootScreen(service, 'session')
    const stateCalls = () =>
      service.state.requests.filter((item) => item.pathname === '/dsh-bazaar/state')

    // 失败态必须自己说出来：文案、角色、重试入口三样都要在。
    assert.equal(ui.texts().includes('会话面板读取失败'), true, '失败原因要显示在界面上')
    assert.equal(ui.texts().includes('状态读取失败：上游 503'), true, '要带上服务端给的原因')
    const banner = ui.find('data-panel-error', 'true')
    assert.notEqual(banner, null, '失败横幅要能被定位')
    assert.equal(banner?.props.role, 'alert', '失败横幅要能被告知给读屏')
    assert.equal(ui.texts().includes('分类已退回内置表'), true, '要说清影响面：分类退回了内置表')

    // 分类仍然可用，但必须带着失败提示——否则用户会以为这家库只有这几个分类。
    const callsBeforeRetry = stateCalls().length
    assert.equal(callsBeforeRetry >= 1, true)

    // 重试：只重发一次状态请求，成功后横幅消失。
    service.state.failState = false
    await ui.harness.fire(ui.find('data-panel-retry', 'true'), 'onClick', {})
    await ui.settle()
    assert.equal(stateCalls().length, callsBeforeRetry + 1, '重试只重发一次状态请求')
    assert.equal(ui.find('data-panel-error', 'true'), null, '成功后横幅要消失')
    assert.equal(ui.texts().includes('会话面板读取失败'), false, '成功后错误文案要消失')
  } finally {
    await service.close()
  }
})
