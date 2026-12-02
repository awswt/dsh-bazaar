/**
 * src/core/patch-writer.ts — profile `cordis.patch.yml` 的唯一写入口。
 *
 * 为什么要有这一层：patch 是**整个 profile 共享的一份文档**，`dsh-mcp-connector`、
 * `dsh-market`、本插件都在往里写。读-改-写必须串行 + 版本校验，否则两次并发连接
 * 会互相覆盖掉对方刚加的条目，而症状是「昨天连上的连接器今天不见了」——没有任何
 * 日志会指向这里。
 *
 * 版本校验用的是**内容 sha256**，不是 mtime：同一个文件在同一毫秒内被改两次时
 * mtime 可能不变，而内容一定变。
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { CODES, fail, ok } from '../provider/errors.js'
import type { FailEnvelope, LoggerLike, OkEnvelope } from '../types/common.js'
import { renameWithRetry } from './util.js'

export interface PatchWriterFs {
  readFile: (file: string, encoding: BufferEncoding) => Promise<string>
  mkdir: (dir: string, options?: { recursive?: boolean }) => Promise<unknown>
  writeFile: (file: string, data: string, encoding: BufferEncoding) => Promise<void>
  rename?: (from: string, to: string) => Promise<void>
}

export interface PatchWriterOptions {
  patchPathOf?: () => string
  fs?: PatchWriterFs
  logger?: LoggerLike
}

export type PatchWriteResult = OkEnvelope<{ changed: boolean }> | FailEnvelope

export interface PatchWriter {
  write: (mutate: (content: string) => string | undefined) => Promise<PatchWriteResult>
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorTextOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { message?: unknown }).message
    if (msg !== undefined && msg !== null) return String(msg)
  }
  return String(error)
}

/**
 * patch 文件被别家改过时的错误文案。点名文件与「重新连接一次」这个动作，
 * 而不是让人对着一个 hash 发呆。
 */
export function staleError(target: string): string {
  return `profile patch changed since it was read: ${target}`
}

/**
 * 建一个 patch 写者。
 *
 * `options.patchPathOf` 取 patch 绝对路径（函数形式：热重载后路径可能变，
 * 且入口装配里控制器在本模块之后创建，直接读会撞 TDZ）。
 * `options.fs` 默认 `node:fs/promises`，留成注入点用于并发版本校验测试。
 */
export function createPatchWriter(options: PatchWriterOptions = {}): PatchWriter {
  const io: PatchWriterFs = options.fs ?? fs
  const logger = options.logger
  const rawPatchPathOf = options.patchPathOf
  if (typeof rawPatchPathOf !== 'function') {
    throw new Error('patch writer 需要 patchPathOf()')
  }
  const resolvePatchPath: () => string = rawPatchPathOf

  /** 每进程一条写队列：`cordis.patch.yml` 只有一个，读写必须串行。 */
  let writeQueue: Promise<void> = Promise.resolve()

  /**
   * 串行执行一次「读 → 改 → 写」。`mutate(content)` 返回新内容；
   * 返回 `undefined` 表示不写（幂等短路）。
   */
  function write(mutate: (content: string) => string | undefined): Promise<PatchWriteResult> {
    const task: Promise<PatchWriteResult> = writeQueue.then(async () => {
      const patchPath = resolvePatchPath()
      // 整段只有一个出口：任何裸异常都必须折成失败信封。调用方（面板路由、agent 工具）
      // 按 `ok === false` 分支，不会去 catch —— 一个 ENOENT 穿出去就是 500，
      // 而它本来只是一句「这次没写成」。
      try {
        let before: string | null = null
        try {
          before = await io.readFile(patchPath, 'utf8')
        } catch (error) {
          if (errorCodeOf(error) !== 'ENOENT') throw error
        }
        const current = before ?? ''
        const version = createHash('sha256').update(current).digest('hex')
        const next = mutate(current)
        if (next === undefined) return ok({ changed: false })
        // 落盘前再读一次：自上一次读完到这个时刻，别的插件可能写过。
        let latest = ''
        try {
          latest = await io.readFile(patchPath, 'utf8')
        } catch (error) {
          if (errorCodeOf(error) !== 'ENOENT') throw error
        }
        if (createHash('sha256').update(latest).digest('hex') !== version) {
          return fail(CODES.CONNECTOR_HOT_APPLY, staleError(patchPath), { patchPath })
        }
        await io.mkdir(path.dirname(patchPath), { recursive: true })
        const tmp = `${patchPath}.${process.pid}.tmp`
        await io.writeFile(tmp, next, 'utf8')
        // 换名必须走 `renameWithRetry`：Windows 上 `cordis.patch.yml` 常被别的插件、
        // 编辑器或杀毒扫描持有句柄，裸 `rename` 会抛一次 `EPERM`。
        // 注入的 `io.rename` 照样走重试循环，用例注入的假 rename 不会被绕过。
        await renameWithRetry(tmp, patchPath, {
          rename: typeof io.rename === 'function' ? io.rename : undefined,
        })
        return ok({ changed: true })
      } catch (error) {
        logger?.warn?.('bazaar: could not write %s: %s', patchPath, errorTextOf(error))
        return fail(CODES.CONNECTOR_HOT_APPLY, '写入 profile patch 失败：' + errorTextOf(error), {
          patchPath,
        })
      }
    })
    // 队列自身必须永不 reject，否则一次失败会让后面所有写都卡在 rejected 链上。
    writeQueue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  return { write }
}
