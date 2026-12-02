import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  createDocument,
  createHarness,
  createWindow,
  loadClientModule,
  type VNode,
} from './ui-harness.ts'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

interface ConfirmDialogInternals {
  ConfirmDialog: unknown
  openConfirmDialog: (
    request: Record<string, unknown> | null,
    setConfirm: (next: unknown) => void,
  ) => VNode
}

/**
 * `loadClientModule(harness, env)` 是 async 且必须带两参：`window` / `document` 是工厂的
 * **形参**（`new Function('require','window','document',body)`），env 缺了就是
 * `TypeError: Cannot read properties of undefined (reading 'window')`。
 * 返回 `{ exports, harness }`，`__internals` 挂在 `exports` 上。
 */
async function internals(): Promise<ConfirmDialogInternals> {
  const harness = createHarness()
  const env = { window: createWindow(), document: createDocument('http://127.0.0.1:1/') }
  const loaded = await loadClientModule(harness, env)
  return loaded.exports.__internals as unknown as ConfirmDialogInternals
}

test('两个 .bz-confirm 弹窗都挂 body，且层级高于弹层与 toast', () => {
  const primitivesSource = readFileSync(
    path.join(root, 'src/client/components/primitives.ts'),
    'utf8',
  ).replace(/\s+/g, '')
  assert.match(
    primitivesSource,
    /functionmountBodyOverlay\(node:ReactNode\):ReactNode\{[\s\S]*?createPortal\(node,document\.body\)/,
    '遮罩挂载点必须挂 body；留在面板层叠上下文里会被弹层遮住',
  )
  const dialogSource = readFileSync(
    path.join(root, 'src/client/components/dialogs.ts'),
    'utf8',
  ).replace(/\s+/g, '')
  assert.equal(
    (dialogSource.match(/returnmountBodyOverlay\(/g) ?? []).length,
    2,
    '二次确认与连接器授权/结果两个 .bz-confirm 都必须走同一个挂载点',
  )
  const styles = [
    'src/client/styles/base.css',
    'src/client/styles/popover.css',
    'src/client/styles/session-panel.css',
  ]
    .map((rel) => readFileSync(path.join(root, rel), 'utf8'))
    .join('\n')
  const zIndexOf = (selector: string): number =>
    Number(
      new RegExp('\\.' + selector + '\\s*\\{[^}]*?z-index:\\s*(\\d+)').exec(styles)?.[1] ?? '0',
    )
  const confirmZ = zIndexOf('bz-confirm')
  const toastZ = zIndexOf('bz-toast-float')
  const popoverZ = zIndexOf('bz-popover-portal')
  const overlayZ = zIndexOf('bz-overlay')
  assert.ok(
    confirmZ > toastZ && toastZ > popoverZ && popoverZ > overlayZ,
    `层级必须为确认框 > toast > 弹层 > 完整面板，实际 ${confirmZ}/${toastZ}/${popoverZ}/${overlayZ}`,
  )
})

test('openConfirmDialog：request 为空时由 ConfirmDialog 自己返回 null，不抛', async () => {
  const kit = await internals()
  assert.equal(typeof kit.openConfirmDialog, 'function')
  // 只是构造元素，不渲染；`ConfirmDialog` 自己判空返回 null。
  const element = kit.openConfirmDialog(null, () => {})
  assert.notEqual(element, null)
  assert.equal(element.type, kit.ConfirmDialog)
  assert.equal(element.props.request, null)
})

test('openConfirmDialog：取消只关框，run 一个字节都不动', async () => {
  const kit = await internals()
  let ran = 0
  const calls: unknown[] = []
  const element = kit.openConfirmDialog(
    {
      title: '断开连接器',
      body: 'b',
      confirmLabel: '断开',
      action: 'x',
      run: () => {
        ran += 1
      },
    },
    (value) => calls.push(value),
  )
  ;(element.props.onCancel as () => void)()
  assert.deepEqual(calls, [null])
  assert.equal(ran, 0, '取消不该执行 run')
})

test('openConfirmDialog：确认先关框再执行 run —— 顺序反了会吞掉 run 里弹出的下一个框', async () => {
  const kit = await internals()
  const order: string[] = []
  const element = kit.openConfirmDialog(
    {
      title: '断开连接器',
      body: 'b',
      confirmLabel: '断开',
      action: 'x',
      run: () => {
        // 真实场景：run 里失败后会 setConfirm 弹令牌框。若「关框」排在 run 之后，
        // 这一句写入会被随后的 setConfirm(null) 清掉，用户看到框闪一下就没了。
        order.push('run')
      },
    },
    (value) => order.push(value === null ? 'close' : 'open'),
  )
  ;(element.props.onConfirm as () => void)()
  assert.deepEqual(order, ['close', 'run'], '必须先 close 再 run，顺序反了下一个框会被清掉')
})

test('openConfirmDialog：run 缺失或不是函数时不抛，只关框', async () => {
  const kit = await internals()
  const calls: unknown[] = []
  for (const run of [undefined, null, 'not-a-function', 42]) {
    const element = kit.openConfirmDialog(
      { title: 't', body: 'b', confirmLabel: 'c', action: 'a', run },
      (value) => calls.push(value),
    )
    assert.doesNotThrow(
      () => (element.props.onConfirm as () => void)(),
      `run=${String(run)} 不该抛`,
    )
  }
  assert.equal(calls.filter((v) => v === null).length, 4)
})

test('openConfirmDialog：request 在执行时刻重新读，不用渲染时闭包的旧值', async () => {
  const kit = await internals()
  // 确认框是「渲染时的 request」与「点击时的 request」可能不同的少数地方（用户在框里的
  // 那几百毫秒中，后台轮询可能把 confirmRequest 换掉）。当前实现读的是 props 快照，
  // 这条用例把那个语义钉住：改动时要知道自己在改什么，而不是默认「一定拿最新的」。
  let ran = 0
  const request = {
    title: 't',
    body: 'b',
    confirmLabel: 'c',
    action: 'a',
    run: () => {
      ran += 1
    },
  }
  const element = kit.openConfirmDialog(request, () => {})
  assert.equal(element.props.request, request, '确认框拿到的就是渲染时那一份')
  ;(element.props.onConfirm as () => void)()
  assert.equal(ran, 1)
})

test('三个屏都从同一个落点渲染确认框，没有第二份 onConfirm', () => {
  const files = [
    'src/client/settings/settings-screen.ts',
    'src/client/session/session-panel.ts',
    'src/client/composer/composer-entry.ts',
  ]
  const offenders: string[] = []
  for (const rel of files) {
    const text = readFileSync(path.join(root, rel), 'utf8')
    const openCount = text.split('openConfirmDialog(confirmRequest, setConfirm)').length - 1
    if (openCount !== 1) offenders.push(`${rel}: 调用 openConfirmDialog 次数 = ${openCount}`)
    // 「先关框再执行」这条顺序只该出现在落点里；屏里再写一份就说明又抄回来了。
    // 直接挂 `ConfirmDialog` 就等于把十二行回调又抄了回来。`onCancel` / `onConfirm`
    // 这两个名字别的对话框也有（`ConnectorTokenDialog` / `InlineAuthBox` /
    // `ConnectorAuthDialog`），拿它们当判据会误伤——判据要钉在「谁挂的 ConfirmDialog」上。
    const mounts = text.split('h(ConfirmDialog, {').length - 1
    if (mounts !== 0) offenders.push(`${rel}: 屏里直接挂了 ${mounts} 处 ConfirmDialog`)
    const confirmHandlers = text.split("if (typeof request.run === 'function')").length - 1
    if (confirmHandlers !== 0) offenders.push(`${rel}: 屏里又写了 ${confirmHandlers} 份 onConfirm`)
  }
  assert.deepEqual(offenders, [], `确认框回调必须只有一处：\n${offenders.join('\n')}`)

  // 反向控制：拿旧的三屏粘贴文本跑同一套判据，确认扫描器真的抓得住。
  const legacy = `
        h(ConfirmDialog, {
          request: confirmRequest,
          onCancel: function () {
            setConfirm(null)
          },
          onConfirm: function () {
            var request = confirmRequest
            setConfirm(null)
            if (request === null || request === undefined) return
            if (typeof request.run === 'function') void request.run()
          },
        }),
  `
  const caught =
    legacy.split('h(ConfirmDialog, {').length -
    1 +
    legacy.split("if (typeof request.run === 'function')").length -
    1
  assert.equal(caught, 2, '扫描器抓不到旧写法，这条用例就是空转')
})
