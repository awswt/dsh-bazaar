/**
 * 会话级隔离与对话栏自适应收纳回归测试（含反向控制）。
 *
 * 覆盖四条核心不变量：
 * 1. 市场技能安装落入插件私有缓存、按会话独立挂载与停用，新会话绝不继承旧会话技能。
 * 2. 连接器存量 patch 条目 ID（`mcp-bz_*`）与 `bz-*` 双向识别，新写入统一用 `bz-*`。
 * 3. 已保存凭据的连接器默认视为已授权；`mcp__bz_*__*` 托管工具按会话白名单隔离门控。
 * 4. 对话栏胶囊随可用宽度平滑收敛进 `···` 并在拉宽后恢复展开。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

import {
  createConnectorProvisioner,
  entryIdFor,
  serverNameFor,
} from '../dist/core/connector-provision.js'
import { createActionRunner } from '../dist/core/actions.js'
import {
  createConnectorController,
  type ConnectorToolsServiceLike,
} from '../dist/core/connectors.js'
import { createOAuthSessions } from '../dist/core/oauth-session.js'
import { SessionManager, type SessionAgent } from '../dist/core/session.js'
import type { SkillProvider } from '../dist/core/skill-providers.js'
import { createDoubaoConnectors } from '../dist/providers/doubao/connectors.js'
import { describeConnector } from '../dist/providers/doubao/connectors-shared.js'
import { createDoubaoSkills } from '../dist/providers/doubao/skills.js'
import { createConnectorStore } from '../dist/providers/workbuddy/connector-store.js'
import type { PlainObject } from '../dist/types/common.js'
import { tempDir } from './temp.ts'
import { createDocument, createHarness, loadClientModule } from './ui-harness.ts'

test('技能会话级隔离：落入私有缓存、按会话独立启用/移除且不污染工作区 .dsh/skills', async () => {
  const dataDir = await tempDir('bz-skill-iso-data-')
  const workspace = await tempDir('bz-skill-iso-ws-')
  const localSkillsDir = await tempDir('bz-skill-iso-local-')
  const slug = 'dingtalk-operations'
  await mkdir(path.join(localSkillsDir, slug), { recursive: true })
  await writeFile(
    path.join(localSkillsDir, slug, 'SKILL.md'),
    '---\nname: dingtalk-operations\ndescription: 钉钉机器人通知\n---\n\n# 钉钉\n',
    'utf8',
  )

  const doubaoSkills = createDoubaoSkills({
    http: {
      async post(route) {
        if (route.endsWith('/manage/get_detail')) {
          return {
            ok: true,
            data: {
              data: {
                skill: { skill_id: 'skill_dingtalk', name: slug, version: '1.0.0' },
                skill_markdown: '---\nname: dingtalk-operations\n---\n# 钉钉\n',
              },
            },
          }
        }
        return { ok: true, data: { data: {} } }
      },
    },
    paths: { localSkillsDir },
  })

  // 登记每个会话自己的 agent-scoped skill provider。
  const providersBySession = new Map<string, SkillProvider[]>()
  const makeAgent = (id: string): SessionAgent => {
    const list: SkillProvider[] = []
    providersBySession.set(id, list)
    return {
      id,
      session: { header: { cwd: workspace } },
      ctx: {
        plugin(pluginFn: unknown, config: unknown) {
          const fakeAgentCtx = {
            systemPrompt: { section() {} },
            skills: {
              registerProvider(factory: (ctrl: { invalidate: () => void }) => SkillProvider) {
                const provider = factory({ invalidate() {} })
                list.push(provider)
              },
            },
          }
          ;(pluginFn as (c: unknown, cfg: unknown) => void)(fakeAgentCtx, config)
          return {
            dispose() {
              list.length = 0
            },
          }
        },
      },
    }
  }

  const agentA = makeAgent('sess-test-a')
  const agentB = makeAgent('sess-new-b')
  const agentsMap = new Map<string, SessionAgent>([
    [agentA.id, agentA],
    [agentB.id, agentB],
  ])

  const sessions = new SessionManager({
    ctx: {
      agents: {
        get: (id) => agentsMap.get(id),
        list: () => [...agentsMap.values()],
      },
      skills: {
        async list() {
          return []
        },
        async snapshot() {
          return { skills: [], complete: true }
        },
        async get() {
          return undefined
        },
      },
    },
    config: { dataDir },
  })

  const cacheRoot = sessions.skillsCacheDir('doubao')
  assert.ok(cacheRoot !== undefined)
  const installed = await doubaoSkills.installSkill({
    skillId: 'skill_dingtalk',
    workspace,
    skillsRootDir: cacheRoot,
  })
  assert.equal(installed.ok, true)
  if (!installed.ok) return

  // 反向控制：绝不写入工作区全局目录 `.dsh/skills/`。
  assert.equal(
    existsSync(path.join(workspace, '.dsh', 'skills', slug)),
    false,
    '市场技能必须写入私有缓存，禁止写入工作区全局 .dsh/skills/',
  )
  assert.equal(existsSync(path.join(installed.installedPath, 'SKILL.md')), true)

  // 仅在会话 A 启用技能。
  await sessions.enableMarketSkill(agentA.id, 'doubao', {
    slug,
    skillId: 'skill_dingtalk',
    name: '钉钉',
    displayName: '钉钉',
    description: '钉钉机器人通知',
    path: installed.installedPath,
  })
  await sessions.onAgentCreated(agentB)

  const listA = await sessions.listMarketSkills(agentA.id)
  const listB = await sessions.listMarketSkills(agentB.id)
  assert.equal(listA.length, 1, '会话 A 应有 1 个市场技能')
  assert.equal(listB.length, 0, '新会话 B 必须为 0，绝不继承会话 A 的技能')

  // 验证 agent 作用域内的技能提供器也严格隔离。
  const marketProviderA = (providersBySession.get(agentA.id) ?? []).find((p) =>
    p.name.startsWith('bazaar-market-skills-'),
  )
  assert.ok(marketProviderA !== undefined, '会话 A 应挂载市场技能 provider')
  const listedCandidates = await marketProviderA.list()
  assert.equal(listedCandidates.candidates.length, 1)
  assert.equal(listedCandidates.candidates[0]?.name, slug)
  assert.equal(listedCandidates.candidates[0]?.resourceBase?.path, installed.installedPath)
  const detail = await marketProviderA.get({ name: slug })
  assert.match(detail?.content ?? '', /钉钉/)

  assert.equal(
    (providersBySession.get(agentB.id) ?? []).length,
    0,
    '新会话 B 不应挂载任何市场技能 provider',
  )

  // 会话 A 移除技能后，私有缓存目录保留且会话 A 归零。
  const removed = await sessions.disableMarketSkill(agentA.id, 'doubao', slug)
  assert.equal(removed.removed, true)
  assert.equal((await sessions.listMarketSkills(agentA.id)).length, 0)
  assert.equal(
    existsSync(path.join(installed.installedPath, 'SKILL.md')),
    true,
    '会话级移除不得删掉私有缓存文件，避免影响其他会话',
  )
})

test('连接器存量条目 ID 兼容（mcp-bz_*）与已存凭据默认已授权', async () => {
  const root = await tempDir('bz-conn-legacy-')
  const patchPath = path.join(root, 'cordis.patch.yml')
  await writeFile(patchPath, '[]\n', 'utf8')

  const serverName = serverNameFor('doubao', '360760321538')
  const canonicalId = entryIdFor('doubao', '360760321538')
  const legacyPatchId = 'mcp-' + serverName
  assert.equal(legacyPatchId, 'mcp-bz_doubao-360760321538')

  // 模拟 DSH 重启后 loader 只挂着旧版 patch 写入的 `mcp-bz_doubao-360760321538`。
  const loaderEntries = new Map<string, { options: { config: PlainObject; disabled: boolean } }>([
    [legacyPatchId, { options: { config: { serverName, transport: 'stdio' }, disabled: false } }],
  ])
  const provisioner = createConnectorProvisioner({
    patchPath,
    ctx: {
      get(name) {
        if (name === 'loader') {
          return {
            resolve(id: string) {
              const hit = loaderEntries.get(id)
              if (hit === undefined) throw new Error('missing ' + id)
              return hit
            },
            create(entry: { id: string; config: PlainObject; disabled: boolean }) {
              loaderEntries.set(entry.id, {
                options: { config: entry.config, disabled: entry.disabled },
              })
            },
            update(id: string, next: { config?: PlainObject; disabled?: boolean }) {
              const prev = loaderEntries.get(id)
              if (prev !== undefined) {
                loaderEntries.set(id, {
                  options: {
                    config: next.config ?? prev.options.config,
                    disabled: next.disabled ?? prev.options.disabled,
                  },
                })
              }
            },
            remove(id: string) {
              loaderEntries.delete(id)
            },
          }
        }
        if (name === 'tools') {
          return {
            definitions: () => [
              { name: `mcp__${serverName}__list_files` },
              { name: `mcp__${serverName}__search_files` },
            ],
          }
        }
        return undefined
      },
    },
  })

  // 用新规范 ID `bz-doubao-360760321538` 查询时必须识别出存量 `mcp-bz_doubao-360760321538`。
  const stat = provisioner.status([canonicalId])
  assert.deepEqual(stat.mounted, [canonicalId])
  assert.deepEqual(stat.missing, [])

  // 即使未挂载、但宿主 credentials 已存有凭据，豆包连接器也必须默认标记为已授权（session-disabled）。
  const baiduItem = {
    connector_id: '360760321538',
    name: '百度网盘 Oauth',
    display_name: '百度网盘 Oauth',
    display_description: '百度网盘 MCP',
    auth_type: 2,
    type: 1,
    mcp_config: {
      transport_type: 1,
      endpoint: 'https://mcp-pan.baidu.com/sse',
      headers: {},
    },
  }
  const doubao = createDoubaoConnectors({
    http: {
      async post(route) {
        if (route.endsWith('/store/list_plugin')) {
          return {
            ok: true,
            data: {
              data: {
                plugins: {
                  items: [{ plugin_id: 'p1', display_name: '百度网盘', connectors: [baiduItem] }],
                  has_more: false,
                  next_page_token: '',
                },
              },
            },
          }
        }
        return { ok: true, data: { data: { items: [] } } }
      },
    },
    credentials: {
      async describe(ref) {
        return {
          configured: ref === 'BAZAAR_DOUBAO_360760321538_TOKEN',
          source: 'credentials.yaml',
          writable: true,
        }
      },
      async write() {
        return { ok: true }
      },
    },
    sessionEnabledFor: (sid) => sid === 'sess-a',
  })

  const freshSession = await doubao.listConnectors({ sessionId: 'sess-new' })
  assert.equal(freshSession.ok, true)
  if (!freshSession.ok) return
  const baiduNew = freshSession.items.find((item) => item.id === '360760321538')
  assert.ok(baiduNew !== undefined)
  assert.equal(baiduNew.authorized, true, '已保存凭据的连接器必须默认视为已授权')
  assert.equal(baiduNew.credentialReady, true)
  assert.equal(baiduNew.stateKey, 'session-disabled', '新会话默认停用但不要求重新授权')
})

test('连接器会话门控：mcp__bz_*__* 托管工具仅对启用会话放行，新会话自动 deny', async () => {
  const root = await tempDir('bz-conn-gate-iso-')
  const profileDir = path.join(root, 'profile')
  const dataDir = path.join(root, 'data')
  await mkdir(profileDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const patchFile = path.join(profileDir, 'cordis.patch.yml')
  await writeFile(patchFile, '[]\n', 'utf8')

  const sessions = new SessionManager({
    ctx: {},
    config: { dataDir },
  })

  const pluginTools: ConnectorToolsServiceLike = {
    schemas: () => [
      { name: 'mcp__bz_doubao-360760321538__list_files' },
      { name: 'mcp__bz_doubao-360760321538__download' },
      { name: 'windows_click' },
    ],
  }
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const controller = createConnectorController(
    {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
      },
      get(name: string) {
        return name === 'tools' ? pluginTools : undefined
      },
    },
    {
      profileDir,
      dataDir,
      patchFile,
      sessionStore: {
        read: (sid) => sessions.readDisabledConnectors(sid),
        write: (sid, ids) => sessions.writeDisabledConnectors(sid, ids),
      },
      sessionEnabledStore: {
        read: (sid) => sessions.readEnabledConnectors(sid),
        write: (sid, ids, servers) => sessions.writeEnabledConnectors(sid, ids, servers),
      },
    },
  )
  controller.init()

  const restrictA: string[][] = []
  const restrictB: string[][] = []
  const agentA = {
    id: 'sess-a',
    ctx: {
      get: (name: string) =>
        name === 'tools'
          ? {
              restrict(patch: { deny?: string[] }) {
                restrictA.push((patch.deny ?? []).slice().sort())
                return () => {
                  restrictA.push(['__disposed__'])
                }
              },
            }
          : undefined,
    },
  }
  const agentB = {
    id: 'sess-b',
    ctx: {
      get: (name: string) =>
        name === 'tools'
          ? {
              restrict(patch: { deny?: string[] }) {
                restrictB.push((patch.deny ?? []).slice().sort())
                return () => {
                  restrictB.push(['__disposed__'])
                }
              },
            }
          : undefined,
    },
  }

  const preStep = handlers.get('agent/pre-step')?.[0]
  assert.ok(preStep !== undefined)

  // 仅在会话 A 启用百度网盘连接器。
  await controller.setSessionConnectorEnabled(
    'sess-a',
    '360760321538',
    true,
    'bz_doubao-360760321538',
  )

  await preStep({ agent: agentA, messages: [] }, () => {})
  await preStep({ agent: agentB, messages: [] }, () => {})

  assert.deepEqual(restrictA, [], '已启用的会话 A 应放行百度网盘工具')
  assert.deepEqual(
    restrictB,
    [['mcp__bz_doubao-360760321538__download', 'mcp__bz_doubao-360760321538__list_files']],
    '未启用的新会话 B 必须把托管连接器工具全部 deny，同时不误伤 windows_click',
  )

  // 会话 A 停用后立刻 deny，无需重启。
  await controller.setSessionConnectorEnabled('sess-a', '360760321538', false)
  await preStep({ agent: agentA, messages: [] }, () => {})
  assert.deepEqual(restrictA.at(-1), [
    'mcp__bz_doubao-360760321538__download',
    'mcp__bz_doubao-360760321538__list_files',
  ])
  controller.dispose()
})

test('对话栏自适应缩放：宽屏全展开、中等宽度收纳超出项进 ···、窄屏全收纳、拉宽自动恢复', async () => {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, { document, window: {} })
  const internals = loaded.exports.__internals

  const estimate = internals.estimatePillMeasure as (spec: {
    id: string
    label: string
    sub: string
    count: number
  }) => { id: string; fullWidth: number; compactWidth: number; bareWidth: number }
  const plan = internals.planComposerOverflow as (
    budget: number | null,
    measures: ReturnType<typeof estimate>[],
  ) => {
    visibleIds: string[]
    overflowIds: string[]
    showFullBtn: boolean
    showMoreBtn: boolean
    subMode: string
  }
  const measureBudget = internals.measureComposerBudget as (node: unknown) => number | null
  assert.equal(typeof internals.useComposerResponsive, 'function')
  assert.equal(measureBudget(null), null, '无 DOM 时优雅退回 null（全展开）')

  const measures = [
    estimate({ id: 'expert', label: '专家', sub: '数据分析师', count: 1 }),
    estimate({ id: 'skill', label: '技能', sub: '1', count: 1 }),
    estimate({ id: 'connector', label: '连接器', sub: '', count: 0 }),
  ]

  // 1. 离线/无测量预算 → 默认全展开。
  const offline = plan(null, measures)
  assert.deepEqual(offline.visibleIds, ['expert', 'skill', 'connector'])
  assert.equal(offline.showFullBtn, true)
  assert.equal(offline.showMoreBtn, false)

  // 2. 充足宽屏（420px）→ 全展开且副标题完整。
  const wide = plan(420, measures)
  assert.deepEqual(wide.visibleIds, ['expert', 'skill', 'connector'])
  assert.deepEqual(wide.overflowIds, [])
  assert.equal(wide.showFullBtn, true)
  assert.equal(wide.subMode, 'full')

  // 3. 含兄弟按钮（AI 控制电脑 + 右侧额度/优化/模型）的典型剩余宽度（220px）→ 自动收纳连接器与完整面板进 ···。
  const medium = plan(220, measures)
  assert.equal(medium.showMoreBtn, true)
  assert.equal(medium.showFullBtn, false)
  assert.equal(medium.visibleIds.length >= 1 && medium.visibleIds.length < 3, true)
  assert.equal(medium.overflowIds.includes('connector'), true)

  // 4. 极窄窗口（40px）→ 全部收纳进单枚 ··· 按钮，零换行、零裁切。
  const narrow = plan(40, measures)
  assert.deepEqual(narrow.visibleIds, [])
  assert.deepEqual(narrow.overflowIds, ['expert', 'skill', 'connector'])
  assert.equal(narrow.showMoreBtn, true)

  // 5. 窗口再次拉宽回 420px → 同步自动恢复全展开。
  const expandedAgain = plan(420, measures)
  assert.deepEqual(expandedAgain, wide)
})

test('measureComposerBudget：穿透多层 display:contents 包装层精准扣减兄弟插件与右侧发送区宽度', async () => {
  interface FakeNode {
    clientWidth: number
    parentElement: FakeNode | null
    children: FakeNode[]
    style: {
      display: string
      visibility: string
      paddingLeft: string
      paddingRight: string
      columnGap: string
      gap: string
    }
    rectWidth: number
    getBoundingClientRect: () => { width: number }
  }
  const makeNode = (opts: {
    clientWidth?: number
    rectWidth?: number
    display?: string
    visibility?: string
    pad?: number
    gap?: number
  }): FakeNode => {
    const node: FakeNode = {
      clientWidth: opts.clientWidth ?? 0,
      parentElement: null,
      children: [],
      style: {
        display: opts.display ?? 'flex',
        visibility: opts.visibility ?? 'visible',
        paddingLeft: String(opts.pad ?? 0) + 'px',
        paddingRight: String(opts.pad ?? 0) + 'px',
        columnGap: String(opts.gap ?? 0) + 'px',
        gap: String(opts.gap ?? 0) + 'px',
      },
      rectWidth: opts.rectWidth ?? opts.clientWidth ?? 0,
      getBoundingClientRect() {
        return { width: node.rectWidth }
      },
    }
    return node
  }
  const append = (parent: FakeNode, child: FakeNode): FakeNode => {
    child.parentElement = parent
    parent.children.push(child)
    return child
  }

  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, {
    document,
    window: {
      getComputedStyle(el: FakeNode) {
        return el.style
      },
    },
  })
  const measureBudget = loaded.exports.__internals.measureComposerBudget as (
    node: unknown,
  ) => number | null

  // 真实 DSH 结构：.row(856) > [.tools(gap 12) > [add(28), hidden(none), modes(100), slot(contents) > [dwmcHost(contents) > dwmcPill(116), bzHost(314)]], trailing(260)]
  const row = makeNode({ clientWidth: 856, pad: 8, gap: 12 })
  const tools = append(row, makeNode({ clientWidth: 594, gap: 12 }))
  append(tools, makeNode({ rectWidth: 28, display: 'grid' }))
  append(tools, makeNode({ rectWidth: 0, display: 'none' }))
  append(tools, makeNode({ rectWidth: 100 }))
  const slotWrapper = append(tools, makeNode({ rectWidth: 0, display: 'contents' }))
  const dwmcHost = append(slotWrapper, makeNode({ rectWidth: 0, display: 'contents' }))
  append(dwmcHost, makeNode({ rectWidth: 116 }))
  const bzHost = append(slotWrapper, makeNode({ rectWidth: 314 }))
  append(row, makeNode({ rectWidth: 260 }))

  // rowInner(856-16=840) - otherTools(28+100+116=244) - toolsGap(12*3=36) - trailing(260) - rowGap(12) - safety(12) = 276
  assert.equal(
    measureBudget(bzHost),
    276,
    '必须穿透两层 display:contents 扣减 AI 控制电脑与右侧区域',
  )

  // 窗口拉窄到 580px 时，预算同步降至 0，绝不虚高放行导致换行。
  row.clientWidth = 580
  assert.equal(measureBudget(bzHost), 0)

  // 反向控制：普通无 display:contents 结构同样正常测量。
  const plainRow = makeNode({ clientWidth: 700, pad: 10, gap: 10 })
  const plainTools = append(plainRow, makeNode({ clientWidth: 400, gap: 8 }))
  append(plainTools, makeNode({ rectWidth: 30 }))
  const plainHost = append(plainTools, makeNode({ rectWidth: 200 }))
  append(plainRow, makeNode({ rectWidth: 200 }))
  // (700-20) - 30 - 8 - 200 - 10 - 12 = 420
  assert.equal(measureBudget(plainHost), 420)
})

test('豆包标准 OAuth 并发轮询防重入与晚到幂等，且绝不穿透豆包上游报错', async () => {
  const oauthSessions = createOAuthSessions()
  let upstreamStatusCalls = 0
  let tokenExchangeCalls = 0
  const sessionConnectEvents: Array<{ sid: string; cid: string }> = []
  const savedTokens = new Map<string, string>()

  const notionItem = {
    connector_id: '356238339842',
    name: 'Notion',
    display_name: 'Notion',
    display_description: 'Notion MCP',
    auth_type: 2,
    type: 1,
    mcp_config: {
      transport_type: 1,
      endpoint: 'https://mcp.notion.com/mcp',
      headers: {},
    },
  }

  const fakeFetch = (async (input: string | URL) => {
    const url = String(input)
    if (url.includes('/.well-known/oauth-protected-resource')) {
      return new Response(
        JSON.stringify({
          resource: 'https://mcp.notion.com/mcp',
          authorization_servers: ['https://mcp.notion.com'],
          scopes_supported: ['read'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    if (url.includes('/.well-known/oauth-authorization-server')) {
      return new Response(
        JSON.stringify({
          issuer: 'https://mcp.notion.com',
          authorization_endpoint: 'https://mcp.notion.com/oauth/authorize',
          token_endpoint: 'https://mcp.notion.com/oauth/token',
          registration_endpoint: 'https://mcp.notion.com/oauth/register',
          code_challenge_methods_supported: ['S256'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    if (url.includes('/oauth/register')) {
      return new Response(JSON.stringify({ client_id: 'cid-notion' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.includes('/oauth/token')) {
      tokenExchangeCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 40))
      return new Response(
        JSON.stringify({ access_token: 'tok-notion-ok', token_type: 'Bearer', expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 401 })
  }) as typeof globalThis.fetch

  const doubao = createDoubaoConnectors({
    http: {
      async post(route) {
        if (route.endsWith('/store/list_plugin')) {
          return {
            ok: true,
            data: {
              data: {
                plugins: {
                  items: [
                    { plugin_id: 'p-notion', display_name: 'Notion', connectors: [notionItem] },
                  ],
                  has_more: false,
                  next_page_token: '',
                },
              },
            },
          }
        }
        if (route.endsWith('/connector/oauth/status')) {
          upstreamStatusCalls += 1
          return {
            ok: false,
            code: 'BAZAAR_UPSTREAM',
            message: '710010702',
            upstreamCode: 710010702,
          }
        }
        return { ok: true, data: { data: { items: [] } } }
      },
    },
    oauthSessions,
    redirectUriFor: () => 'http://127.0.0.1:3978/dsh-bazaar/oauth/callback',
    fetchImpl: fakeFetch,
    credentials: {
      async describe(ref) {
        return { configured: savedTokens.has(ref), source: 'test', writable: true }
      },
      async write(ref, value) {
        savedTokens.set(ref, String(value ?? ''))
        return { ok: true }
      },
    },
    provisioner: {
      serverNameFor: (_p, id) => 'bz_doubao-' + String(id),
      buildEntry: ({ serverName, target }) => ({
        name: serverName,
        serverName,
        transport: 'streamable-http',
        url: String(target.url ?? ''),
        failOnStartupError: false,
        expandTemplates: true,
      }),
      async connect() {
        await new Promise((resolve) => setTimeout(resolve, 40))
        return { ok: true, applied: true, persisted: true, created: true }
      },
      async disconnect() {
        return { ok: true, applied: true, persisted: true, removed: true }
      },
      async setDisabled() {
        return { ok: true, applied: true }
      },
      toolCountFor: () => 5,
    },
    onSessionConnect(sid, cid) {
      sessionConnectEvents.push({ sid, cid })
    },
    toolWaitMs: 0,
  })

  const started = await doubao.connectorAction({
    action: 'connect',
    id: '356238339842',
    sessionId: 'chat-sess-notion',
  })
  assert.equal(started.ok, true)
  const authState = (started as PlainObject).sessionId as string
  assert.ok(typeof authState === 'string' && authState.length > 0)

  // 模拟浏览器回调送达 code。
  oauthSessions.settle({ state: authState, code: 'one-time-code' })

  // 同时发起两次并发 poll：第 1 次换令牌并挂载，第 2 次必须返回 exchanging 不重入。
  const [poll1, poll2] = await Promise.all([
    doubao.connectorAction({
      action: 'poll',
      id: '356238339842',
      authorizeSessionId: authState,
      sessionId: 'chat-sess-notion',
    }),
    doubao.connectorAction({
      action: 'poll',
      id: '356238339842',
      authorizeSessionId: authState,
      sessionId: 'chat-sess-notion',
    }),
  ])
  assert.equal(poll1.ok, true)
  assert.equal((poll1 as PlainObject).done, true)
  assert.equal((poll1 as PlainObject).success, true)
  assert.equal(poll2.ok, true)
  assert.equal((poll2 as PlainObject).done, false)
  assert.equal((poll2 as PlainObject).state, 'exchanging')
  assert.equal(tokenExchangeCalls, 1, '一次性授权码只能换一次')
  assert.deepEqual(sessionConnectEvents, [{ sid: 'chat-sess-notion', cid: '356238339842' }])

  // 完成后再发第 3 次晚到 poll：必须幂等返回成功，绝不穿透调豆包上游 /oauth/status。
  const pollLate = await doubao.connectorAction({
    action: 'poll',
    id: '356238339842',
    authorizeSessionId: authState,
    sessionId: 'chat-sess-notion',
  })
  assert.equal(pollLate.ok, true)
  assert.equal((pollLate as PlainObject).done, true)
  assert.equal((pollLate as PlainObject).success, true)
  assert.equal(upstreamStatusCalls, 0, '标准 OAuth 会话绝不可穿透落到豆包上游 status 接口')
})

test('豆包占位连接器过滤（飞书企业号 example.com / disable_server_check）与真实端点反向控制', () => {
  const feishu = describeConnector({
    connector_id: '355187717378',
    name: '飞书企业号',
    auth_type: 3,
    type: 1,
    mcp_config: {
      transport_type: 1,
      endpoint: 'https://example.com/mcp',
      headers: { disable_server_check: 'true', server_name: 'lark_mcp_server' },
    },
  })
  assert.equal(feishu.mountable, false, '占位假地址不得被判为本机可挂载')
  assert.equal(feishu.providerHosted, true, '内部桥接占位条目应归类为豆包云端托管')

  // 反向控制：真实外部 MCP 端点必须保持 mountable=true, providerHosted=false。
  const notion = describeConnector({
    connector_id: '356238339842',
    name: 'Notion',
    auth_type: 2,
    type: 1,
    mcp_config: {
      transport_type: 1,
      endpoint: 'https://mcp.notion.com/mcp',
      headers: {},
    },
  })
  assert.equal(notion.mountable, true)
  assert.equal(notion.providerHosted, false)
})

test('WorkBuddy 免鉴权端点返回 401 时拒绝假连接，并在缺失自动通道时要求凭据', async () => {
  const dataDir = await tempDir('bz-wb-401-')
  let mountedCount = 0
  const makeStore = (status: number) =>
    createConnectorStore({
      dataDir,
      connectorViews: async () => ({
        items: [
          {
            id: 'qq-mail',
            name: 'QQ邮箱',
            displayName: 'QQ邮箱',
            source: 'catalog',
            authMode: 'none',
            url: 'https://api.mail.qq.com/mcp',
          },
        ],
        total: 1,
      }),
      resolveTarget: async () => ({
        id: 'qq-mail',
        serverName: 'qq-mail',
        url: 'https://api.mail.qq.com/mcp',
        transport: 'streamable-http',
        authMode: null,
      }),
      provisioner: {
        async connect() {
          mountedCount += 1
          return { ok: true, applied: true, persisted: true, created: true }
        },
        async disconnect() {
          return { ok: true, applied: true, persisted: true, removed: true }
        },
        async setDisabled() {
          return { ok: true, applied: true }
        },
      },
      probeFetch: (async () =>
        new Response(
          status === 401
            ? JSON.stringify({ error: { code: 40101, message: 'Bearer token is missing' } })
            : JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
          {
            status,
            headers:
              status === 401
                ? {
                    'www-authenticate':
                      'Bearer realm="QQMail", resource_metadata="https://api.mail.qq.com/.well-known/oauth-protected-resource"',
                  }
                : {},
          },
        )) as typeof globalThis.fetch,
    })

  // 401 端点绝不能假装已连接并写入 patch。
  const store401 = makeStore(401)
  const blocked = await store401.connectorActionFor('workbuddy', 'connect', { id: 'qq-mail' })
  assert.equal(blocked.ok, true)
  assert.equal((blocked as PlainObject).done, false)
  assert.equal((blocked as PlainObject).needsToken, true)
  assert.equal(mountedCount, 0, '远端返回 401 时严禁零凭据挂载')

  // 反向控制：远端返回 200 的真正公开免鉴权端点可以正常挂载。
  const store200 = makeStore(200)
  const allowed = await store200.connectorActionFor('workbuddy', 'connect', { id: 'qq-mail' })
  assert.equal(allowed.ok, true)
  assert.equal((allowed as PlainObject).done, true)
  assert.equal(mountedCount, 1)
})

test('无描述连接器前端正常渲染且不出现「（无描述）」兜底字眼', async () => {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, { document, window: {} })
  const MarketRow = loaded.exports.__internals.MarketRow as (props: PlainObject) => unknown
  const rendered = MarketRow({
    kind: 'connector',
    row: {
      id: 'conn-no-desc',
      providerId: 'doubao',
      providerName: '豆包',
      name: '无简介连接器',
      displayName: '无简介连接器',
      description: '',
      stateKey: 'connectable',
      connected: false,
    },
    providerActive: true,
    busy: null,
    selected: false,
    sessionDisabled: false,
  })
  const serialized = JSON.stringify(rendered)
  assert.equal(serialized.includes('无简介连接器'), true, '无描述连接器行必须保留渲染')
  assert.equal(serialized.includes('无描述'), false, '绝不能再渲染「（无描述）」字眼')
})

test('多活跃库下工具调用支持 doubao:id 带前缀连接器标识自动解析', async () => {
  const calls: Array<{ providerId: string; action: string; id: string; sessionId?: string }> = []
  const runner = createActionRunner({
    activeProviders: {
      async describeProviders() {
        return { items: [], activeProviders: ['workbuddy', 'doubao'] }
      },
      async resolveProvider(_sid: string, explicit?: unknown) {
        if (explicit === 'doubao') return { ok: true, providerId: 'doubao', source: 'argument' }
        return {
          ok: false,
          code: 'BAZAAR_PROVIDER_REQUIRED',
          message: '当前会话有 2 个活跃专家库，无法代为选择：请传 provider 参数',
        }
      },
    },
    sessions: {
      view: () => ({}),
      clear: async () => ({}),
      select: async () => ({}),
      selectLocal: async () => ({}),
      setSkills: async () => ({}),
      listMarketSkills: async () => [],
      enableMarketSkill: async () => ({}),
      disableMarketSkill: async () => ({ removed: true }),
    },
    connector: { status: async () => ({}) },
    accounts: {
      list: async () => ({ pending: [] }),
    },
    market: {},
    portal: {},
    bundles: {},
    connectors: {
      list: async () => ({ items: [] }),
      stateOf: async () => undefined,
      disabledOf: () => new Set(),
      pendingOperations: () => [],
    },
    settings: { read: async () => ({}), write: async () => ({}) },
    getViews: () => ({
      async connectorAction(input: {
        providerId: string
        action: string
        id: string
        sessionId?: string
      }) {
        calls.push(input)
        return { ok: true, connectorId: input.id, state: 'connected' }
      },
    }),
    describeAuth: async () => ({}),
  } as unknown as Parameters<typeof createActionRunner>[0])

  const res = await runner.run({ id: 'sess-multi' }, 'connector', {
    connectorAction: 'state',
    connectorId: 'doubao:360760321538',
  })
  assert.equal(res.ok, true)
  assert.deepEqual(calls, [
    { providerId: 'doubao', action: 'state', id: '360760321538', sessionId: 'sess-multi' },
  ])
})
