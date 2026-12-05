/**
 * Legacy MCP HTTP+SSE → stdio bridge.
 *
 * DSH 宿主的 `@deepseek-ai/dsh-mcp-client` 只支持 `stdio` 与
 * `streamable-http` 两种 transport；把 `transport: sse` 写进 patch 会被 schema
 * 拒绝，表现就是「连接成功、tools/list 为 0」。这个桥用一个轻量 stdio 进程
 * 连上旧式 SSE 端点，把 JSON-RPC 原样转发，宿主只看到标准 stdio。
 *
 * 配置全部来自环境变量，由 `connector-provision` 用 `${credential:REF}` 模板
 * 注入；令牌不落任何明文文件。
 *
 *   BAZAAR_MCP_URL      SSE 端点（可已带 access_token 查询参数）
 *   BAZAAR_MCP_HEADERS  JSON 对象，可选的额外请求头
 */

import { createInterface } from 'node:readline'
import https from 'node:https'
import http from 'node:http'

const url = process.env.BAZAAR_MCP_URL ?? ''
if (!url) {
  process.stderr.write('legacy-sse-bridge: BAZAAR_MCP_URL is required\n')
  process.exit(1)
}

const authToken = (process.env.BAZAAR_MCP_AUTH_TOKEN ?? '').trim()
const RESERVED_HEADERS = new Set(['accept', 'content-type', 'content-length'])
if (authToken !== '') RESERVED_HEADERS.add('authorization')

let headers = {}
try {
  const parsed = JSON.parse(process.env.BAZAAR_MCP_HEADERS ?? '{}')
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      if (RESERVED_HEADERS.has(key.toLowerCase())) continue
      if (typeof value === 'string') headers[key] = value
    }
  }
} catch {
  process.stderr.write('legacy-sse-bridge: BAZAAR_MCP_HEADERS is not valid JSON\n')
  process.exit(1)
}
if (authToken !== '') {
  headers.Authorization = `Bearer ${authToken}`
}

const target = new URL(url)
const requestModule = target.protocol === 'https:' ? https : http
if (target.protocol !== 'https:' && target.protocol !== 'http:') {
  process.stderr.write('legacy-sse-bridge: only http/https SSE endpoints are supported\n')
  process.exit(1)
}

let endpoint = null
let closed = false
let queue = []
const sseRequest = requestModule.request(
  target,
  {
    method: 'GET',
    headers: { ...headers, Accept: 'text/event-stream' },
  },
  (response) => {
    if (response.statusCode !== 200) {
      process.stderr.write(`legacy-sse-bridge: SSE HTTP ${String(response.statusCode)}\n`)
      process.exit(1)
    }
    response.setEncoding('utf8')
    let buffer = ''
    let event = ''
    let data = []
    response.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (line === '') {
          if (data.length > 0) dispatch(event, data.join('\n'))
          event = ''
          data = []
          continue
        }
        if (line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
        if (field === 'event') event = value
        if (field === 'data') data.push(value)
      }
    })
    response.on('end', () => {
      if (!closed) {
        process.stderr.write('legacy-sse-bridge: SSE stream closed\n')
        process.exit(1)
      }
    })
  },
)

sseRequest.on('error', (error) => {
  if (closed) return
  process.stderr.write(`legacy-sse-bridge: ${error.message}\n`)
  process.exit(1)
})
sseRequest.end()

function dispatch(event, raw) {
  if (event === 'endpoint') {
    if (endpoint !== null) {
      process.stderr.write('legacy-sse-bridge: repeated endpoint event\n')
      process.exit(1)
    }
    let resolved
    try {
      resolved = new URL(raw, target)
    } catch {
      process.stderr.write('legacy-sse-bridge: invalid endpoint URL\n')
      process.exit(1)
    }
    if (
      (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') ||
      resolved.origin !== target.origin
    ) {
      process.stderr.write('legacy-sse-bridge: endpoint origin mismatch\n')
      process.exit(1)
    }
    endpoint = resolved.href
    const pending = queue
    queue = []
    for (const message of pending) void post(message)
    return
  }
  if (event !== '' && event !== 'message') return
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    process.stderr.write('legacy-sse-bridge: invalid JSON from SSE\n')
    return
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.jsonrpc !== '2.0') return
  writeLine(parsed)
}

function writeLine(value) {
  process.stdout.write(JSON.stringify(value) + '\n')
}

function post(message) {
  if (endpoint === null) {
    queue.push(message)
    return
  }
  const endpointUrl = new URL(endpoint)
  const module = endpointUrl.protocol === 'https:' ? https : http
  const body = JSON.stringify(message)
  const request = module.request(
    endpointUrl,
    {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    },
    (response) => {
      response.resume()
      if (response.statusCode !== 200 && response.statusCode !== 202) {
        const msg = `POST HTTP ${String(response.statusCode)}`
        process.stderr.write(`legacy-sse-bridge: ${msg}\n`)
        if (message !== null && typeof message === 'object' && message.id !== undefined) {
          writeLine({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: msg },
          })
        }
      }
    },
  )
  request.on('error', (error) => {
    process.stderr.write(`legacy-sse-bridge: POST ${error.message}\n`)
    if (message !== null && typeof message === 'object' && message.id !== undefined) {
      writeLine({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32000, message: error.message },
      })
    }
  })
  request.end(body)
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', (line) => {
  const trimmed = line.trim()
  if (trimmed === '') return
  let message
  try {
    message = JSON.parse(trimmed)
  } catch {
    process.stderr.write('legacy-sse-bridge: invalid JSON from stdin\n')
    return
  }
  if (message === null || typeof message !== 'object' || message.jsonrpc !== '2.0') return
  post(message)
})

function close() {
  closed = true
  input.close()
  sseRequest.destroy()
}
input.on('close', close)
process.on('SIGTERM', close)
process.on('SIGINT', close)
