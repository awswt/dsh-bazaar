#!/usr/bin/env node
/**
 * .http 链路脚本的可复现执行器（ijhttp 缺席时的兜底）。
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const DEFAULT_ENV_FILE = 'api-tests/http-client.env.json'

/** 单个请求的上限（毫秒）。 */
export const REQUEST_TIMEOUT_MS = 30_000

/** 超时错误用固定 code 标识，调用方（用例/CI）可以只判 code 而不解析文案。 */
export const TIMEOUT_CODE = 'BAZAAR_TEST_TIMEOUT'

export interface TimeoutErrorWithMeta extends Error {
  code: string
  file: string
  block: string
  timeoutMs: number
}

function timeoutError(file: string, label: string, timeoutMs: number): TimeoutErrorWithMeta {
  const error = new Error(
    `${file} @${label}: request exceeded ${timeoutMs}ms without a response ` +
      `(cancel via AbortSignal.timeout)`,
  ) as TimeoutErrorWithMeta
  error.code = TIMEOUT_CODE
  error.file = file
  error.block = label
  error.timeoutMs = timeoutMs
  return error
}

function isTimeout(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    /^Time(d)?outError$|^AbortError$/.test(String((error as { name?: unknown }).name ?? ''))
  )
}

export interface RunnerOptions {
  baseUrl?: string
  env?: string
  envFile?: string
  quiet?: boolean
  overrides?: Record<string, unknown>
  requestTimeoutMs?: number
}

interface RawBlock {
  title: string
  lines: string[]
}

interface ParsedBlock {
  name: string
  method: string
  url: string
  headers: Record<string, string>
  body: string
  script: string
  title: string
}

export interface BlockReport {
  label: string
  method: string
  url: string
  status: number
  tests: number
  verdict: 'PASS' | 'FAIL'
}

export interface ScriptTestEntry {
  name: string
  passed: boolean
  message?: string
}

export interface FileReport {
  file: string
  tests: ScriptTestEntry[]
  blocks: BlockReport[]
  logs: string[]
  requests: number
  quiet: boolean | undefined
}

export interface RunSummary {
  requests: number
  tests: number
  failures: number
  reports: FileReport[]
}

function parseArgs(argv: string[]) {
  const files: string[] = []
  const options = { baseUrl: '', env: '', envFile: DEFAULT_ENV_FILE, quiet: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--base-url') {
      options.baseUrl = String(argv[index + 1] ?? '')
      index += 1
      continue
    }
    if (arg === '--env') {
      options.env = String(argv[index + 1] ?? '')
      index += 1
      continue
    }
    if (arg === '--env-file') {
      options.envFile = String(argv[index + 1] ?? '')
      index += 1
      continue
    }
    if (arg === '--quiet') {
      options.quiet = true
      continue
    }
    if (arg.startsWith('--') === true) throw new Error(`unknown option: ${arg}`)
    files.push(arg)
  }
  if (files.length === 0) throw new Error('at least one .http file is required')
  return { files, options }
}

function splitBlocks(source: string): RawBlock[] {
  const blocks: RawBlock[] = []
  let current: RawBlock | null = null
  for (const line of source.split(/\r?\n/)) {
    if (/^###/.test(line) === true) {
      if (current !== null) blocks.push(current)
      current = { title: line.replace(/^#+\s*/, '').trim(), lines: [] }
      continue
    }
    if (current === null) current = { title: '', lines: [] }
    current.lines.push(line)
  }
  if (current !== null) blocks.push(current)
  return blocks.filter((block) => block.lines.some((line) => line.trim() !== ''))
}

function parseBlock(block: RawBlock): ParsedBlock | null {
  const lines = block.lines
  let index = 0
  let name = ''
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.trim() === '') {
      index += 1
      continue
    }
    const named = /^#\s*@name\s+(.+)$/.exec(line)
    if (named !== null) {
      name = (named[1] ?? '').trim()
      index += 1
      continue
    }
    if (line.trim().startsWith('#') === true) {
      index += 1
      continue
    }
    break
  }
  if (index >= lines.length) return null
  const requestMatch = /^([A-Z]+)\s+(\S+)$/.exec((lines[index] ?? '').trim())
  if (requestMatch === null) return null
  const method = requestMatch[1] ?? ''
  const url = requestMatch[2] ?? ''
  index += 1

  const headers: Record<string, string> = {}
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.startsWith('>') === true) break
    if (line.trim() === '') {
      index += 1
      break
    }
    const headerMatch = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line)
    if (headerMatch === null) break
    headers[headerMatch[1] ?? ''] = (headerMatch[2] ?? '').trim()
    index += 1
  }

  const bodyLines: string[] = []
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.startsWith('>') === true) break
    bodyLines.push(line)
    index += 1
  }

  let script = ''
  if (index < lines.length) {
    const scriptMatch = />\s*\{%([\s\S]*?)%\}/.exec(lines.slice(index).join('\n'))
    if (scriptMatch !== null) script = scriptMatch[1] ?? ''
  }
  return {
    name,
    method,
    url,
    headers,
    body: bodyLines.join('\n').trim(),
    script,
    title: block.title,
  }
}

function substitute(
  text: string,
  scope: Record<string, unknown>,
): { text: string; missing: string[] } {
  const missing: string[] = []
  const out = String(text).replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (whole, key: string) => {
    if (Object.hasOwn(scope, key) === true && scope[key] !== undefined) return String(scope[key])
    missing.push(key)
    return whole
  })
  return { text: out, missing }
}

function createClient(report: FileReport) {
  const globals = new Map<string, unknown>()
  return {
    globals,
    global: {
      set(key: string, value: unknown) {
        globals.set(key, value)
      },
      get(key: string) {
        return globals.get(key)
      },
      isEmpty() {
        return globals.size === 0
      },
      clearAll() {
        globals.clear()
      },
    },
    assert(condition: unknown, message?: unknown) {
      if (condition !== true)
        throw new Error(message === undefined ? 'assertion failed' : String(message))
    },
    test(name: string, fn: () => void) {
      try {
        fn()
        report.tests.push({ name, passed: true })
      } catch (error) {
        report.tests.push({
          name,
          passed: false,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    },
    log(text: unknown) {
      if (report.quiet !== true) report.logs.push(String(text))
    },
  }
}

async function loadEnvScope(
  envFile: string,
  envName: string,
): Promise<{ name: string; scope: Record<string, unknown> }> {
  const file = path.resolve(envFile)
  if (existsSync(file) === false) return { name: '', scope: {} }
  const parsed = JSON.parse(await readFile(file, 'utf8')) as Record<string, Record<string, unknown>>
  const names = Object.keys(parsed)
  const chosen = envName !== '' ? envName : names[0]
  if (chosen === undefined || parsed[chosen] === undefined) {
    throw new Error(
      `env "${envName}" not found in ${envFile} (have: ${names.join(', ') || 'none'})`,
    )
  }
  return { name: chosen, scope: { ...parsed[chosen] } }
}

async function runFile(
  file: string,
  options: RunnerOptions,
  env: { scope: Record<string, unknown> },
): Promise<FileReport> {
  const source = await readFile(file, 'utf8')
  const report: FileReport = {
    file,
    tests: [],
    blocks: [],
    logs: [],
    requests: 0,
    quiet: options.quiet,
  }
  const client = createClient(report)

  for (const block of splitBlocks(source)) {
    const parsed = parseBlock(block)
    if (parsed === null) continue
    const label = parsed.name === '' ? parsed.title : parsed.name
    const scope: Record<string, unknown> = {
      ...env.scope,
      ...options.overrides,
      ...Object.fromEntries(client.globals),
    }
    const url = substitute(parsed.url, scope)
    const body = substitute(parsed.body, scope)
    if (url.missing.length > 0) {
      throw new Error(
        `${file} @${label}: unresolved variable(s) ${url.missing.join(', ')} in ${parsed.url}`,
      )
    }
    if (body.missing.length > 0) {
      throw new Error(
        `${file} @${label}: unresolved variable(s) ${body.missing.join(', ')} in body`,
      )
    }

    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed.headers)) {
      headers[key] = substitute(value, scope).text
    }
    const init: RequestInit = { method: parsed.method, headers }
    if (body.text !== '') {
      init.body = body.text
      if (Object.keys(headers).some((key) => key.toLowerCase() === 'content-type') === false) {
        headers['Content-Type'] = 'application/json'
      }
    }

    report.requests += 1
    const blockStart = report.tests.length
    const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
    let response: Response
    try {
      response = await fetch(url.text, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      if (isTimeout(error) === true) throw timeoutError(file, label, timeoutMs)
      throw error
    }
    const text = await response.text()
    let parsedBody: unknown
    try {
      parsedBody = text === '' ? null : JSON.parse(text)
    } catch {
      parsedBody = text
    }
    if (parsed.script.trim() !== '') {
      const runner = new Function('client', 'response', parsed.script) as (
        c: typeof client,
        r: { status: number; body: unknown; headers: Record<string, string> },
      ) => void
      runner(client, {
        status: response.status,
        body: parsedBody,
        headers: Object.fromEntries(response.headers),
      })
    }
    const blockTests = report.tests.slice(blockStart)
    const blockFailed = blockTests.some((test) => test.passed !== true)
    report.blocks.push({
      label,
      method: parsed.method,
      url: url.text,
      status: response.status,
      tests: blockTests.length,
      verdict: blockFailed ? 'FAIL' : 'PASS',
    })
    if (report.quiet !== true) {
      const verdict = blockFailed ? 'FAIL' : 'PASS'
      process.stdout.write(
        `  ${verdict} ${parsed.method} ${url.text} @${label} -> ${response.status}\n`,
      )
    }
  }
  return report
}

/** 跑一批 .http 文件，返回汇总（供 CLI 与本仓的链路用例共用）。 */
export async function runFiles({
  files,
  options,
  env,
}: {
  files: string[]
  options: RunnerOptions
  env: { scope: Record<string, unknown> }
}): Promise<RunSummary> {
  const summary: RunSummary = { requests: 0, tests: 0, failures: 0, reports: [] }
  for (const file of files) {
    const report = await runFile(file, options, env)
    summary.reports.push(report)
    summary.requests += report.requests
    summary.tests += report.tests.length
    const failed = report.tests.filter((test) => test.passed !== true)
    summary.failures += failed.length
    for (const test of failed) {
      process.stdout.write(
        `  FAIL ${path.basename(file)} :: ${test.name} -> ${test.message ?? ''}\n`,
      )
    }
  }
  return summary
}

/** 装载环境文件并按名字取一段；用例可直接复用同一份 env 文件。 */
export function loadEnv(
  envFile: string,
  envName = '',
): Promise<{ name: string; scope: Record<string, unknown> }> {
  return loadEnvScope(envFile, envName)
}

/** 解析参数、装载环境、跑文件、按失败数落退出码。 */
export async function main(argv = process.argv.slice(2)): Promise<RunSummary> {
  const { files, options } = parseArgs(argv)
  const env = await loadEnvScope(options.envFile, options.env)
  const overrides = options.baseUrl === '' ? {} : { BASE_URL: options.baseUrl }
  if (options.quiet !== true) process.stdout.write(`env=${env.name} files=${files.length}\n`)

  const summary = await runFiles({ files, options: { ...options, overrides }, env })
  process.stdout.write(
    `requests=${summary.requests} tests=${summary.tests} failed=${summary.failures}\n`,
  )
  if (summary.failures > 0) process.exitCode = 1
  return summary
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`api-script-runner: ${message}\n`)
    process.exitCode = 1
  })
}
