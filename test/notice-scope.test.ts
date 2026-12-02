import test from 'node:test'
import assert from 'node:assert/strict'

import { createHarness, createDocument, loadClientModule } from './ui-harness.ts'

// `openNoticeScope` / `openDebounce` 都只依赖全局 setTimeout/clearTimeout，
// 所以这里不挂 DOM：换掉全局计时器，手动推进时钟，断言「几次调用对应几次写入」。
// 用例本身不做 DOM 渲染，改这两个 scope 的内部实现不会误伤它们。
//
// 注意：`loadClientModule` 是 async 的，而且它用
// `new Function('require', 'window', 'document', body)` 把 window/document
// 注入成**形参**——所以拿到的 `__internals` 必须从 `loaded.exports` 上取。

interface NoticePayload {
  text: string
  kind: string
}

interface NoticeScopeHandle {
  show: (text: string, kind?: string) => NoticePayload
  clear: () => void
}

interface DebounceHandle {
  schedule: (fn: () => void) => void
  cancel: () => void
}

interface ScopesInternals {
  openNoticeScope: (setNotice: (value: NoticePayload | null) => void) => NoticeScopeHandle
  openDebounce: (ms?: number) => DebounceHandle
}

async function bootScopes(): Promise<ScopesInternals> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  return loaded.exports.__internals as unknown as ScopesInternals
}

interface FakeTimerEntry {
  fn: () => void
  ms: number | undefined
}

interface FakeClockContext {
  pending: Map<number, FakeTimerEntry>
  advance: () => void
}

function withFakeClock<T>(run: (clock: FakeClockContext) => T): T {
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const pending = new Map<number, FakeTimerEntry>()
  let seq = 0
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    seq += 1
    pending.set(seq, { fn, ms })
    return seq
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((id: number) => {
    pending.delete(id)
  }) as unknown as typeof clearTimeout
  const advance = (): void => {
    const due = [...pending.entries()]
    pending.clear()
    for (const [, entry] of due) entry.fn()
  }
  try {
    return run({ pending, advance })
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
  }
}

test('提示条：到点自动消失，重复 show 不叠加成两条定时器', async () => {
  const { openNoticeScope } = await bootScopes()
  assert.equal(typeof openNoticeScope, 'function', 'openNoticeScope 应该被导出到 __internals')
  withFakeClock(({ pending, advance }) => {
    const writes: Array<NoticePayload | null> = []
    const scope = openNoticeScope((value) => writes.push(value))

    const payload = scope.show('已保存')
    assert.deepEqual(payload, { text: '已保存', kind: 'ok' })
    // 显式给出期望类型：deepEqual 的 asserts 签名会把 writes 收窄成字面量数组，后面的 push(null) 就会被误判。
    assert.deepEqual<Array<NoticePayload | null>>(writes, [{ text: '已保存', kind: 'ok' }])
    assert.equal(pending.size, 1, '一次 show 只该挂一个定时器')

    scope.show('再来一条', 'error')
    assert.equal(pending.size, 1, '第二次 show 必须顶掉前一个定时器，不能并行两个')
    assert.deepEqual(writes[1], { text: '再来一条', kind: 'error' })

    advance()
    assert.deepEqual(writes[2], null, '定时器到点后必须写回 null 让提示条消失')
    assert.equal(pending.size, 0)

    // 反向控制：默认停留时间就是 3500ms，改成别的值会被这条抓到。
    const another = openNoticeScope((value) => writes.push(value))
    another.show('x')
    const firstEntry = [...pending.entries()][0]
    assert.notEqual(firstEntry, undefined)
    assert.equal(firstEntry?.[1].ms, 3500)
  })
})

test('提示条：clear 之后不再写回 null，卸载不会在已销毁的屏上 setState', async () => {
  const { openNoticeScope } = await bootScopes()
  withFakeClock(({ pending, advance }) => {
    const writes: Array<NoticePayload | null> = []
    const scope = openNoticeScope((value) => writes.push(value))

    scope.show('将被清掉')
    assert.equal(pending.size, 1)
    scope.clear()
    assert.equal(pending.size, 0, 'clear 必须摘掉定时器')

    advance()
    assert.deepEqual<Array<NoticePayload | null>>(
      writes,
      [{ text: '将被清掉', kind: 'ok' }],
      'clear 之后不该再有第二次写入（组件已卸载）',
    )

    // 反向控制：不 clear 的那条路径必须真的会写第二次，否则上面那条是空转。
    const kept = openNoticeScope((value) => writes.push(value))
    kept.show('留着')
    advance()
    assert.equal(writes.length, 3)
    assert.equal(writes[2], null)
  })
})

test('搜索防抖：连打三个字只发最后一次，回车前 cancel 能拦住待发的那次', async () => {
  const { openDebounce } = await bootScopes()
  assert.equal(typeof openDebounce, 'function', 'openDebounce 应该被导出到 __internals')
  withFakeClock(({ pending, advance }) => {
    const calls: string[] = []
    const debounce = openDebounce(350)

    debounce.schedule(() => calls.push('a'))
    debounce.schedule(() => calls.push('ab'))
    debounce.schedule(() => calls.push('abc'))
    assert.equal(pending.size, 1, '三次输入只该留一个待执行的定时器')
    assert.deepEqual<string[]>(calls, [], '静默窗口内不该发请求')

    advance()
    assert.deepEqual(calls, ['abc'], '只有最后一次输入对应的检索会真的发出去')
    assert.equal(pending.size, 0)

    // 回车路径：先 cancel 再立刻检索，不能出现「旧词一次 + 新词一次」。
    debounce.schedule(() => calls.push('待发的旧词'))
    debounce.cancel()
    assert.equal(pending.size, 0)
    advance()
    assert.deepEqual(calls, ['abc'], 'cancel 之后待发的那次不许执行')
  })
})

test('搜索防抖：默认静默窗口 350ms，且执行后不残留定时器', async () => {
  const { openDebounce } = await bootScopes()
  withFakeClock(({ pending, advance }) => {
    const calls: string[] = []
    const debounce = openDebounce()
    debounce.schedule(() => calls.push('hit'))
    const firstEntry = [...pending.entries()][0]
    assert.notEqual(firstEntry, undefined)
    assert.equal(firstEntry?.[1].ms, 350, '缺省静默窗口必须是 350ms')

    advance()
    assert.deepEqual(calls, ['hit'])
    assert.equal(pending.size, 0, '执行完必须把 timer 置空，否则下一次 schedule 会先清一个死句柄')

    // 反向控制：执行完之后再 schedule 仍然能生效（说明 timer 真的被置空了）。
    debounce.schedule(() => calls.push('second'))
    advance()
    assert.deepEqual(calls, ['hit', 'second'])
  })
})
