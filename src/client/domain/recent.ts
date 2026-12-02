/**
 * 最近使用（「常用」分区的唯一数据源）与条目稳定键 / 专家选中判定。
 *
 * 后端没有「最近使用」接口，这里在浏览器本地记一份，按分类各留 5 条。
 * 没有 localStorage（含 node 测试夹具）时退回进程内对象，功能不降级。
 */
import { PACKAGE_ID } from '../core/constants.ts'
import { textOf } from '../core/format.ts'
import type { ClientRecord } from '../core/http.ts'

export type RecentKindId = 'expert' | 'skill' | 'connector'

export interface RecentKindEntry {
  readonly id: RecentKindId
  readonly label: string
}

export interface RecentItem {
  id: string
  name: string
  providerId: string
  description: string
}

export interface RecentStore {
  expert: RecentItem[]
  skill: RecentItem[]
  connector: RecentItem[]
  [key: string]: RecentItem[] | undefined
}

export interface RecentItemInput {
  id?: unknown
  slug?: unknown
  name?: unknown
  displayName?: unknown
  providerId?: unknown
  description?: unknown
}

export interface CurrentExpertLike {
  providerId?: unknown
  id?: unknown
  plugin?: unknown
}

export interface ExpertRowLike {
  providerId?: unknown
  id?: unknown
  raw?: unknown
}

export const RECENT_KEY = PACKAGE_ID + '-recent'
export const RECENT_LIMIT = 5
export const RECENT_KINDS: readonly RecentKindEntry[] = [
  { id: 'expert', label: '专家' },
  { id: 'skill', label: '技能' },
  { id: 'connector', label: '连接器' },
]

let recentMemory: RecentStore | null = null

export function emptyRecent(): RecentStore {
  return { expert: [], skill: [], connector: [] }
}

export function loadRecent(): RecentStore {
  if (recentMemory !== null) return recentMemory
  const result = emptyRecent()
  try {
    const raw =
      typeof window !== 'undefined' && window !== null && window.localStorage !== undefined
        ? window.localStorage.getItem(RECENT_KEY)
        : null
    if (typeof raw === 'string' && raw !== '') {
      const parsed: unknown = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object') {
        const record = parsed as ClientRecord
        for (let index = 0; index < RECENT_KINDS.length; index += 1) {
          const entry = RECENT_KINDS[index]
          if (entry === undefined) continue
          const kind = entry.id
          const list = record[kind]
          if (Array.isArray(list)) {
            result[kind] = (list as RecentItem[]).slice(0, RECENT_LIMIT)
          }
        }
      }
    }
  } catch (error) {
    void error
  }
  recentMemory = result
  return result
}

export function saveRecent(store: RecentStore): void {
  recentMemory = store
  try {
    if (typeof window !== 'undefined' && window !== null && window.localStorage !== undefined) {
      window.localStorage.setItem(RECENT_KEY, JSON.stringify(store))
    }
  } catch (error) {
    void error
  }
}

export function rememberRecent(kind: RecentKindId | string, item: RecentItemInput): void {
  const store = loadRecent()
  const id = textOf(item.id === undefined ? item.slug : item.id)
  if (id === '') return
  const existing = store[kind]
  let list = Array.isArray(existing) ? existing.slice() : []
  list = list.filter(
    (entry) => textOf(entry.id) !== id || textOf(entry.providerId) !== textOf(item.providerId),
  )
  list.unshift({
    id,
    name: textOf(item.name === undefined ? item.displayName : item.name),
    providerId: textOf(item.providerId),
    description: textOf(item.description).slice(0, 120),
  })
  store[kind] = list.slice(0, RECENT_LIMIT)
  saveRecent(store)
}

export function recentOf(kind: RecentKindId | string): RecentItem[] {
  const store = loadRecent()
  const list = store[kind]
  return Array.isArray(list) ? list.slice(0, RECENT_LIMIT) : []
}

export function kindLabel(kind: string): string {
  for (let index = 0; index < RECENT_KINDS.length; index += 1) {
    const entry = RECENT_KINDS[index]
    if (entry !== undefined && entry.id === kind) return entry.label
  }
  return kind
}

/** 条目稳定键：同一 id 在不同 provider 下是两条，必须双键。 */
export function itemKey(providerId: unknown, id: unknown): string {
  return textOf(providerId) + ':' + textOf(id)
}

/** 判定某专家行是否为当前已选专家（兼容门户 expert_id 与本地已装 plugin slug）。 */
export function isExpertSelected(
  currentExpert: CurrentExpertLike | null | undefined,
  row: ExpertRowLike | null | undefined,
): boolean {
  if (currentExpert === null || currentExpert === undefined || row === null || row === undefined) {
    return false
  }
  const curProvider = textOf(currentExpert.providerId)
  if (curProvider !== '' && curProvider !== textOf(row.providerId)) return false
  const curId = textOf(currentExpert.id)
  const rowId = textOf(row.id)
  if (curId !== '' && curId === rowId) return true
  const curPlugin = textOf(currentExpert.plugin)
  const rawObj =
    row.raw !== null && row.raw !== undefined && typeof row.raw === 'object'
      ? (row.raw as ClientRecord)
      : null
  const rowPlugin = rawObj !== null ? textOf(rawObj.plugin) : ''
  if (curPlugin !== '' && (curPlugin === rowId || (rowPlugin !== '' && curPlugin === rowPlugin))) {
    return true
  }
  return false
}

export function recentKeysOf(kind: RecentKindId | string): string[] {
  const rows = recentOf(kind)
  const keys: string[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row !== undefined) keys.push(itemKey(row.providerId, row.id))
  }
  return keys
}
