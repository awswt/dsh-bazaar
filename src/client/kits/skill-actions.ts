/**
 * 技能安装 / 卸载与确认框组装（工作台与胶囊共用）。
 */
import { ROUTES } from '../core/constants.ts'
import { optional, textOf } from '../core/format.ts'
import { messageOf, postJson, type ClientRecord } from '../core/http.ts'
import { itemKey, rememberRecent } from '../domain/recent.ts'

export interface SkillRowLike {
  providerId: string
  id: string
  slug?: string
  installId?: string
  name?: string
  displayName?: string
  description?: string
}

export interface SkillConfirmPayload {
  title: string
  body: string
  confirmLabel: string
  action: string
  run: () => Promise<void>
}

export interface SkillActionKitOptions {
  sessionId?: unknown
  setBusy?: (key: string | null) => void
  showNotice?: (text: string, kind?: string) => unknown
  refresh?: () => unknown
  setConfirm?: (next: SkillConfirmPayload | null) => void
}

export interface SkillActionKit {
  installSkill: (row: SkillRowLike, force?: boolean) => Promise<void>
  uninstallSkill: (row: SkillRowLike) => Promise<void>
  requestUninstallSkill: (row: SkillRowLike) => void
}

export function createSkillActionKit(options?: SkillActionKitOptions | null): SkillActionKit {
  const opts = options === null || options === undefined ? ({} as SkillActionKitOptions) : options
  const rawOpts = opts as unknown as ClientRecord
  const sessionId = textOf(opts.sessionId)
  const setBusy = optional(rawOpts, 'setBusy')
  const showNotice = optional(rawOpts, 'showNotice')
  const refresh = optional(rawOpts, 'refresh')

  /** 安装优先 `installId`，卸载必须按 `slug` 定位会话级技能标识。 */
  function skillIdOf(row: SkillRowLike): string {
    return textOf(row.installId) || textOf(row.id)
  }

  function slugOf(row: SkillRowLike): string {
    return textOf(row.slug) || textOf(row.id)
  }

  async function installSkill(row: SkillRowLike, force?: boolean): Promise<void> {
    const reinstall = force === true
    setBusy(itemKey(row.providerId, row.id))
    try {
      await postJson(ROUTES.skillInstall, {
        sessionId,
        providerId: row.providerId,
        skillId: skillIdOf(row),
        name: textOf(row.name) || textOf(row.id),
        displayName: textOf(row.displayName) || textOf(row.name) || textOf(row.id),
        description: textOf(row.description),
        force: reinstall,
      })
      rememberRecent('skill', row)
      showNotice((reinstall ? '已重装' : '已安装') + '技能 ' + row.id + '。')
    } catch (error) {
      showNotice('安装失败：' + messageOf(error), 'error')
    } finally {
      setBusy(null)
      // 失败也要刷新：服务端可能已经落了一半，界面不能停留在旧快照上。
      await refresh()
    }
  }

  async function uninstallSkill(row: SkillRowLike): Promise<void> {
    const slug = slugOf(row)
    setBusy(itemKey(row.providerId, row.id))
    try {
      await postJson(ROUTES.skillUninstall, {
        sessionId,
        providerId: row.providerId,
        slug,
      })
      showNotice('已在本会话移除技能 ' + slug + '。')
    } catch (error) {
      showNotice('卸载失败：' + messageOf(error), 'error')
    } finally {
      setBusy(null)
      await refresh()
    }
  }

  /** 会话级技能移除只影响当前会话、不动本机缓存也不影响其他对话，直接执行不弹确认框。 */
  function requestUninstallSkill(row: SkillRowLike): void {
    void uninstallSkill(row)
  }

  return {
    installSkill,
    uninstallSkill,
    requestUninstallSkill,
  }
}
