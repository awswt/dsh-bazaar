// provider 路由测试共用的假宿主：FakeResponse / fakeRequest / fakeWebServer。
import { Readable } from 'node:stream'

export class FakeResponse {
  statusCode: number | undefined
  headers: Record<string, unknown> | undefined
  body: string

  constructor() {
    this.statusCode = undefined
    this.headers = undefined
    this.body = ''
  }

  writeHead(status: number, headers?: Record<string, unknown>): void {
    this.statusCode = status
    this.headers = headers
  }

  end(payload?: unknown): void {
    this.body = String(payload ?? '')
  }

  json<T = Record<string, unknown>>(): T {
    return JSON.parse(this.body) as T
  }
}

export type FakeHttpRequest = Readable & {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
}

export function fakeRequest(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string | string[] | undefined> = {},
): FakeHttpRequest {
  const request = new Readable({ read() {} }) as FakeHttpRequest
  request.method = method
  request.url = url
  request.headers = { host: '127.0.0.1:3080', ...headers }
  if (body !== undefined) {
    setImmediate(() => {
      request.push(JSON.stringify(body))
      request.push(null)
    })
  } else {
    setImmediate(() => request.push(null))
  }
  return request
}

export type RouteHandler = (req: FakeHttpRequest, res: FakeResponse) => unknown

export function fakeWebServer(): {
  routes: Map<string, RouteHandler>
  webServer: {
    register: (spec: { kind: string; path: string; handler: RouteHandler }) => () => boolean
  }
} {
  const routes = new Map<string, RouteHandler>()
  return {
    routes,
    webServer: {
      register(spec) {
        routes.set(spec.kind + ' ' + spec.path, spec.handler)
        return () => routes.delete(spec.kind + ' ' + spec.path)
      },
    },
  }
}
