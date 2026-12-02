import test from 'node:test'
import assert from 'node:assert/strict'

import type { PlainObject } from '../dist/types/common.js'
import { loadActionKit, makeKit, withFetchScript } from './kit-fixtures.ts'

/**
 * 专家选择的共用实现（`src/client/kits/expert-actions.ts`）。
 *
 * 守的是一组**已经漂过的**东西：同一个「选中这个专家」在两屏各写一遍，结果
 *   1. 回执文案两套——一处「已选择 X：下一条消息生效。」，另一处「已选用 P · X
 *      （下一条消息生效）」，同一件事两种说法。
 *   2. 副作用两套——一屏选完清三域缓存（专家/技能/连接器都按新库重取），另一屏
 *      只加 tick；漏掉任何一边都会让界面挂着上一家的行。
 *   3. 失败回执两套写法，且都没把 providerId 当回事。
 * 判据收敛后只剩一份，两屏只是注入不同的 `refresh` 与 `labelOf`。
 *
 * 断言分三层：正向（请求体 + 回执）、反向控制（providerId 必须随行发出）、
 * 边界（labelOf 缺省只报专家名、失败不刷新内容但必须报错）。
 */

interface ExpertRow {
  providerId: string
  providerName?: string
  id: string
  name?: string
  displayName?: string
}

interface ExpertActionKit {
  pickExpert: (row: ExpertRow) => Promise<void>
  clearExpert: () => Promise<void>
}

type ExpertActionKitFactory = (options: Record<string, unknown>) => ExpertActionKit

/** 装载专家动作 kit 工厂（壳：工厂名归 `loadActionKit`）。 */
async function loadKit(): Promise<ExpertActionKitFactory> {
  return loadActionKit<ExpertActionKitFactory>('createExpertActionKit', '专家动作')
}

const ROW: ExpertRow = {
  providerId: 'workbuddy',
  providerName: 'WorkBuddy',
  id: 'pdf-expert',
  name: 'PDF 专家',
}

test('选中专家：请求体带 providerId，回执统一一种说法，成功后刷新一次', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.pickExpert(ROW)

    const payload = fetchScript.calls[0]?.payload as PlainObject | undefined
    assert.ok(payload !== undefined)
    assert.equal(payload.expertId, 'pdf-expert')
    assert.equal(
      payload.providerId,
      'workbuddy',
      'providerId 必须随行发出：同一个专家 id 在两家的库里是两个专家，缺了服务端只能猜',
    )
    assert.equal(payload.sessionId, 'sess-1')
    assert.equal(state.notices.at(-1)?.text, '已选择 PDF 专家：下一条消息生效。')
    assert.equal(state.refreshes, 1, '选完要刷新一次')
    assert.deepEqual(state.busy, ['workbuddy:pdf-expert', null])
  } finally {
    fetchScript.restore()
  }
})

test('labelOf 缺省只报专家名，传了就用它（胶囊要带库名）', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }, { body: { ok: true } }])
  try {
    const plain = makeKit(kit)
    await plain.kit.pickExpert(ROW)
    assert.equal(plain.state.notices.at(-1)?.text, '已选择 PDF 专家：下一条消息生效。')

    const labelled = makeKit(kit, {
      labelOf(row: ExpertRow) {
        return String(row.providerName) + ' · ' + String(row.name)
      },
    })
    await labelled.kit.pickExpert(ROW)
    // 反向控制：两屏里只有胶囊带库名——同一屏可能挂着多家的专家，只报专家名分不清。
    assert.equal(
      labelled.state.notices.at(-1)?.text,
      '已选择 WorkBuddy · PDF 专家：下一条消息生效。',
    )
    assert.notEqual(labelled.state.notices.at(-1)?.text, plain.state.notices.at(-1)?.text)
  } finally {
    fetchScript.restore()
  }
})

test('labelOf 注入返回空值时回落到行内专家名，不能写「已选择 undefined」', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }])
  try {
    const { kit: instance, state } = makeKit(kit, {
      labelOf() {
        return undefined
      },
    })
    await instance.pickExpert({
      providerId: 'doubao',
      id: '3d6d1e04-d19f-4c0b-94e2-eadc9061a672',
      displayName: 'PPT 制作专家',
    })
    const notice = state.notices.at(-1)
    assert.ok(notice !== undefined)
    assert.equal(notice.text, '已选择 PPT 制作专家：下一条消息生效。')
    assert.equal(notice.text.includes('undefined'), false)
  } finally {
    fetchScript.restore()
  }
})

test('失败：报错原文透出，忙标记照样清掉，内容不刷新', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([
    { status: 409, body: { ok: false, message: '该专家不属于本会话启用的库' } },
  ])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.pickExpert(ROW)
    const notice = state.notices.at(-1)
    assert.ok(notice !== undefined)
    assert.equal(notice.kind, 'error')
    assert.match(notice.text, /选择失败：该专家不属于本会话启用的库/)
    // 反向控制：失败不刷新——刷新会把「没选上」洗成「看起来选上了」。
    assert.equal(state.refreshes, 0)
    assert.deepEqual(state.busy, ['workbuddy:pdf-expert', null], '失败也要清忙标记')
  } finally {
    fetchScript.restore()
  }
})

test('退出专家：不收 row，请求只带 sessionId，回执与选择用同一套话术', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ body: { ok: true } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.clearExpert()

    assert.equal(fetchScript.calls.length, 1)
    const payload = fetchScript.calls[0]?.payload as PlainObject | undefined
    assert.ok(payload !== undefined)
    assert.equal(payload.sessionId, 'sess-1', '退出只按会话退，不带专家 id')
    assert.equal(
      payload.expertId,
      undefined,
      '反向控制：退出不该带 expertId——带上就等于「退这一个」，与「恢复默认助手」是两回事',
    )
    assert.equal(state.notices.at(-1)?.text, '已退出当前专家，恢复默认助手。')
    assert.equal(state.refreshes, 1, '退出成功后要刷新一次')
  } finally {
    fetchScript.restore()
  }
})

test('退出失败：报「退出失败」而不是笼统的「操作失败」，且不刷新', async () => {
  const kit = await loadKit()
  const fetchScript = withFetchScript([{ status: 500, body: { ok: false, message: '会话已结束' } }])
  try {
    const { kit: instance, state } = makeKit(kit)
    await instance.clearExpert()
    const notice = state.notices.at(-1)
    assert.ok(notice !== undefined)
    assert.equal(notice.kind, 'error')
    assert.match(
      notice.text,
      /退出失败：会话已结束/,
      '文案要指向真正失败的那个动作，不能与选择失败共用「操作失败」',
    )
    assert.equal(state.refreshes, 0)
  } finally {
    fetchScript.restore()
  }
})
