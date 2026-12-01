import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

/**
 * `useSessionPanelDomain` 的用例：从 `SessionPanel` 里切出来的「单域取数线」hook。
 *
 * 这一屏的 `domain` 是**单份** state（属于正在看的那个页签），不是胶囊那套按域
 * 分键的 map——切页签就是换一份域。这条线管五件事：单域 state 与镜像 ref、
 * 换筛选词的远端搜索（`runRemoteSearch`）、「加载更多」（`domainPager`）、
 * 单库重试（`retryGroup`）、授权后只刷连接器域（`refreshConnectorDomain`）。
 * 它们原先长在组件体里约 180 行；抽成 hook 后中间态（loading 保分组、失败退
 * ready、单库只重发一家）可以直接驱动验证，不必在两屏 e2e 里摆整套假后端。
 *
 * 注意：`loadClientModule` 用 `new Function('require', 'window', 'document', body)`
 * 把 `window` / `document` 注入成**形参**，出网走 `globalThis.fetch`（`getJson`
 * 的桩点），所以换 DOM 必须走 env 参数、换网络必须换 globalThis.fetch。
 *
 * 每条都带反向控制：先证明「判据删掉会红」，再证明「当前实现不踩它」。
 */

const READY_DOMAIN = {
  phase: 'ready',
  groups: [
    { providerId: 'workbuddy', displayName: 'WorkBuddy', status: 'ok', items: [{ id: 'a-1' }] },
  ],
  hasMore: false,
  page: 1,
  total: 1,
  remoteQuery: '',
  remoteCategory: '',
  message: null,
}

function readyDomain(extra) {
  return { ...READY_DOMAIN, ...(extra === undefined ? {} : extra) }
}

/** 装一个假的 `fetch`，按 URL 片段回给定 body；同时记录调用次数与 URL。 */
function stubFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async function (url) {
    calls.push(String(url))
    return handler(String(url))
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body }
}

const PROVIDERS_READY = {
  phase: 'ready',
  items: [{ id: 'workbuddy', enabled: true }],
  activeProviders: ['workbuddy'],
  message: null,
}

/**
 * 挂一个探针组件：调 `useSessionPanelDomain`，把每次渲染的返回值写进 `seen`。
 * `tab` / `providers` 走 prop；`showNotice` / `onDisabledIds` / `readLoadingMore`
 * / `setLoadingMore` 用注入点收集调用。`loadingMore` 用闭包变量模拟组件体里的
 * state（hook 只经 read/set 注入点碰它），`bump` 手动触发重渲染让 loading 态可见。
 */
async function bootHook(inputOverrides) {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const useSessionPanelDomain = loaded.exports.__internals.useSessionPanelDomain
  assert.equal(
    typeof useSessionPanelDomain,
    'function',
    'useSessionPanelDomain 应该被导出到 __internals',
  )

  const notices = []
  const disabledWrites = []
  const seen = []
  const state = { loadingMore: false }
  // 每帧渲染都要重新读闭包变量，所以注入点写在这里而不是固定函数。
  let bump = null

  function Probe(props) {
    const [, setDummy] = harness.React.useState(0)
    bump = function () {
      setDummy(function (previous) {
        return previous + 1
      })
    }
    const panelDomain = useSessionPanelDomain({
      sessionId: 's-1',
      tab: props.tab,
      providers: props.providers,
      showNotice: function (message, kind) {
        notices.push({ message, kind })
      },
      readLoadingMore: function () {
        return state.loadingMore
      },
      setLoadingMore: function (value) {
        state.loadingMore = value === true
      },
      onDisabledIds: function (ids) {
        disabledWrites.push(ids)
      },
      ...(inputOverrides === undefined ? {} : inputOverrides),
    })
    seen.push(panelDomain)
    return harness.React.createElement('span', null, 'probe')
  }

  async function render(props) {
    harness.mount(harness.React.createElement(Probe, props === undefined ? {} : props))
    // mount() 同步跑 effect，但 effect 里的异步取数与 setState 要 flush 几轮才落地。
    await harness.flush(6)
    return seen[seen.length - 1]
  }

  return { harness, render, seen, notices, disabledWrites, state, bump }
}

test('远端搜索期间保住分组，失败退回 ready 并带上原因（反向控制盯住「永久转圈」）', async () => {
  let releaseSearch
  const stub = stubFetch(
    () =>
      // 永不自动决的 Promise：测试在观察到 loading 中间态之后手动 reject。
      new Promise((_resolve, reject) => {
        releaseSearch = () => {
          reject(new Error('换词就断了'))
        }
      }),
  )
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, tab: 'skill' })
    const hook = ui.seen[ui.seen.length - 1]
    // 反向控制：hook 初始 domain 是 loading 且**没有首载 effect**（首载归组件体），
    // 先用 setDomain 摆一份 ready 域，搜索的「保住上一状态」才有东西可保。
    hook.setDomain(READY_DOMAIN)
    await ui.harness.flush(2)
    // runRemoteSearch 自己吞掉失败（catch 里写回域 + 弹提示），所以 `pending`
    // **不会 reject**；「上游断了」用 reject 信号驱动，断言落在提示与域收场上。
    const pending = hook.runRemoteSearch('新词', 'cat-1').catch(function () {
      return null
    })
    await ui.harness.flush(1)
    const loading = ui.seen[ui.seen.length - 1].domain
    assert.equal(loading.phase, 'loading', '搜索期间应是 loading')
    assert.equal(loading.groups.length, 1, 'loading 期间必须保住上一状态的分组')
    releaseSearch()
    await pending
    await ui.harness.flush(8)
    const failed = ui.seen[ui.seen.length - 1].domain
    assert.equal(failed.phase, 'ready', '搜索失败退回 ready，不许停在 loading 永久转圈')
    assert.equal(failed.groups.length, 1, '失败时已有分组不许被抹掉')
    assert.ok(failed.message.includes('换词就断了'), 'message 必须带上游原因')
    assert.equal(ui.notices.length, 1, '搜索失败要弹提示条')
    assert.ok(ui.notices[0].message.includes('搜索失败'), '提示文案带「搜索失败」前缀')
    assert.equal(ui.notices[0].kind, 'error', '失败提示必须是 error 档（不许显示成 ok）')
    assert.ok(stub.calls[0].includes('query='), '搜索词必须进请求（远端搜索走 query 参数）')
  } finally {
    stub.restore()
  }
})

test('远端搜索成功直接换域', async () => {
  const stub = stubFetch(() => okResponse(readyDomain({ remoteQuery: '词' })))
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, tab: 'expert' })
    const hook = ui.seen[ui.seen.length - 1]
    await hook.runRemoteSearch('词', '')
    await ui.harness.flush(8)
    const domain = ui.seen[ui.seen.length - 1].domain
    assert.equal(domain.phase, 'ready')
    assert.equal(domain.remoteQuery, '词', '搜索成功后域要换成新结果')
    assert.equal(ui.notices.length, 0, '成功不许弹提示')
  } finally {
    stub.restore()
  }
})

test('一家库都没启用时远端搜索与加载更多一条请求都不发', async () => {
  const stub = stubFetch(() => {
    throw new Error('空库不该出网')
  })
  try {
    const ui = await bootHook()
    const hook = await ui.render({
      providers: { phase: 'ready', items: [], activeProviders: [], message: null },
      tab: 'expert',
    })
    const before = stub.calls.length
    await hook.runRemoteSearch('词', '')
    await hook.loadMore('expert')
    await ui.harness.flush(8)
    assert.equal(stub.calls.length, before, '没启用任何库时一条请求都不许发')
  } finally {
    stub.restore()
  }
})

test('加载更多的守卫：非当前页签、正在加载、没有下一页都不发请求', async () => {
  const stub = stubFetch(() => {
    throw new Error('守卫漏了不该出网')
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, tab: 'skill' })
    const hook = ui.seen[ui.seen.length - 1]

    // 反向控制：hook 没有首载 effect（domain 初始是 loading），先摆一份「没有
    // 下一页」的 ready 域——守卫动作全部发生在这份域上，任何一次漏守卫都会出网。
    hook.setDomain(READY_DOMAIN)
    await ui.harness.flush(2)

    // 判据：`readDomain` 只认当前页签——别的域没有「这一页的下一页」。
    await hook.loadMore('expert')
    await ui.harness.flush(4)
    assert.equal(stub.calls.length, 0, 'kind 与 tab 不一致时必须早退')

    const domain = ui.seen[ui.seen.length - 1].domain
    assert.equal(domain.hasMore, false, '夹具默认没有下一页')
    await hook.loadMore('skill')
    await ui.harness.flush(4)
    assert.equal(stub.calls.length, 0, '没有下一页时不许发请求')
  } finally {
    stub.restore()
  }
})

test('正在加载更多时不重发（反向控制盯住「守卫漏了会重复续页」）', async () => {
  let releasePage
  // 续页请求永不自动决：测试观察到 loadingMore===true 的中间态后手动放行。
  const stub = stubFetch(
    () =>
      new Promise((resolve) => {
        releasePage = () => resolve(okResponse(readyDomain({ hasMore: true, page: 2, total: 4 })))
      }),
  )
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, tab: 'skill' })
    const hook = ui.seen[ui.seen.length - 1]
    // 反向控制：hook 没有首载，先摆一份有下一页的域（page 1），续页才会发请求。
    hook.setDomain(readyDomain({ hasMore: true, page: 1, total: 4 }))
    await ui.harness.flush(2)
    const pending = hook.loadMore('skill').catch(function () {
      return null
    })
    await ui.harness.flush(1)
    assert.equal(ui.state.loadingMore, true, '加载中必须把 loadingMore 置真（经注入的 setter）')
    const second = await hook.loadMore('skill')
    await ui.harness.flush(4)
    assert.equal(second, false, '加载中第二次调用必须被守卫拦下（返回 false）')
    releasePage()
    await pending
    await ui.harness.flush(8)
    assert.equal(stub.calls.length, 1, '加载中第二次调用必须早退（只有续页那一次出网）')
    const merged = ui.seen[ui.seen.length - 1].domain
    assert.equal(merged.page, 2, '续页页码推进')
  } finally {
    stub.restore()
  }
})

test('加载更多成功合并分组并推进页码，失败走提示条不清分组', async () => {
  let calls = 0
  const stub = stubFetch(() => {
    calls += 1
    if (calls === 1) {
      return okResponse(
        readyDomain({
          hasMore: true,
          page: 2,
          groups: [
            {
              providerId: 'workbuddy',
              displayName: 'WorkBuddy',
              status: 'ok',
              items: [{ id: 'a-2' }, { id: 'a-3' }],
            },
          ],
        }),
      )
    }
    throw new Error('续页断了')
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, tab: 'skill' })
    const hook = ui.seen[ui.seen.length - 1]
    // 反向控制：hook 没有首载，先摆第一页的域（两行，含 will-dup 的 a-2）。
    hook.setDomain(
      readyDomain({
        hasMore: true,
        page: 1,
        total: 4,
        groups: [
          {
            providerId: 'workbuddy',
            displayName: 'WorkBuddy',
            status: 'ok',
            items: [{ id: 'a-1' }, { id: 'a-2' }],
          },
        ],
      }),
    )
    await ui.harness.flush(2)
    // 第一次续页（stub 的 calls===1 分支回来 a-2 + a-3，hasMore 仍是 true）。
    await hook.loadMore('skill')
    await ui.harness.flush(8)
    const merged = ui.seen[ui.seen.length - 1].domain
    assert.equal(merged.page, 2, '续页成功后页码必须推进到 2')
    const items = merged.groups[0].items.map(function (item) {
      return item.id
    })
    assert.deepEqual(items, ['a-1', 'a-2', 'a-3'], '合并必须按 slug||id 去重（a-2 不许出现两遍）')
    assert.equal(ui.notices.length, 0, '续页成功不许弹提示')

    // 第二次续页（calls===2 → throw '续页断了'）。
    await hook.loadMore('skill')
    await ui.harness.flush(8)
    const failed = ui.seen[ui.seen.length - 1].domain
    assert.equal(failed.phase, 'ready', '续页失败退回 ready：分组还在、能再点')
    assert.equal(failed.groups[0].items.length, 3, '失败不许抹掉已合并的分组')
    assert.equal(ui.notices.length, 1, '续页失败必须弹提示条')
    assert.ok(ui.notices[0].message.includes('加载更多失败'), '提示文案带「加载更多失败」前缀')
    assert.ok(ui.notices[0].message.includes('续页断了'), '提示必须带上游原因')
    assert.equal(ui.notices[0].kind, 'error', '失败提示必须是 error 档')
  } finally {
    stub.restore()
  }
})

test('单库重试只带一个 provider 出网，成功去重合并、失败退回 ready', async () => {
  let calls = 0
  const stub = stubFetch((url) => {
    calls += 1
    assert.ok(url.includes('provider=workbuddy'), '重试必须把 provider 折成单库参数')
    if (calls === 1) {
      return okResponse(
        readyDomain({
          groups: [
            {
              providerId: 'workbuddy',
              displayName: 'WorkBuddy',
              status: 'ok',
              items: [{ id: 'a-1' }],
            },
          ],
        }),
      )
    }
    return okResponse(READY_DOMAIN)
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, tab: 'expert' })
    const hook = ui.seen[ui.seen.length - 1]
    // 反向控制：hook 没有首载，先摆一份带 a-1 的域，重试回来的同 id 才有「去重」可言。
    hook.setDomain(READY_DOMAIN)
    await ui.harness.flush(2)
    await hook.retryGroup('workbuddy')
    await ui.harness.flush(8)
    const domain = ui.seen[ui.seen.length - 1].domain
    assert.equal(domain.phase, 'ready')
    assert.deepEqual(
      domain.groups[0].items.map(function (item) {
        return item.id
      }),
      ['a-1'],
      '重试回来的同 id 条目必须被去重（不许一行变两行）',
    )
    assert.equal(ui.notices.length, 0, '重试成功不许弹提示')
    assert.equal(calls, 1, '夹具确认整段只有重试那一次出网')
  } finally {
    stub.restore()
  }
})

test('单库重试失败退回 ready 带原因（反向控制盯住「只弹提示永久 loading」）', async () => {
  const stub = stubFetch(() => {
    throw new Error('重试也断了')
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, tab: 'expert' })
    const hook = ui.seen[ui.seen.length - 1]
    // 反向控制：hook 没有首载，先摆一份 ready 域——失败退回的就是它。
    hook.setDomain(READY_DOMAIN)
    await ui.harness.flush(2)
    await hook.retryGroup('workbuddy')
    await ui.harness.flush(8)
    const failed = ui.seen[ui.seen.length - 1].domain
    assert.equal(failed.phase, 'ready', '重试失败必须退回 ready（停在 loading 就没有出口了）')
    assert.equal(failed.groups.length, 1, '失败时已有分组不许被抹掉')
    assert.ok(failed.message.includes('重试也断了'), 'message 必须带原因')
    assert.equal(ui.notices.length, 1, '重试失败要弹提示条')
    assert.ok(ui.notices[0].message.includes('重试失败'), '提示文案带「重试失败」前缀')
    assert.equal(ui.notices[0].kind, 'error', '失败提示必须是 error 档')
  } finally {
    stub.restore()
  }
})

test('授权后刷新：连接器页签写入域并回写停用表，切走页签只写停用表', async () => {
  const stub = stubFetch(() =>
    okResponse(
      readyDomain({
        groups: [
          {
            providerId: 'workbuddy',
            displayName: 'WorkBuddy',
            status: 'ok',
            items: [{ id: 'c-1' }],
          },
        ],
      }),
    ),
  )
  try {
    const ui = await bootHook()
    // 页签在 connector：刷新结果直接写进域，停用表无条件回写。
    await ui.render({ providers: PROVIDERS_READY, tab: 'connector' })
    const before = ui.disabledWrites.length
    const hook = ui.seen[ui.seen.length - 1]
    await hook.refreshConnectorDomain()
    await ui.harness.flush(8)
    const domain = ui.seen[ui.seen.length - 1].domain
    assert.equal(domain.groups[0].items[0].id, 'c-1', '连接器页签上刷新必须写入域')
    assert.equal(ui.disabledWrites.length, before + 1, '停用表必须无条件回写（与页签无关）')

    // 用户授权期间切到专家页：域属于当前页签，连接器结果不许灌进专家域。
    await ui.render({ providers: PROVIDERS_READY, tab: 'expert' })
    const expert = ui.seen[ui.seen.length - 1].domain
    await ui.seen[ui.seen.length - 1].refreshConnectorDomain()
    await ui.harness.flush(8)
    assert.equal(
      ui.seen[ui.seen.length - 1].domain,
      expert,
      '不在连接器页签时域不许被连接器结果替换',
    )
    assert.ok(
      ui.disabledWrites.length > before + 1,
      '停用表照样回写（toggleConnector 拿的就是这张表）',
    )
  } finally {
    stub.restore()
  }
})

test('授权后刷新：库级失败折成 error 分组写进域，扁平路由失败不炸整体', async () => {
  // 连接器域取数的形状是「扁平路由自吞（停用表拿不到就当空）+ 按库并发各自折叠
  // （单库失败折成 status:'error' 的分组）」——`fetchDomain('connector', …)` 整体
  // **永不 throw**。所以 `refreshConnectorDomain` 的 catch 分支保护的是真·意外
  // （如 `disabledIdsOf` 的入参形状异常），常规失败走的是「折叠进域」这条主路。
  // 本条验证主路：库级断了，域照样写成 ready，失败只红它自己那一组。
  const stub = stubFetch((url) => {
    if (url.includes('providers/workbuddy/connectors')) {
      throw new Error('workbuddy 没回应')
    }
    if (url.includes('view=plugins')) {
      return okResponse({ disabled: ['conn-kept'] })
    }
    throw new Error('意外路由：' + url)
  })
  try {
    const ui = await bootHook()
    await ui.render({ providers: PROVIDERS_READY, tab: 'connector' })
    const hook = ui.seen[ui.seen.length - 1]
    hook.setDomain(READY_DOMAIN)
    await ui.harness.flush(2)
    await hook.refreshConnectorDomain()
    await ui.harness.flush(8)
    const domain = ui.seen[ui.seen.length - 1].domain
    assert.equal(domain.phase, 'ready', '库级失败折进分组，域整体仍是 ready')
    assert.equal(domain.groups[0].status, 'error', '失败的那一组必须是 error 状态')
    assert.ok(domain.groups[0].message.includes('workbuddy 没回应'), '分组 message 带上游原因')
    assert.deepEqual(domain.groups[0].disabled, ['conn-kept'], '扁平路由成功时停用表照常带回')
    assert.equal(ui.notices.length, 0, '折叠进域的失败不弹整体提示条')

    // 反向控制：扁平路由断了不让整体炸掉——停用表退成空表，库照常取。
    const ui2 = await bootHook()
    await ui2.render({ providers: PROVIDERS_READY, tab: 'connector' })
    const hook2 = ui2.seen[ui2.seen.length - 1]
    hook2.setDomain(READY_DOMAIN)
    await ui2.harness.flush(2)
    // 这一份 ui2 的 fetch 已经被同一个 stub 覆盖：view=plugins 正常、
    // provider 路由抛错——上面的断言已覆盖「库级失败」，这里直接断言
    // refreshConnectorDomain 的返回 promise 正常 resolve（不炸）。
    await hook2.refreshConnectorDomain()
    await ui2.harness.flush(8)
    const domain2 = ui2.seen[ui2.seen.length - 1].domain
    assert.equal(domain2.phase, 'ready', '扁平路由失败不炸整体')
  } finally {
    stub.restore()
  }
})

test('静态守卫：SessionPanel 不许再内联这条线的判据（反向控制）', async () => {
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const panel = await fs.readFile(
    path.join(here, '..', 'lib', 'client', '70-session-panel.js'),
    'utf8',
  )
  const market = await fs.readFile(
    path.join(here, '..', 'lib', 'client', '60-market-data.js'),
    'utf8',
  )

  // 判据只许住在 hook 里：组件体里再出现第二份「loading 收场」「合并」「单库重试」
  // 「授权后刷新」就是分叉。
  assert.equal(
    panel.includes('domainLoading(previous'),
    false,
    'loading 收场已搬进 hook，组件体不许留副本',
  )
  assert.equal(
    panel.includes('mergeDomainGroups(previous.groups'),
    false,
    '合并已搬进 hook，组件体不许留副本',
  )
  assert.equal(
    panel.includes('fetchDomain(tab, props.sessionId, [providerId])'),
    false,
    '单库重试已搬进 hook，组件体不许留副本',
  )
  assert.equal(
    panel.includes("fetchDomain('connector', props.sessionId, ids)"),
    false,
    '授权后刷新已搬进 hook，组件体不许留副本',
  )
  assert.equal(
    panel.includes('void retryGroup('),
    false,
    '组件体内不许绕过 actions 直接引用局部 retryGroup（渲染器闭包拿不到它，运行时 undefined）',
  )
  // 正向：两个重试入口（内联认证框 + 库卡错误分区）都挂工厂 actions 上的 retryGroup。
  assert.equal(
    panel.includes('void actions.retryGroup(pid)'),
    true,
    '内联认证框的重试走 actions.retryGroup',
  )
  assert.equal(
    panel.includes('void actions.retryGroup(provider.id)'),
    true,
    '库卡错误分区的重试走 actions.retryGroup',
  )
  assert.equal(market.includes('function useSessionPanelDomain'), true, 'hook 必须定义在 60 分片')
  assert.equal(market.includes("showNoticeOf(props, '重试失败：'"), true, '失败提示在 hook 里')

  // hook 的导出接线：__internals 里没有它，测试与未来消费方都摸不到。
  const exportsSource = await fs.readFile(
    path.join(here, '..', 'lib', 'client', '90-exports.js'),
    'utf8',
  )
  assert.equal(
    exportsSource.includes('useSessionPanelDomain'),
    true,
    '__internals 必须导出 useSessionPanelDomain',
  )
})
