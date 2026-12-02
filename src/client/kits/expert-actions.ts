/**
 * 专家选择与退出（工作台与胶囊共用）。
 */
import { ROUTES } from '../core/constants.ts'
import { optional, textOf } from '../core/format.ts'
import { messageOf, postJson, type ClientRecord } from '../core/http.ts'
import { itemKey, rememberRecent } from '../domain/recent.ts'

export interface ExpertActionRowLike {
  providerId: string
  id: string
  providerName?: string
  name?: string
  displayName?: string
  description?: string
}

export interface ExpertActionKitOptions {
  sessionId?: unknown
  setBusy?: (key: string | null) => void
  showNotice?: (text: string, kind?: string) => unknown
  labelOf?: (row: ExpertActionRowLike) => unknown
  refresh?: () => unknown
}

export interface ExpertActionKit {
  pickExpert: (row: ExpertActionRowLike) => Promise<void>
  clearExpert: () => Promise<void>
}

export function createExpertActionKit(options?: ExpertActionKitOptions | null): ExpertActionKit {
  const opts = options === null || options === undefined ? ({} as ExpertActionKitOptions) : options
  const rawOpts = opts as unknown as ClientRecord
  const sessionId = textOf(opts.sessionId)
  const setBusy = optional(rawOpts, 'setBusy')
  const showNotice = optional(rawOpts, 'showNotice')
  const refresh = optional(rawOpts, 'refresh')
  const fallbackLabel = (row: ExpertActionRowLike): string =>
    textOf(row && row.name) || textOf(row && row.displayName) || textOf(row && row.id)
  const customLabelOf = typeof opts.labelOf === 'function' ? opts.labelOf : null
  const labelOf =
    customLabelOf !== null
      ? (row: ExpertActionRowLike): string => {
          const label = textOf(customLabelOf(row))
          // 注入值暂时为空时仍要报专家名，不能把提示条写成「已选择 undefined」。
          return label === '' ? fallbackLabel(row) : label
        }
      : fallbackLabel

  /** 选中专家：providerId 必须随行发出，避免同名专家跨库误选。 */
  async function pickExpert(row: ExpertActionRowLike): Promise<void> {
    setBusy(itemKey(row.providerId, row.id))
    try {
      await postJson(ROUTES.select, {
        sessionId,
        expertId: row.id,
        providerId: row.providerId,
      })
      rememberRecent('expert', row)
      showNotice('已选择 ' + labelOf(row) + '：下一条消息生效。')
      await refresh()
    } catch (error) {
      showNotice('选择失败：' + messageOf(error), 'error')
    } finally {
      setBusy(null)
    }
  }

  /** 退出当前专家，恢复默认助手。 */
  async function clearExpert(): Promise<void> {
    try {
      await postJson(ROUTES.off, { sessionId })
      showNotice('已退出当前专家，恢复默认助手。')
      await refresh()
    } catch (error) {
      showNotice('退出失败：' + messageOf(error), 'error')
    }
  }

  return { pickExpert, clearExpert }
}
