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
  const setConfirm = optional(rawOpts, 'setConfirm')

  /** 安装优先 `installId`，卸载必须按 `slug` 定位 `.dsh/skills/<slug>/`。 */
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
      showNotice('已卸载技能 ' + slug + '。')
    } catch (error) {
      showNotice('卸载失败：' + messageOf(error), 'error')
    } finally {
      setBusy(null)
      await refresh()
    }
  }

  /** 卸载会删掉磁盘目录，先过二次确认框；用户点取消时不动磁盘。 */
  function requestUninstallSkill(row: SkillRowLike): void {
    const slug = slugOf(row)
    const payload: SkillConfirmPayload = {
      title: '卸载技能',
      body: '将从本机删除技能目录 .dsh/skills/' + slug + '/，需要时须重新安装。',
      confirmLabel: '卸载',
      action: 'uninstall-skill',
      run: () => uninstallSkill(row),
    }
    setConfirm(payload)
  }

  return {
    installSkill,
    uninstallSkill,
    requestUninstallSkill,
  }
}
