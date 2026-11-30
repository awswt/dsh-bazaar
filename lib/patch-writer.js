/**
 * lib/patch-writer.js — profile `cordis.patch.yml` 的唯一写入口。
 *
 * 为什么要有这一层：patch 是**整个 profile 共享的一份文档**，`dsh-mcp-connector`、
 * `dsh-market`、本插件都在往里写。读-改-写必须串行 + 版本校验，否则两次并发连接
 * 会互相覆盖掉对方刚加的条目，而症状是「昨天连上的连接器今天不见了」——没有任何
 * 日志会指向这里。
 *
 * 这条闸以前只长在 `connector-provision.js` 的闭包里，`lib/connectors.js` 还留着
 * 一条 `readPatch()` / `writePatch()` 的降级路径（provisioner 不可用时走），那条路
 * 无锁、无版本校验、裸 `rename`。同一个文件的两种写法迟早会被抄错，所以闸被提到
 * 这里：**想写 patch，只有 `createPatchWriter().write(mutate)` 一条路**。
 *
 * 版本校验用的是**内容 sha256**，不是 mtime：同一个文件在同一毫秒内被改两次时
 * mtime 可能不变，而内容一定变。
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { CODES, fail, ok } from './provider/errors.js'
import { renameWithRetry } from './util.js'

/**
 * patch 文件被别家改过时的错误文案。点名文件与「重新连接一次」这个动作，
 * 而不是让人对着一个 hash 发呆。
 * @param {string} target
 * @returns {string}
 */
export function staleError(target) {
  return `profile patch changed since it was read: ${target}`
}

/**
 * 建一个 patch 写者。
 *
 * @param {object} options
 * @param {() => string} options.patchPathOf 取 patch 绝对路径（函数形式：热重载后
 *   路径可能变，且 `lib/index.js` 里控制器在本模块之后创建，直接读会撞 TDZ）。
 * @param {object} [options.fs] 文件操作口，默认 `node:fs/promises`。留成注入点是为了
 *   让用例能在「第一次读」与「落盘前第二次读」之间插一次外部写——那是版本校验唯一
 *   真正起作用的时刻，而在真实磁盘上复现这个窗口只能靠 sleep 赌运气。
 * @param {object} [options.logger] 宿主 logger。
 * @returns {{write: (mutate: (content: string) => string|undefined) => Promise<{ok: boolean, changed: boolean, code?: string, message?: string, patchPath?: string}>}}
 */
export function createPatchWriter(options = {}) {
  const io = options.fs ?? fs
  const logger = options.logger
  const patchPathOf = options.patchPathOf
  if (typeof patchPathOf !== 'function') {
    throw new Error('patch writer 需要 patchPathOf()')
  }

  /** 每进程一条写队列：`cordis.patch.yml` 只有一个，读写必须串行。 */
  let writeQueue = Promise.resolve()

  /**
   * 串行执行一次「读 → 改 → 写」。`mutate(content)` 返回新内容；
   * 返回 `undefined` 表示不写（幂等短路）。
   *
   * @param {(content: string) => string|undefined} mutate
   * @returns {Promise<{ok: boolean, changed: boolean, code?: string, message?: string, patchPath?: string}>}
   */
  function write(mutate) {
    const task = writeQueue.then(async () => {
      const patchPath = patchPathOf()
      // 整段只有一个出口：任何裸异常都必须折成失败信封。调用方（面板路由、agent 工具）
      // 按 `ok === false` 分支，不会去 catch —— 一个 ENOENT 穿出去就是 500，
      // 而它本来只是一句「这次没写成」。
      try {
        let before = null
        try {
          before = await io.readFile(patchPath, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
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
          if (error?.code !== 'ENOENT') throw error
        }
        if (createHash('sha256').update(latest).digest('hex') !== version) {
          return fail(CODES.CONNECTOR_HOT_APPLY, staleError(patchPath), { patchPath })
        }
        await io.mkdir(path.dirname(patchPath), { recursive: true })
        const tmp = `${patchPath}.${process.pid}.tmp`
        await io.writeFile(tmp, next, 'utf8')
        // 换名必须走 `renameWithRetry`：Windows 上 `cordis.patch.yml` 常被别的插件、
        // 编辑器或杀毒扫描持有句柄，裸 `rename` 会抛一次 `EPERM`，而失败点在「原子替换」
        // 这一步——一次 `EPERM` 就等于这次连接白连（AGENTS.md 坑位 #6 记的是同一类事故）。
        // 注入的 `io.rename` 照样走重试循环，用例注入的假 rename 不会被绕过。
        await renameWithRetry(tmp, patchPath, {
          rename: typeof io.rename === 'function' ? io.rename : undefined,
        })
        return ok({ changed: true })
      } catch (error) {
        logger?.warn?.('bazaar: could not write %s: %s', patchPath, String(error?.message ?? error))
        return fail(
          CODES.CONNECTOR_HOT_APPLY,
          '写入 profile patch 失败：' + String(error?.message ?? error),
          {
            patchPath,
          },
        )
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
