/**
 * 工具定义工厂与「宿主内部包不进运行依赖」的守卫。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  defineTool,
  type DefineToolOptions,
  type DefinedTool,
  type ToolParameterSpec,
} from '../dist/core/tool-def.js'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

const PARAMS: Record<string, ToolParameterSpec> = {
  action: { type: 'string', required: true, description: 'what to do' },
  force: { type: 'boolean', description: 'break a stale lock' },
  page: { type: 'number', description: 'page number' },
  limit: { type: 'integer', description: 'page size' },
}

type ProbeOptions = DefineToolOptions<Record<string, ToolParameterSpec>, unknown>
type ProbeTool = DefinedTool<Record<string, unknown>, unknown>

/**
 * 用例会故意传入畸形选项（`parameters: null`、`execute` 不是函数）验证工厂的运行期校验，
 * 所以 overrides 只能是 `Record<string, unknown>`；合并后的对象经 `unknown` 收窄到工厂入参类型，
 * 而不是用 `any` 绕过检查。
 */
function makeTool(overrides: Record<string, unknown> = {}): ProbeTool {
  const options: Record<string, unknown> = {
    name: 'probe',
    description: 'probe tool',
    parameters: PARAMS,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    async execute(args: Record<string, unknown>) {
      return `ran:${String(args.action)}`
    },
    ...overrides,
  }
  return defineTool(options as unknown as ProbeOptions)
}

test('parameters 展开成标准 JSON Schema 的 object 根', () => {
  const tool = makeTool()
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
    'action',
    'force',
    'limit',
    'page',
  ])
  assert.deepEqual(tool.parameters.required, ['action'])
})

test('声明级 required 不泄漏进属性 schema（反向控制：泄漏则宿主按 JSON Schema 校验会误判）', () => {
  const tool = makeTool()
  assert.equal(tool.parameters.properties.action?.type, 'string')
  assert.equal(tool.parameters.properties.action?.description, 'what to do')
  for (const [key, schema] of Object.entries(tool.parameters.properties)) {
    assert.equal(
      Object.hasOwn(schema, 'required'),
      false,
      `property ${key} must not carry the declaration-level "required" flag`,
    )
  }
})

test('没有必填项时不产出空的 required 数组', () => {
  const tool = defineTool({
    name: 'probe',
    description: 'probe',
    parameters: { query: { type: 'string' } },
    output: { schema: { type: 'string' }, render: () => [] },
    async execute() {
      return ''
    },
  })
  assert.equal(Object.hasOwn(tool.parameters, 'required'), false)
})

test('未声明 parameters 时给出空 object 根而不是 undefined', () => {
  const tool = defineTool({
    name: 'probe',
    description: 'probe',
    output: { schema: { type: 'string' }, render: () => [] },
    async execute() {
      return ''
    },
  })
  assert.deepEqual(tool.parameters, { type: 'object', properties: {} })
})

test('不支持的参数类型直接报错，而不是悄悄透传', () => {
  assert.throws(
    () => makeTool({ parameters: { nested: { type: 'object', properties: {} } } }),
    /unsupported type "object"/,
  )
})

test('参数声明本身形状不对就报错', () => {
  assert.throws(() => makeTool({ parameters: null }), /parameters must be a plain object/)
  assert.throws(() => makeTool({ parameters: ['action'] }), /parameters must be a plain object/)
  assert.throws(() => makeTool({ parameters: { action: 'string' } }), /must be a plain object/)
})

test('必填缺失时拒绝，并点名缺哪个字段', async () => {
  const tool = makeTool()
  await assert.rejects(() => tool.execute({}), /invalid arguments: action is required/)
})

test('标量类型不符时拒绝', async () => {
  const tool = makeTool()
  await assert.rejects(() => tool.execute({ action: 7 }), /action must be string/)
  await assert.rejects(() => tool.execute({ action: 'x', force: 'yes' }), /force must be boolean/)
  await assert.rejects(() => tool.execute({ action: 'x', page: '2' }), /page must be number/)
  await assert.rejects(() => tool.execute({ action: 'x', limit: 1.5 }), /limit must be integer/)
})

test('数值型拒绝 NaN / Infinity（宿主对 JSON 数值的边界）', async () => {
  const tool = makeTool()
  await assert.rejects(() => tool.execute({ action: 'x', page: NaN }), /page must be number/)
  await assert.rejects(
    () => tool.execute({ action: 'x', page: Number.POSITIVE_INFINITY }),
    /page must be number/,
  )
})

test('整个参数不是对象时拒绝', async () => {
  const tool = makeTool()
  await assert.rejects(
    () => tool.execute(null as unknown as Record<string, unknown>),
    /arguments must be an object/,
  )
  await assert.rejects(
    () => tool.execute('action=status' as unknown as Record<string, unknown>),
    /arguments must be an object/,
  )
  await assert.rejects(
    () => tool.execute([] as unknown as Record<string, unknown>),
    /arguments must be an object/,
  )
})

test('多带未声明字段放行（不影响取值，报错只会制造噪声）', async () => {
  const tool = makeTool()
  assert.equal(await tool.execute({ action: 'status', extra: 'ignored' }), 'ran:status')
})

test('合法参数原样交给 execute，并带上 exec', async () => {
  const seen: { args?: unknown; exec?: unknown } = {}
  const tool = makeTool({
    async execute(args: Record<string, unknown>, exec: unknown) {
      seen.args = args
      seen.exec = exec
      return 'ok'
    },
  })
  const exec = { agent: { id: 'a1' } }
  assert.equal(await tool.execute({ action: 'status', page: 2 }, exec), 'ok')
  assert.deepEqual(seen.args, { action: 'status', page: 2 })
  assert.equal(seen.exec, exec)
})

test('返回的定义带齐宿主 register() 要求的字段', () => {
  const tool = makeTool()
  assert.equal(tool.name, 'probe')
  assert.equal(tool.description, 'probe tool')
  assert.equal(typeof tool.execute, 'function')
  assert.equal(typeof tool.output, 'object')
  assert.equal(typeof tool.output.render, 'function')
  assert.deepEqual(tool.output.schema, { type: 'string' })
})

test('output.render 透传用户渲染器', () => {
  const tool = makeTool()
  assert.deepEqual(tool.output.render({ action: 'status' }, 'hello'), [
    { type: 'text', text: 'hello' },
  ])
})

test('缺 output.render 或 execute 直接报错', () => {
  assert.throws(
    () => makeTool({ output: { schema: { type: 'string' } } }),
    /output must be \{ schema, render \}/,
  )
  assert.throws(() => makeTool({ execute: 'not a function' }), /execute must be a function/)
})

test('run_code 是保留名，注册前就拒', () => {
  assert.throws(() => makeTool({ name: 'run_code' }), /reserved/)
})

test('timeoutMs 只接受正有限数', () => {
  assert.throws(() => makeTool({ timeoutMs: 0 }), /timeoutMs must be a positive finite number/)
  assert.throws(() => makeTool({ timeoutMs: -1 }), /timeoutMs must be a positive finite number/)
  assert.throws(() => makeTool({ timeoutMs: NaN }), /timeoutMs must be a positive finite number/)
  assert.equal(makeTool({ timeoutMs: 5000 }).timeoutMs, 5000)
})

function hostPackagesInDependencies(manifest: { dependencies?: Record<string, string> }): string[] {
  return Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith('@deepseek-ai/'))
}

test('package.json 的运行依赖里没有任何 @deepseek-ai/* 包', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
  }
  assert.deepEqual(
    hostPackagesInDependencies({ dependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.2' } }),
    ['@deepseek-ai/dsh-tools'],
  )
  assert.deepEqual(
    hostPackagesInDependencies(manifest),
    [],
    '把宿主内部包写成运行依赖会让包管理器在 profile 里装副本，导致宿主启动预检禁用 tools 服务',
  )
})

/** 在源码里找对宿主内部包的静态或动态 import（注释不算）。 */
export function hostImportsIn(source: string): string[] {
  const hits: string[] = []
  for (const raw of source.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue
    if (/^import\b[^\n]*from\s+['"]@deepseek-ai\//.test(line)) hits.push(line)
    if (/\bimport\(\s*['"]@deepseek-ai\//.test(line)) hits.push(line)
  }
  return hits
}

test('src/ 与 dist/ 下没有对 @deepseek-ai/* 的运行期 import', () => {
  const walk = (rel: string, exts: string[], out: string[]): string[] => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(next, exts, out)
      else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(next)
    }
    return out
  }
  const srcFiles = walk('src', ['.ts'], [])
  const distFiles = walk('dist', ['.js'], [])
  assert.ok(srcFiles.length >= 50, `src/ 扫描面太小，疑似扫漏了：${srcFiles.length} 个文件`)
  assert.ok(distFiles.length >= 50, `dist/ 扫描面太小，疑似扫漏了：${distFiles.length} 个文件`)

  assert.equal(hostImportsIn("import { defineTool } from '@deepseek-ai/dsh-tools'\n").length, 1)
  assert.equal(hostImportsIn("const tools = await import('@deepseek-ai/dsh-tools')\n").length, 1)
  assert.deepEqual(hostImportsIn("/** @param {import('@deepseek-ai/cordis').Context} ctx */\n"), [])

  const offenders: string[] = []
  for (const rel of [...srcFiles, ...distFiles]) {
    const source = readFileSync(path.join(root, rel), 'utf8')
    for (const hit of hostImportsIn(source)) offenders.push(`${rel}: ${hit}`)
  }
  assert.deepEqual(offenders, [], `这些文件把宿主内部包当成了运行依赖：\n${offenders.join('\n')}`)
})
