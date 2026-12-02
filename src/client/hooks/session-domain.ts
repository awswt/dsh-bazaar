/**
 * 工作台（SessionPanel）的单域取数线 Hook：单份 domain、远端搜索、翻页、单库重试与连接器刷新。
 */
import type { Dispatch, SetStateAction } from 'react'
import { messageOf } from '../core/http.ts'
import { React } from '../core/react.ts'
import {
  createDomainPager,
  disabledIdsOf,
  domainFailed,
  domainLoading,
  domainState,
  fetchDomain,
  mergeDomainGroups,
  type DomainState,
} from '../domain/market-state.ts'
import { activeProviderIds, type ProvidersState } from '../domain/provider-selection.ts'
import type { RecentKindId } from '../domain/recent.ts'
import { showNoticeOf, type NoticeHost } from './market-actions.ts'

export interface SessionDomainRefBox<T> {
  current: T
}

export interface SessionPanelProviders {
  phase?: ProvidersState['phase']
  activeProviders?: readonly string[]
}

export interface UseSessionPanelDomainOptions extends NoticeHost {
  sessionId?: unknown
  tab: RecentKindId
  providers: SessionPanelProviders
  readLoadingMore: () => boolean | null | undefined
  setLoadingMore: (value: boolean) => void
  onDisabledIds?: (ids: string[]) => void
}

export interface UseSessionPanelDomainResult {
  domain: DomainState
  setDomain: Dispatch<SetStateAction<DomainState>>
  domainRef: SessionDomainRefBox<DomainState>
  runRemoteSearch: (nextQuery: unknown, nextCategory: unknown) => Promise<void>
  loadMore: (kind: RecentKindId) => Promise<boolean>
  retryGroup: (providerId: string) => Promise<void>
  refreshConnectorDomain: () => Promise<void>
}

/**
 * 工作台（`SessionPanel`）的「单域取数线」：这一屏的 `domain` 是**单份** state
 * （属于正在看的那个页签），切页签就是换一份域。
 *
 * - 远端搜索前先 `domainLoading(previous)` 保住分组（换词失败退回换之前那份）；
 * - 失败统一走 `domainFailed()`：手上还有分组就退回 ready 并带上 message，空的才让位错误页；
 * - `retryGroup` 只带 `[providerId]` 一个 id 出网，回来按 `mergeDomainGroups()` 合并；
 * - `refreshConnectorDomain` 只在仍停在连接器页签时写 `domain`，停用表无条件回写；
 * - pager 的 `readDomain` 只认当前页签，deps 刻意只放 `[sessionId, showNotice, tab]`。
 */
export function useSessionPanelDomain(
  input?: UseSessionPanelDomainOptions | null,
): UseSessionPanelDomainResult {
  const props = input === undefined || input === null ? ({} as UseSessionPanelDomainOptions) : input
  const tab = props.tab
  const providers = props.providers
  const onDisabledIds = props.onDisabledIds

  const domainPair = React.useState<DomainState>(domainState('loading'))
  const domain = domainPair[0]
  const setDomain = domainPair[1]
  const domainRef = React.useRef<DomainState>(domain)
  domainRef.current = domain
  const onDisabledIdsRef = React.useRef<((ids: string[]) => void) | undefined>(onDisabledIds)
  onDisabledIdsRef.current = onDisabledIds

  const runRemoteSearch = React.useCallback(
    async (nextQuery: unknown, nextCategory: unknown): Promise<void> => {
      const ids = activeProviderIds(providers)
      if (ids.length === 0) return
      setDomain((previous) => domainLoading(previous))
      try {
        const result = await fetchDomain(tab, props.sessionId, ids, {
          query: nextQuery,
          categoryId: nextCategory,
          page: 1,
        })
        setDomain(result)
      } catch (error) {
        // 换一次搜索词失败，退回换之前那份结果（收场判据在 domainFailed()）。
        setDomain((previous) => domainFailed(previous, messageOf(error)))
        showNoticeOf(props, '搜索失败：' + messageOf(error), 'error')
      }
    },
    [props.sessionId, providers.activeProviders, tab],
  )

  // 「取下一页」的守卫与收尾在 `createDomainPager()`。
  const domainPager = React.useMemo(
    () =>
      createDomainPager<RecentKindId>({
        // 只认当前页签：这一屏的 `domain` 是单份 state，kind 与 `tab` 不一致时返回 null 早退。
        readDomain: (kindOfDomain) => (kindOfDomain === tab ? domainRef.current : null),
        readProviderIds: () => activeProviderIds(providers),
        readLoading: () => props.readLoadingMore() === true,
        setLoading: props.setLoadingMore,
        loadPage: async (kind, paging) => {
          const ids = activeProviderIds(providers)
          const result = await fetchDomain(kind, props.sessionId, ids, paging)
          setDomain((previous) =>
            domainState('ready', {
              groups: mergeDomainGroups(previous.groups, result.groups),
              hasMore: result.hasMore,
              page: paging.page,
              total: result.total,
              remoteQuery: result.remoteQuery,
              remoteCategory: result.remoteCategory,
            }),
          )
        },
        onError: (error) => {
          showNoticeOf(props, '加载更多失败：' + messageOf(error), 'error')
        },
      }),
    // `domainPager` 的每个注入都靠 ref 或 setter 读最新值，所以这里只需要
    // 「换会话/换页签/换提示器」三件事触发重建——把 `providers` 或 `domain`
    // 放进依赖会让每次取数都重建一个 pager，守卫里的 `loadingMore` 就成了旧值。
    [props.sessionId, props.showNotice, tab],
  )
  const loadMore = domainPager.loadMore

  /**
   * 只重发一家库：把 `fetchDomain` 限定成单 provider（它会带上 `provider` 参数），
   * 回来只替换那一组，其余分组原样保留。
   */
  const retryGroup = React.useCallback(
    async (providerId: string): Promise<void> => {
      setDomain((previous) => domainLoading(previous))
      try {
        const result = await fetchDomain(tab, props.sessionId, [providerId])
        setDomain((previous) =>
          // 合并交给 `mergeDomainGroups()`：按 `providerId` 定位并按 `slug || id` 去重。
          domainState('ready', {
            groups: mergeDomainGroups(previous.groups, result.groups),
            hasMore: result.hasMore,
            page: result.page,
            total: result.total,
            remoteQuery: result.remoteQuery,
            remoteCategory: result.remoteCategory,
          }),
        )
      } catch (error) {
        // 只弹提示不改 phase，这一域会永久停在 loading；退回重试之前那份状态。
        setDomain((previous) => domainFailed(previous, messageOf(error)))
        showNoticeOf(props, '重试失败：' + messageOf(error), 'error')
      }
    },
    [props.sessionId, props.showNotice, tab],
  )

  /**
   * 授权结束后只刷连接器这一域：行状态从「需授权」翻到「已连接」就在这里发生。
   * 停用表与页签无关，无条件写回；`domain` 仅在仍停在连接器页签时更新。
   */
  const refreshConnectorDomain = React.useCallback(async (): Promise<void> => {
    const ids = activeProviderIds(providers)
    if (ids.length === 0) return
    const onConnectorTab = tab === 'connector'
    try {
      const result = await fetchDomain('connector', props.sessionId, ids)
      const write = onDisabledIdsRef.current
      if (typeof write === 'function') write(disabledIdsOf(result))
      if (onConnectorTab === true) setDomain(result)
    } catch (error) {
      showNoticeOf(props, '连接器状态刷新失败：' + messageOf(error), 'error')
      if (onConnectorTab !== true) return
      setDomain((previous) => domainFailed(previous, messageOf(error)))
    }
  }, [props.sessionId, providers.activeProviders, props.showNotice, tab])

  return {
    domain,
    setDomain,
    domainRef,
    runRemoteSearch,
    loadMore,
    retryGroup,
    refreshConnectorDomain,
  }
}
