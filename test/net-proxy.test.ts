/**
 * src/core/net-proxy.ts 单元测试：代理规则解析、排除名单、CONNECT 隧道传输与不可达回落。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import {
  clearSystemProxyCache,
  fetchWithSystemProxy,
  parseProxyServer,
  resolveSystemProxy,
  shouldBypassProxy,
} from '../dist/core/net-proxy.js'

test('parseProxyServer 支持纯地址、http URL 与多协议映射', () => {
  assert.deepEqual(parseProxyServer('127.0.0.1:7890'), {
    host: '127.0.0.1',
    port: 7890,
    href: 'http://127.0.0.1:7890/',
  })
  assert.deepEqual(parseProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891', 'https'), {
    host: '127.0.0.1',
    port: 7891,
    href: 'http://127.0.0.1:7891/',
  })
  assert.equal(parseProxyServer('socks=127.0.0.1:7891'), null)
  assert.equal(parseProxyServer(''), null)
})

test('shouldBypassProxy 屏蔽回环、本机域名与通配排除项（含反向控制）', () => {
  assert.equal(shouldBypassProxy('127.0.0.1', ''), true)
  assert.equal(shouldBypassProxy('localhost', ''), true)
  assert.equal(shouldBypassProxy('intranet', '<local>'), true)
  assert.equal(shouldBypassProxy('api.internal.corp', '*.internal.corp'), true)
  // 反向控制：不在排除表中的外部域名走代理
  assert.equal(shouldBypassProxy('github.com', 'localhost;*.internal.corp;<local>'), false)
})

test('resolveSystemProxy 优先环境变量，其次 WinINET 注册表并支持缓存禁用', async () => {
  clearSystemProxyCache()
  const viaEnv = await resolveSystemProxy('https://github.com/login/device/code', {
    env: { HTTPS_PROXY: 'http://127.0.0.1:8888' },
  })
  assert.ok(viaEnv !== null)
  assert.equal(viaEnv.port, 8888)

  const viaReg = await resolveSystemProxy('https://github.com/login/device/code', {
    env: {},
    platform: 'win32',
    queryWinInet: async () => ({ enabled: true, server: '127.0.0.1:7890', override: '<local>' }),
  })
  assert.ok(viaReg !== null)
  assert.equal(viaReg.port, 7890)

  const disabled = await resolveSystemProxy('https://github.com/login/device/code', {
    env: {},
    platform: 'win32',
    queryWinInet: async () => ({ enabled: false, server: '127.0.0.1:7890', override: '' }),
  })
  assert.equal(disabled, null)

  // 回环与 http 目标即使系统代理开启也不走隧道
  assert.equal(
    await resolveSystemProxy('https://127.0.0.1:8443/cb', {
      env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
    }),
    null,
  )
  assert.equal(
    await resolveSystemProxy('http://github.com/', {
      env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
    }),
    null,
  )
})

test('fetchWithSystemProxy 在代理端口不可达时自动回落直连，不卡死请求', async () => {
  const server = http.createServer((_req, res) => {
    res.end('ok')
  })
  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', () => r())
  })
  const serverAddr = server.address()
  const port = serverAddr !== null && typeof serverAddr === 'object' ? serverAddr.port : 0
  await new Promise<void>((r) => {
    server.close(() => r())
  })

  // 取一个确认未监听的死端口当代理，验证 CONNECT 失败自动回落 fallbackFetch
  const unused = net.createServer()
  await new Promise<void>((r) => {
    unused.listen(0, '127.0.0.1', () => r())
  })
  const unusedAddr = unused.address()
  assert.ok(unusedAddr !== null && typeof unusedAddr === 'object')
  const deadPort = unusedAddr.port
  await new Promise<void>((r) => {
    unused.close(() => r())
  })
  void port

  let directCalled = 0
  const resp = await fetchWithSystemProxy(
    'https://github.com/login/device/code',
    { method: 'POST' },
    async () => {
      directCalled += 1
      return new Response('fallback-ok', { status: 200 })
    },
    {
      env: { HTTPS_PROXY: `http://127.0.0.1:${deadPort}` },
    },
  )
  assert.equal(directCalled, 1)
  assert.equal(await resp.text(), 'fallback-ok')
})
