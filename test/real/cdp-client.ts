// 真机 CDP 客户端（开发测试用，不发布）。
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface CdpTarget {
  type?: string
  title?: string
  url?: string
  webSocketDebuggerUrl?: string
}

export interface CdpConsoleError {
  source: string
  text: string
  url: string
  lineNumber: number
}

interface PendingCommand {
  resolve: (value: Record<string, unknown>) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export async function listTargets(port: number, timeoutMs = 3000): Promise<CdpTarget[]> {
  const response = await fetch('http://127.0.0.1:' + String(port) + '/json/list', {
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error('CDP /json/list 返回 ' + String(response.status))
  return (await response.json()) as CdpTarget[]
}

export async function waitForTargets(
  port: number,
  predicate: (item: CdpTarget) => boolean,
  timeoutMs = 30000,
  intervalMs = 1000,
): Promise<CdpTarget> {
  const deadline = Date.now() + timeoutMs
  let last: CdpTarget[] = []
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
  wsUrl: string
  timeoutMs: number
  ws: WebSocket | null
  nextId: number
  pending: Map<number, PendingCommand>
  events: Map<string, Array<(params: unknown) => void>>
  consoleErrors: CdpConsoleError[]
  closed: boolean

  constructor(wsUrl: string, { timeoutMs = 15000 }: { timeoutMs?: number } = {}) {
    this.wsUrl = wsUrl
    this.timeoutMs = timeoutMs
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.events = new Map()
    this.consoleErrors = []
    this.closed = false
  }

  async connect(): Promise<this> {
    const ws = new globalThis.WebSocket(this.wsUrl)
    this.ws = ws
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), this.timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', (event) => {
        clearTimeout(timer)
        const msg = (event as { message?: unknown }).message
        reject(new Error('CDP WebSocket 连接失败：' + String(msg ?? 'error')))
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

  onMessage(event: MessageEvent): void {
    let message: {
      id?: number
      error?: { message?: string }
      result?: Record<string, unknown>
      method?: string
      params?: {
        exceptionDetails?: { text?: string; url?: string; lineNumber?: number }
        entry?: {
          level?: string
          source?: string
          text?: string
          url?: string
          lineNumber?: number
        }
      }
    }
    try {
      message = JSON.parse(String(event.data)) as typeof message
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
    if (message.method !== undefined) {
      for (const handler of this.events.get(message.method) ?? []) handler(message.params)
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closed || this.ws === null) return Promise.reject(new Error('CDP 已关闭'))
    const id = this.nextId++
    const ws = this.ws
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('CDP 命令超时：' + method))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate<T = unknown>(
    expression: string,
    {
      awaitPromise = true,
      returnByValue = true,
    }: { awaitPromise?: boolean; returnByValue?: boolean } = {},
  ): Promise<T> {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
    })
    const exceptionDetails = result.exceptionDetails as
      { text?: string; exception?: { description?: string } } | undefined
    if (exceptionDetails !== undefined) {
      throw new Error(
        '页面表达式抛错：' +
          String(exceptionDetails.text ?? '') +
          ' ' +
          String(exceptionDetails.exception?.description ?? ''),
      )
    }
    const inner = result.result as { value?: unknown } | undefined
    return inner?.value as T
  }

  async click(selector: string): Promise<void> {
    const found = await this.evaluate<boolean>(
      '(() => { const el = document.querySelector(' +
        JSON.stringify(selector) +
        '); if (el === null) return false; el.click(); return true })()',
    )
    if (found !== true) throw new Error('点击失败，找不到元素：' + selector)
  }

  async waitFor(expression: string, timeoutMs = 8000, intervalMs = 100): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if ((await this.evaluate<boolean>(expression)) === true) return true
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
    return false
  }

  async screenshot(file: string): Promise<string> {
    const shot = await this.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    })
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, Buffer.from(String(shot.data ?? ''), 'base64'))
    return file
  }

  async pressEscape(): Promise<void> {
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

  close(): void {
    try {
      this.ws?.close()
    } catch {
      // 忽略关闭错误。
    }
  }
}
