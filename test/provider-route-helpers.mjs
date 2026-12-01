// 两份 provider 路由测试共用的假宿主（v1.2.97）：FakeResponse / fakeRequest / fakeWebServer 各只写一份。
// fakeRequest 的 headers 是可选参（provider-routes 侧需要自定义头），缺省与旧两份逐字版本一致。
import { Readable } from 'node:stream'

export class FakeResponse {
  constructor() {
    this.statusCode = undefined
    this.headers = undefined
    this.body = ''
  }
  writeHead(status, headers) {
    this.statusCode = status
    this.headers = headers
  }
  end(payload) {
    this.body = String(payload ?? '')
  }
  json() {
    return JSON.parse(this.body)
  }
}

export function fakeRequest(method, url, body, headers = {}) {
  const request = new Readable({ read() {} })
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

export function fakeWebServer() {
  const routes = new Map()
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
