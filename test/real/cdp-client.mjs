// 真机 CDP 客户端（开发测试用，不发布）。
//
// 只做 UI 套件需要的几件事：列 target、连 page、Runtime.evaluate、点击、等待、
// 截图、收集控制台 error。Node 22 自带 WebSocket，不引第三方依赖。

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export async function listTargets(port, timeoutMs = 3000) {
  const response = await fetch('http://127.0.0.1:' + String(port) + '/json/list', {
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error('CDP /json/list 返回 ' + String(response.status))
  return response.json()
}

export async function waitForTargets(port, predicate, timeoutMs = 30000, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs
  let last = []
  while (Date.now() < deadline) {
    try {
      last = await listTargets(port)
      const match = last.find(predicate)
      if (match !== undefined) return match
    } catch {
      // 端口还没起来，继续等。
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(
    '等待 CDP target 超时；最后看到的 target：' +
      JSON.stringify(last.map((item) => ({ type: item.type, title: item.title, url: item.url }))),
  )
}

export class CdpClient {
  constructor(wsUrl, { timeoutMs = 15000 } = {}) {
    this.wsUrl = wsUrl
    this.timeoutMs = timeoutMs
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.events = new Map()
    this.consoleErrors = []
    this.closed = false
  }

  async connect() {
    const ws = new globalThis.WebSocket(this.wsUrl)
    this.ws = ws
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), this.timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', (event) => {
        clearTimeout(timer)
        reject(new Error('CDP WebSocket 连接失败：' + String(event?.message ?? 'error')))
      })
    })
    ws.addEventListener('message', (event) => this.onMessage(event))
    ws.addEventListener('close', () => {
      this.closed = true
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error('CDP 连接已断开'))
      }
      this.pending.clear()
    })
    await this.send('Runtime.enable', {})
    await this.send('Page.enable', {})
    await this.send('Log.enable', {})
    return this
  }

  onMessage(event) {
    let message
    try {
      message = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (message.id !== undefined) {
      const waiter = this.pending.get(message.id)
      if (waiter === undefined) return
      this.pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.error !== undefined) {
        waiter.reject(new Error(message.error.message ?? JSON.stringify(message.error)))
      } else {
        waiter.resolve(message.result ?? {})
      }
      return
    }
    if (message.method === 'Runtime.exceptionThrown') {
      this.consoleErrors.push({
        source: 'exception',
        text: message.params?.exceptionDetails?.text ?? 'Runtime.exceptionThrown',
        url: message.params?.exceptionDetails?.url ?? '',
        lineNumber: message.params?.exceptionDetails?.lineNumber ?? -1,
      })
    }
    if (message.method === 'Log.entryAdded' && message.params?.entry?.level === 'error') {
      const entry = message.params.entry
      this.consoleErrors.push({
        source: entry.source ?? 'log',
        text: entry.text ?? '',
        url: entry.url ?? '',
        lineNumber: entry.lineNumber ?? -1,
      })
    }
    for (const handler of this.events.get(message.method) ?? []) handler(message.params)
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP 已关闭'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('CDP 命令超时：' + method))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
    })
    if (result.exceptionDetails !== undefined) {
      throw new Error(
        '页面表达式抛错：' +
          String(result.exceptionDetails.text ?? '') +
          ' ' +
          String(result.exceptionDetails.exception?.description ?? ''),
      )
    }
    return result.result?.value
  }

  async click(selector) {
    const found = await this.evaluate(
      '(() => { const el = document.querySelector(' +
        JSON.stringify(selector) +
        '); if (el === null) return false; el.click(); return true })()',
    )
    if (found !== true) throw new Error('点击失败，找不到元素：' + selector)
  }

  async waitFor(expression, timeoutMs = 8000, intervalMs = 100) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if ((await this.evaluate(expression)) === true) return true
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
    return false
  }

  async screenshot(file) {
    const shot = await this.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    })
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, Buffer.from(String(shot.data ?? ''), 'base64'))
    return file
  }

  async pressEscape() {
    for (const type of ['keyDown', 'keyUp']) {
      await this.send('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      })
    }
  }

  close() {
    try {
      this.ws?.close()
    } catch {
      // 忽略关闭错误。
    }
  }
}
