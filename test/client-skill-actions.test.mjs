import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

/**
 * 技能安装 / 卸载的共用实现（`lib/client/26-skill-actions.js`）。
 *
 * 这两条用例守的是一对**已经漂过的**说法：
 *   1. 重装：工作台以前无论 force 与否都说「已安装技能」，胶囊会说「已重装」。
 *   2. 卸载：工作台报真正被删的 `slug`，胶囊报市场条目 id `row.id`——包轴条目
 *      两者不同，用户按提示去找目录会找错。
 * 判据收敛后只剩一份，两屏只是注入不同的 `refresh`。
 *
 * 断言分三层：正向（请求体 + 提示文案）、反向控制（失败也要刷新，否则界面停在
 * 旧快照）、边界（`slug` / `installId` 缺省时退回 `row.id`）。
 */

async function loadKit() {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  globalThis.document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const kit = loaded.exports.__internals.createSkillActionKit
  assert.equal(typeof kit, 'function', 'createSkillActionKit 应该被导出到 __internals')
  return kit
}

/** 按序回放 fetch 响应，并记录每次请求的 url / method / payload。 */
function withFetchScript(script) {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const index = calls.length
    const payload = init !== undefined && init.body !== undefined ? JSON.parse(init.body) : null
    calls.push({ url: String(url), method: init === undefined ? 'GET' : init.method, payload })
    const step = script[index] === undefined ? { body: { ok: true } } : script[index]
    return {
      ok: step.status === undefined ? true : step.status < 400,
      status: step.status === undefined ? 200 : step.status,
      headers: { get: () => 'application/json' },
      json: async () => step.body,
      text: async () => JSON.stringify(step.body),
    }
  }
  return {
    calls,
    restore() {
      globalThis.fetch = realFetch
    },
  }
}

function makeKit(kit, overrides) {
  const state = { busy: [], notices: [], refreshes: 0 }
  const instance = kit(
    Object.assign(
      {
        sessionId: 'sess-1',
        setBusy(value) {
          state.busy.push(value)
        },
        showNotice(text, kind) {
          state.notices.push({ text, kind: kind === undefined ? 'ok' : kind })
        },
        async refresh() {
          state.refreshes += 1
        },
      },
      overrides,
    ),
  )
  return { kit: instance, state }
}

const ROW = {
  providerId: 'workbuddy',
  id: 'pdf-tools',
  slug: 'pdf-tools-dir',
  installId: 'skill-42',
}

test('install：skillId 优先 installId，force 决定文案，成功后刷新一次', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }, { body: { ok: true } }])
  try {
    const { kit: instance, state } = makeKit(kit)

    await instance.installSkill(ROW, false)
    assert.equal(fetchScript.calls[0].payload.skillId, 'skill-42', 'installId 优先于 id')
    assert.equal(fetchScript.calls[0].payload.force, false)
    assert.equal(state.notices.at(-1).text, '已安装技能 pdf-tools。')

    await instance.installSkill(ROW, true)
    assert.equal(fetchScript.calls[1].payload.force, true)
    assert.equal(state.notices.at(-1).text, '已重装技能 pdf-tools。', 'force 必须说「重装」')

    assert.equal(state.refreshes, 2, '每次安装完都要刷新一次')
    assert.deepEqual(state.busy, ['workbuddy:pdf-tools', null, 'workbuddy:pdf-tools', null])
  } finally {
    fetchScript.restore()
  }
})

test('uninstall：按 slug 定位目录并如实报出被删的 slug（不是市场 id）', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.uninstallSkill(ROW)
    assert.equal(fetchScript.calls[0].payload.slug, 'pdf-tools-dir')
    assert.equal(
      state.notices.at(-1).text,
      '已卸载技能 pdf-tools-dir。',
      '提示必须写真正删掉的目录名，不能写市场 id',
    )
  } finally {
    fetchScript.restore()
  }
})

test('失败也要刷新：界面不许停在旧快照上（反向控制）', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ status: 500, body: { ok: false, message: '磁盘满了' } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.installSkill(ROW, false)
    assert.equal(state.notices.at(-1).kind, 'error')
    assert.match(state.notices.at(-1).text, /安装失败/)
    assert.equal(state.refreshes, 1, '失败路径同样要刷新')
    assert.equal(state.busy.at(-1), null, '失败也要清掉行级忙标记')
  } finally {
    fetchScript.restore()
  }
})

test('slug / installId 缺省时退回 row.id（边界）', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }, { body: { ok: true } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    const bare = { providerId: 'workbuddy', id: 'only-id' }
    await instance.installSkill(bare, false)
    assert.equal(fetchScript.calls[0].payload.skillId, 'only-id')
    await instance.uninstallSkill(bare)
    assert.equal(fetchScript.calls[1].payload.slug, 'only-id')
    assert.equal(state.notices.at(-1).text, '已卸载技能 only-id。')
  } finally {
    fetchScript.restore()
  }
})

test('requestUninstallSkill：只弹确认框、不动磁盘，确认后才发卸载请求', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }])
  try {
    const confirms = []
    const { kit: instance } = makeKit(kit, {
      setConfirm(next) {
        confirms.push(next)
      },
    })
    instance.requestUninstallSkill(ROW)
    assert.equal(confirms.length, 1, '点卸载只弹确认框')
    const pending = confirms[0]
    assert.equal(pending.action, 'uninstall-skill', '确认框要带可识别的 action 标识')
    assert.equal(pending.confirmLabel, '卸载')
    assert.equal(
      pending.body,
      '将从本机删除技能目录 .dsh/skills/pdf-tools-dir/，需要时须重新安装。',
      '文案里的目录必须用 slug（真正被删的那个），不能用市场 id',
    )
    // 反向控制：只弹框时一个请求都不许发出——用户还没点确认。
    assert.equal(fetchScript.calls.length, 0, '弹确认框本身不得发请求')

    await pending.run()
    assert.equal(fetchScript.calls.length, 1, '确认之后才发一次')
    assert.equal(fetchScript.calls[0].payload.slug, 'pdf-tools-dir')
  } finally {
    fetchScript.restore()
  }
})
