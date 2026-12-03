import test from 'node:test'
import assert from 'node:assert/strict'

import { createDocument, createHarness, loadClientModule, type UiNode } from './ui-harness.ts'

/**
 * ConnectorAuthDialog 的用例：授权弹层的五个 phase 各自要给出「用户此刻能做什么」。
 *
 * 组件是纯展示（宿主回调全靠 props 传入），所以这里的宿主只需要 stub 回调 +
 * 一个可变的 request，不改一行业务代码就能把五态全部驱动出来。data-* 钩子
 * 与 two-screen-e2e 共用一套命名（connector-poll / connector-cancel /
 * connector-close / connector-retry / connector-token-submit）。
 */

interface DialogInternals {
  ConnectorAuthDialog: unknown
}

interface DialogRequest {
  phase: string
  row: { providerId: string; id: string; name?: string }
  sessionId?: string
  authorizeUrl?: string
  serverName?: string
  message?: string
  applied?: boolean
  providerSide?: boolean
  fallbackToToken?: boolean
  credentialLabel?: string
  credentialHelp?: string
  userCode?: string
  verificationUri?: string
  verificationUriComplete?: string
}

interface DialogCalls {
  poll: number
  cancel: number
  close: number
  retry: number
  fallbackToken: number
  tokens: string[]
}

interface DialogBoot {
  harness: ReturnType<typeof createHarness>
  calls: DialogCalls
  row: { providerId: string; id: string; name: string }
  setRequest: (next: DialogRequest | null) => void
  render: () => UiNode
}

async function bootDialog(): Promise<DialogBoot> {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  ;(globalThis as { document?: unknown }).document = document
  const loaded = await loadClientModule(harness, { document: document, window: {} })
  const internals = loaded.exports.__internals as unknown as DialogInternals
  const Dialog = internals.ConnectorAuthDialog
  assert.equal(typeof Dialog, 'function', 'ConnectorAuthDialog 应该被导出到 __internals')

  const calls: DialogCalls = {
    poll: 0,
    cancel: 0,
    close: 0,
    retry: 0,
    fallbackToken: 0,
    tokens: [],
  }
  let request: DialogRequest | null = null
  const row = { providerId: 'workbuddy', id: 'qq-mail', name: 'QQ邮箱' }

  const element = () =>
    harness.React.createElement(Dialog, {
      request: request,
      onPoll: () => {
        calls.poll += 1
      },
      onCancel: () => {
        calls.cancel += 1
      },
      onClose: () => {
        calls.close += 1
      },
      onRetry: () => {
        calls.retry += 1
      },
      onFallbackToken: () => {
        calls.fallbackToken += 1
      },
      onSubmitToken: (token: string) => {
        calls.tokens.push(token)
      },
    })

  return {
    harness,
    calls,
    row,
    setRequest(next) {
      request = next
    },
    render() {
      return harness.mount(element())
    },
  }
}

test('A request 为 null 时不渲染任何内容（hook 仍按槽位执行）', async () => {
  const ui = await bootDialog()
  ui.setRequest(null)
  const tree = ui.render()
  // harness 的根上始终留着 root + component 两个壳节点（组件 return null 只是
  // 不产出子树），断言「没有子树」而不是「0 个节点」。
  const shells = tree.all()
  assert.equal(shells.length, 2, '只应有 root + component 两个壳节点')
  assert.equal(shells[1]?.children.length ?? -1, 0, '组件不应渲染任何子树')
})

test('B pending：给出授权链接、补轮询与取消入口', async () => {
  const ui = await bootDialog()
  ui.setRequest({
    phase: 'pending',
    row: ui.row,
    sessionId: 'auth-1',
    authorizeUrl: 'https://example.com/oauth/authorize?state=abc',
  })
  const tree = ui.render()
  assert.equal(tree.hasText('QQ邮箱 · 等待授权'), true, '标题应含连接器名与等待态')
  const link = tree.byAttr('href', 'https://example.com/oauth/authorize?state=abc')
  assert.notEqual(link, null, '授权链接应作为 a[href] 可点')
  const poll = tree.byAttr('data-connector-poll', 'qq-mail')
  assert.notEqual(poll, null, '应提供「我已完成授权」手动补轮询按钮')
  const cancel = tree.byAttr('data-connector-cancel', 'qq-mail')
  assert.notEqual(cancel, null, '应提供取消按钮')
  // pending 且没成功：不能出现「已连接」这种终态文案。
  assert.equal(tree.hasText('已连接'), false)
  await ui.harness.fire(poll, 'onClick')
  assert.equal(ui.calls.poll, 1, '点补轮询应调 onPoll')
  await ui.harness.fire(cancel, 'onClick')
  assert.equal(ui.calls.cancel, 1, '点取消应调 onCancel')
})

test('C pending：没有授权链接时不渲染死链接，按钮仍在', async () => {
  const ui = await bootDialog()
  ui.setRequest({ phase: 'pending', row: ui.row, sessionId: 'auth-2', authorizeUrl: '' })
  const tree = ui.render()
  assert.equal(tree.byAttr('href', '') === null || tree.byAttr('href') === null, true)
  assert.notEqual(tree.byAttr('data-connector-poll', 'qq-mail'), null)
})

test('D granted：显示服务名、可关闭，applied=false 时提示重启', async () => {
  const ui = await bootDialog()
  ui.setRequest({
    phase: 'granted',
    row: ui.row,
    serverName: 'bz_workbuddy_qq_mail',
    message: '已连接。',
  })
  let tree = ui.render()
  assert.equal(tree.hasText('QQ邮箱 · 已连接'), true)
  assert.equal(tree.hasText('bz_workbuddy_qq_mail'), true, '应展示挂载出的 MCP 服务名')
  assert.equal(tree.hasText('连接器已挂进当前会话'), true, 'applied 默认视为已挂载')
  const close = tree.byAttr('data-connector-close', 'qq-mail')
  assert.notEqual(close, null)
  await ui.harness.fire(close, 'onClick')
  assert.equal(ui.calls.close, 1)

  // 反向控制：applied=false 必须提示重启，而不是假装已挂进会话。
  ui.setRequest({
    phase: 'granted',
    row: ui.row,
    serverName: 'bz_workbuddy_qq_mail',
    applied: false,
  })
  tree = ui.render()
  assert.equal(tree.hasText('重启 DSH 后生效'), true, 'applied=false 应提示重启')
  assert.equal(tree.hasText('连接器已挂进当前会话'), false)
})

test('D2 granted + providerSide：标题是「已授权」，明确本机没挂 MCP server', async () => {
  const ui = await bootDialog()
  ui.setRequest({
    phase: 'granted',
    row: ui.row,
    applied: false,
    providerSide: true,
    message: '已在豆包侧完成授权。',
  })
  const tree = ui.render()
  assert.equal(tree.hasText('QQ邮箱 · 已授权'), true)
  assert.equal(tree.hasText('QQ邮箱 · 已连接'), false)
  assert.equal(tree.hasText('该连接器在豆包侧生效，本机没有挂载 MCP server'), true)
})

test('E failed：给原因与重试入口', async () => {
  const ui = await bootDialog()
  ui.setRequest({
    phase: 'failed',
    row: ui.row,
    message: '授权服务器拒绝了本次请求',
  })
  const tree = ui.render()
  assert.equal(tree.hasText('QQ邮箱 · 授权未完成'), true)
  assert.equal(tree.hasText('授权服务器拒绝了本次请求'), true, '失败原因应原样展示')
  const retry = tree.byAttr('data-connector-retry', 'qq-mail')
  assert.notEqual(retry, null)
  await ui.harness.fire(retry, 'onClick')
  assert.equal(ui.calls.retry, 1)
  // 失败态同样要有显式关闭入口（遮罩不关，按钮必须存在）。
  assert.notEqual(tree.byAttr('data-connector-cancel', 'qq-mail'), null)
  // 反向控制：没有 fallbackToToken 时不出现手动令牌降级按钮
  assert.equal(tree.byAttr('data-connector-fallback-token', 'qq-mail'), null)
})

test('E2 failed + fallbackToToken：展示「改用手动令牌连接」并触发回调', async () => {
  const ui = await bootDialog()
  ui.setRequest({
    phase: 'failed',
    row: ui.row,
    message: '回调地址不在受信任平台白名单内',
    fallbackToToken: true,
  })
  const tree = ui.render()
  const btn = tree.byAttr('data-connector-fallback-token', 'qq-mail')
  assert.notEqual(btn, null, 'fallbackToToken=true 时必须展示手动令牌降级按钮')
  await ui.harness.fire(btn, 'onClick')
  assert.equal(ui.calls.fallbackToken, 1)
})

test('F aborted：与 failed 同一组文案与重试入口', async () => {
  const ui = await bootDialog()
  ui.setRequest({ phase: 'aborted', row: ui.row, message: '授权流程已中断（宿主重启过或已超时）' })
  const tree = ui.render()
  assert.equal(tree.hasText('授权流程已中断'), true)
  assert.notEqual(tree.byAttr('data-connector-retry', 'qq-mail'), null)
})

test('G needs-token：凭据标签与提交入口', async () => {
  const ui = await bootDialog()
  ui.setRequest({
    phase: 'needs-token',
    row: ui.row,
    credentialLabel: '访问令牌',
    credentialHelp: '粘贴 TDX 开放平台颁发的令牌',
    authorizeUrl: 'https://openapi.baidu.com/oauth/2.0/authorize?redirect_uri=oob',
  })
  const tree = ui.render()
  assert.equal(tree.hasText('QQ邮箱 · 填写凭据'), true)
  assert.equal(tree.hasText('访问令牌'), true, '凭据标签由服务端下发')
  assert.equal(
    tree.hasText('https://openapi.baidu.com/oauth/2.0/authorize?redirect_uri=oob'),
    true,
    '百度 OOB 必须把授权链接放在表单上方，用户才能先授权再粘贴 token',
  )
  const submit = tree.byAttr('data-connector-token-submit', 'qq-mail')
  assert.notEqual(submit, null, '应有「保存并连接」提交按钮')
  assert.notEqual(tree.byAttr('data-connector-cancel', 'qq-mail'), null)
  // harness 的非受控 input 无法模拟真实 DOM value：这里走空提交路径，
  // 断言回调确实拿到 onSubmitToken（真实浏览器里拿到的是输入框内容）。
  await ui.harness.fire(submit, 'onClick')
  assert.deepEqual(ui.calls.tokens, [''])
})

test('H device-code：展示设备授权码、复制按钮、验证链接与轮询/取消入口', async () => {
  const ui = await bootDialog()
  ui.setRequest({
    phase: 'device-code',
    row: { providerId: 'workbuddy', id: 'github', name: 'GitHub' },
    sessionId: 'dev-1',
    userCode: 'ABCD-1234',
    verificationUri: 'https://github.com/login/device',
    verificationUriComplete: 'https://github.com/login/device?user_code=ABCD-1234',
    authorizeUrl: 'https://github.com/login/device?user_code=ABCD-1234',
  })
  const tree = ui.render()
  assert.equal(tree.hasText('GitHub · 等待授权'), true)
  const codeNode = tree.byAttr('data-connector-user-code', 'github')
  assert.notEqual(codeNode, null)
  assert.equal(tree.hasText('ABCD-1234'), true)
  assert.notEqual(tree.byAttr('data-connector-copy-code', 'github'), null)
  const link = tree.byAttr('href', 'https://github.com/login/device?user_code=ABCD-1234')
  assert.notEqual(link, null)
  assert.equal(tree.hasText('已连接'), false)

  await ui.harness.fire(tree.byAttr('data-connector-poll', 'github'), 'onClick')
  assert.equal(ui.calls.poll, 1)
  await ui.harness.fire(tree.byAttr('data-connector-cancel', 'github'), 'onClick')
  assert.equal(ui.calls.cancel, 1)
})
