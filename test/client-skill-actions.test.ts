import test from 'node:test'
import assert from 'node:assert/strict'

import type { PlainObject } from '../dist/types/common.js'
import { loadActionKit, makeKit, withFetchScript } from './kit-fixtures.ts'

/**
 * 技能安装 / 卸载的共用实现（`src/client/kits/skill-actions.ts`）。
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

interface SkillRow {
  providerId: string
  id: string
  slug?: string
  installId?: string
}

interface ConfirmDialogSpec {
  action: string
  confirmLabel: string
  body: string
  run: () => Promise<void>
}

interface SkillActionKit {
  installSkill: (row: SkillRow, force: boolean) => Promise<void>
  uninstallSkill: (row: SkillRow) => Promise<void>
  requestUninstallSkill: (row: SkillRow) => void
}

type SkillActionKitFactory = (options: Record<string, unknown>) => SkillActionKit

/** 装载技能动作 kit 工厂（壳：工厂名归 `loadActionKit`）。 */
async function loadKit(): Promise<SkillActionKitFactory> {
  return loadActionKit<SkillActionKitFactory>('createSkillActionKit', '技能动作')
}

const ROW: SkillRow = {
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
    const firstPayload = fetchScript.calls[0]?.payload as PlainObject | undefined
    assert.ok(firstPayload !== undefined)
    assert.equal(firstPayload.skillId, 'skill-42', 'installId 优先于 id')
    assert.equal(firstPayload.force, false)
    assert.equal(state.notices.at(-1)?.text, '已安装技能 pdf-tools。')

    await instance.installSkill(ROW, true)
    const secondPayload = fetchScript.calls[1]?.payload as PlainObject | undefined
    assert.ok(secondPayload !== undefined)
    assert.equal(secondPayload.force, true)
    assert.equal(state.notices.at(-1)?.text, '已重装技能 pdf-tools。', 'force 必须说「重装」')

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
    const payload = fetchScript.calls[0]?.payload as PlainObject | undefined
    assert.ok(payload !== undefined)
    assert.equal(payload.slug, 'pdf-tools-dir')
    assert.equal(
      state.notices.at(-1)?.text,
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
    const notice = state.notices.at(-1)
    assert.ok(notice !== undefined)
    assert.equal(notice.kind, 'error')
    assert.match(notice.text, /安装失败/)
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
    const bare: SkillRow = { providerId: 'workbuddy', id: 'only-id' }
    await instance.installSkill(bare, false)
    const installPayload = fetchScript.calls[0]?.payload as PlainObject | undefined
    assert.equal(installPayload?.skillId, 'only-id')
    await instance.uninstallSkill(bare)
    const uninstallPayload = fetchScript.calls[1]?.payload as PlainObject | undefined
    assert.equal(uninstallPayload?.slug, 'only-id')
    assert.equal(state.notices.at(-1)?.text, '已卸载技能 only-id。')
  } finally {
    fetchScript.restore()
  }
})

test('requestUninstallSkill：只弹确认框、不动磁盘，确认后才发卸载请求', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }])
  try {
    const confirms: ConfirmDialogSpec[] = []
    const { kit: instance } = makeKit(kit, {
      setConfirm(next: ConfirmDialogSpec) {
        confirms.push(next)
      },
    })
    instance.requestUninstallSkill(ROW)
    assert.equal(confirms.length, 1, '点卸载只弹确认框')
    const pending = confirms[0]
    assert.ok(pending !== undefined)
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
    const payload = fetchScript.calls[0]?.payload as PlainObject | undefined
    assert.equal(payload?.slug, 'pdf-tools-dir')
  } finally {
    fetchScript.restore()
  }
})
