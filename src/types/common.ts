/**
 * 跨层共享的基础结构化类型（纯类型定义，零运行期产物）。
 */

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonArray
export type JsonObject = { [key: string]: JsonValue | undefined }
export type JsonArray = JsonValue[]

export type PlainObject = Record<string, unknown>

export type Disposer = () => void

export interface LoggerLike {
  debug?: (...args: unknown[]) => void
  info?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
}

export type FetchLike = typeof fetch

export interface UrlConfig {
  readonly allowHosts?: readonly string[]
  readonly allowInsecureLoopback?: boolean
}

export interface FailEnvelope {
  ok: false
  code: string
  message: string
  [key: string]: unknown
}

export type OkEnvelope<T extends object = PlainObject> = {
  ok: true
} & T

export type ResultEnvelope<T extends object = PlainObject> = OkEnvelope<T> | FailEnvelope

export interface FsPromisesLike {
  mkdir: (
    dir: string,
    options?: { recursive?: boolean; mode?: number },
  ) => Promise<string | undefined>
  readFile: {
    (file: string, encoding: BufferEncoding): Promise<string>
    (file: string): Promise<Buffer>
  }
  writeFile: (
    file: string,
    data: string | Uint8Array,
    options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
  ) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  readdir: (
    dir: string,
    options: { withFileTypes: true },
  ) => Promise<Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>>
  stat: (target: string) => Promise<{ size: number; mtimeMs?: number }>
  rm: (target: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>
}
