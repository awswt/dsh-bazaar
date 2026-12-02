/**
 * 本地工具定义工厂。
 *
 * 为什么不直接依赖宿主内部包：工具定义只是普通数据——宿主 `ToolsService.register()`
 * 接受的形态是 `{ name, description, parameters, output: { schema, render }, execute }`，
 * 其中 `parameters` 就是标准 JSON Schema。本地直接构造该对象可保持零宿主运行期依赖，
 * 避免宿主升级导致兼容预检禁用工具服务。
 *
 * 与宿主实现的差异（刻意，由 `tool-def` 守卫测试锁死）：
 * - 参数 spec 展开成标准 JSON Schema（object 根），宿主与各 LLM 适配层都按这个形态消费；
 * - 参数校验只覆盖必填与标量类型；校验失败抛普通 `Error`；
 * - 宿主独有的可选呈现钩子只做透传。
 */
import type { PlainObject } from '../types/common.js'
import type { AgentLike } from '../types/dsh-host.js'

/** 本插件工具参数用到的标量类型。扩展前先看本文件开头的差异说明。 */
const SCALAR_TYPES = new Set<string>(['string', 'integer', 'number', 'boolean'])

export type ScalarParameterType = 'string' | 'integer' | 'number' | 'boolean'

export interface ToolParameterSpec {
  readonly type?: ScalarParameterType
  readonly required?: boolean
  readonly description?: string
  readonly [key: string]: unknown
}

export interface JsonSchemaProperty {
  type?: ScalarParameterType
  description?: string
  [key: string]: unknown
}

export interface ToolParametersJsonSchema {
  type: 'object'
  properties: Record<string, JsonSchemaProperty>
  required?: string[]
}

export interface ToolExecContext {
  agent?: AgentLike
  [key: string]: unknown
}

type InferScalar<T> = T extends 'string'
  ? string
  : T extends 'boolean'
    ? boolean
    : T extends 'number' | 'integer'
      ? number
      : unknown

export type InferToolArgs<TParams extends Record<string, ToolParameterSpec> | undefined> =
  TParams extends Record<string, ToolParameterSpec>
    ? {
        [K in keyof TParams as TParams[K]['required'] extends true ? K : never]: InferScalar<
          TParams[K]['type']
        >
      } & {
        [K in keyof TParams as TParams[K]['required'] extends true ? never : K]?: InferScalar<
          TParams[K]['type']
        >
      } & Record<string, unknown>
    : Record<string, unknown>

export interface ToolOutputSpec<TArgs = Record<string, unknown>, TResult = unknown> {
  schema?: PlainObject
  render: (args: TArgs, value: TResult) => unknown
  presentationMeta?: unknown
}

export interface DefineToolOptions<
  TParams extends Record<string, ToolParameterSpec> | undefined = undefined,
  TResult = unknown,
> {
  name: string
  description: string
  parameters?: TParams
  output: ToolOutputSpec<InferToolArgs<TParams>, TResult>
  execute: (args: InferToolArgs<TParams>, exec: ToolExecContext) => Promise<TResult> | TResult
  deferLoading?: boolean
  timeoutMs?: number
  finalizeContent?: unknown
  projectContent?: unknown
  presentCall?: unknown
  presentResult?: unknown
  isConcurrencySafe?: unknown
}

export interface DefinedTool<TArgs = Record<string, unknown>, TResult = unknown> {
  name: string
  description: string
  parameters: ToolParametersJsonSchema
  output: {
    schema: PlainObject
    render: (args: TArgs, value: TResult) => unknown
    presentationMeta?: unknown
  }
  execute: (args: unknown, exec?: ToolExecContext) => Promise<TResult>
  deferLoading?: boolean
  timeoutMs?: number
  finalizeContent?: unknown
  projectContent?: unknown
  presentCall?: unknown
  presentResult?: unknown
  isConcurrencySafe?: unknown
  [key: string]: unknown
}

/**
 * 把「逐属性声明」展开成标准 JSON Schema。
 *
 * 输入形态与宿主一致：`{ action: { type: 'string', required: true, description } }`。
 * `required` 是声明级标志，不属于 JSON Schema 的属性描述，展开时要摘掉。
 */
function parametersToJsonSchema(spec: unknown): ToolParametersJsonSchema {
  if (spec === undefined) return { type: 'object', properties: {} }
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError('defineTool(options): parameters must be a plain object of property specs')
  }
  const specRecord = spec as Record<string, unknown>
  const properties: Record<string, JsonSchemaProperty> = {}
  const required: string[] = []
  for (const key of Object.keys(specRecord)) {
    const declared = specRecord[key]
    if (declared === null || typeof declared !== 'object' || Array.isArray(declared)) {
      throw new TypeError(`defineTool(options): parameter "${key}" must be a plain object`)
    }
    // 显式解构而不是 delete：声明对象可能被调用方复用，不能改写它。
    const { required: isRequired, ...rest } = declared as Record<string, unknown>
    if (
      rest.type !== undefined &&
      (typeof rest.type !== 'string' || !SCALAR_TYPES.has(rest.type))
    ) {
      throw new TypeError(
        `defineTool(options): parameter "${key}" declares unsupported type "${String(rest.type)}" ` +
          `(supported: ${[...SCALAR_TYPES].join(', ')})`,
      )
    }
    properties[key] = { ...rest } as JsonSchemaProperty
    if (isRequired === true) required.push(key)
  }
  return required.length === 0
    ? { type: 'object', properties }
    : { type: 'object', properties, required }
}

/**
 * 逐个参数比对声明，返回路径式违规列表（空数组表示通过）。
 *
 * 模型生成的参数可能整体不是对象（`null`、字符串、数组），也可能多带未声明字段；
 * 前者拒绝，后者放行——多出来的字段不影响本插件的取值逻辑，为此报错只会制造噪声。
 */
function argsViolationsOf(schema: ToolParametersJsonSchema, args: unknown): string[] {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return ['arguments must be an object']
  }
  const record = args as Record<string, unknown>
  const violations: string[] = []
  for (const key of schema.required ?? []) {
    if (record[key] === undefined) violations.push(`${key} is required`)
  }
  for (const key of Object.keys(schema.properties)) {
    const value = record[key]
    if (value === undefined) continue
    const prop = schema.properties[key]
    const type = prop?.type
    if (type === undefined) continue
    let ok: boolean
    if (type === 'string') ok = typeof value === 'string'
    else if (type === 'boolean') ok = typeof value === 'boolean'
    else if (type === 'integer') ok = Number.isInteger(value)
    else ok = typeof value === 'number' && Number.isFinite(value)
    if (!ok) violations.push(`${key} must be ${type}`)
  }
  return violations
}

/**
 * 可选钩子的透传表：宿主认得这些键就继续用，不认得也不会被本工厂吞掉。
 */
const PASSTHROUGH_KEYS = [
  'finalizeContent',
  'projectContent',
  'presentCall',
  'presentResult',
  'isConcurrencySafe',
] as const

/**
 * 定义一个工具。
 *
 * 返回值的形状就是宿主 `ToolsService.register()` 直接吃的定义对象，调用点照旧写
 * `ctx.tools.register(defineTool({ ... }))`。
 */
export function defineTool<
  const TParams extends Record<string, ToolParameterSpec> | undefined = undefined,
  TResult = unknown,
>(options: DefineToolOptions<TParams, TResult>): DefinedTool<InferToolArgs<TParams>, TResult> {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('defineTool(options): options must be an object')
  }
  const { name, description, parameters, output } = options
  if (typeof name !== 'string' || name === '') {
    throw new TypeError('defineTool(options): name must be a non-empty string')
  }
  // run_code 是 PTC 模式的呈现传输保留名，宿主也会拒；在这里提前拒能更早暴露笔误。
  if (name === 'run_code') {
    throw new Error(`defineTool: tool name "${name}" is reserved and cannot be registered`)
  }
  if (typeof options.execute !== 'function') {
    throw new TypeError(`defineTool(${name}): execute must be a function`)
  }
  if (output === null || typeof output !== 'object' || typeof output.render !== 'function') {
    throw new TypeError(`defineTool(${name}): output must be { schema, render }`)
  }
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new Error(`defineTool(${name}): timeoutMs must be a positive finite number`)
    }
  }
  const parameterSchema = parametersToJsonSchema(parameters)
  const userExecute = options.execute
  const userRender = output.render

  const tool: DefinedTool<InferToolArgs<TParams>, TResult> = {
    name,
    description,
    parameters: parameterSchema,
    output: {
      schema: output.schema ?? { type: 'string' },
      render: (args, value) => userRender(args, value),
    },
    async execute(args: unknown, exec?: ToolExecContext): Promise<TResult> {
      const violations = argsViolationsOf(parameterSchema, args)
      if (violations.length > 0) {
        throw new Error(`${name}: invalid arguments: ${violations.join('; ')}`)
      }
      return userExecute(args as InferToolArgs<TParams>, exec as ToolExecContext)
    },
  }
  if (output.presentationMeta !== undefined) tool.output.presentationMeta = output.presentationMeta
  if (options.deferLoading !== undefined) tool.deferLoading = options.deferLoading
  if (options.timeoutMs !== undefined) tool.timeoutMs = options.timeoutMs
  for (const key of PASSTHROUGH_KEYS) {
    if (options[key] !== undefined) tool[key] = options[key]
  }
  return tool
}
