/**
 * 临时 profile 的统一收口（q5-005）。
 *
 * 建目录与删目录绑在同一个入口上——凡经 `tempDir()` / `tempDirSync()` 建出来的
 * 目录都会进登记表，进程退出时统一删除。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** 已登记、待删除的临时目录。Set 而不是数组：重复登记同一个路径不该被删两次。 */
const created = new Set<string>()
let cleanupRegistered = false

/**
 * 删一个目录。`force` 让「已经不在了」也算成功（幂等）；Windows 上杀毒/索引器会短暂
 * 占住句柄，`maxRetries` + `retryDelay` 是给这种瞬时 EBUSY/EPERM 留的余地。
 */
function dropDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  created.delete(dir)
}

/**
 * 立刻删掉全部已登记的临时目录，返回删不掉的条目（正常情况应为空）。
 * 用例直接调它来做「跑完不增长」的断言；文件收尾与进程退出也走同一个入口。
 */
export function cleanupTempDirs(): string[] {
  const failures: string[] = []
  for (const dir of Array.from(created)) {
    try {
      dropDir(dir)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      failures.push(dir + ': ' + detail)
    }
  }
  return failures
}

/**
 * 登记清理。只挂 exit 钩子：它必须同步、且绝不能抛（抛了会把退出码带坏）。
 */
function registerCleanup(): void {
  if (cleanupRegistered === true) return
  cleanupRegistered = true
  process.once('exit', () => {
    cleanupTempDirs()
  })
}

/** 建一个带登记清理的临时目录（异步版，与 `fs.mkdtemp` 同形）。 */
export async function tempDir(prefix = 'bz-'): Promise<string> {
  registerCleanup()
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  created.add(dir)
  return dir
}

/** 建一个带登记清理的临时目录（同步版，给同步构造 fixtures 的文件用）。 */
export function tempDirSync(prefix = 'bz-'): string {
  registerCleanup()
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  created.add(dir)
  return dir
}

/** 当前仍待删除的目录快照——供用例做「登记表真的空了」的断言。 */
export function pendingTempDirs(): string[] {
  return Array.from(created)
}
