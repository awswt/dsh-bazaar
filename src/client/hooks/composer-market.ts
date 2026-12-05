/**
 * 胶囊入口（ComposerEntry）的市场浏览线 Hook：三域缓存、取数、翻页、筛选重载与搜索防抖。
 */
import type { Dispatch, SetStateAction } from 'react'
import { textOf } from '../core/format.ts'
import { messageOf } from '../core/http.ts'
import { React } from '../core/react.ts'
import { openDebounce, type DebounceScope } from '../core/scopes.ts'
import {
  createDomainPager,
  createDomainReloader,
  disabledIdsOf,
  domainFailed,
  domainLoading,
  domainState,
  fetchDomain,
  mergeDomainGroups,
  type DomainReloader,
  type DomainState,
  type FetchDomainOptions,
} from '../domain/market-state.ts'
import {
  activeProviderIds,
  domainMap,
  patchMapState,
  type ProvidersState,
} from '../domain/provider-selection.ts'
import type { RecentKindId } from '../domain/recent.ts'
import { showNoticeOf, type NoticeHost } from './market-actions.ts'

export type ComposerDomainsMap = Record<RecentKindId, DomainState | null>
export type ComposerTextMap = Record<RecentKindId, string>

export interface ComposerRefBox<T> {
  current: T
}

export interface ComposerMarketLoadOptions extends FetchDomainOptions {
  append?: boolean
}

export interface ComposerMarketProviders {
  phase?: ProvidersState['phase']
  activeProviders?: readonly string[]
}

export interface UseComposerMarketOptions extends NoticeHost {
  sessionId?: unknown
  providers: ComposerMarketProviders
  kind: RecentKindId | null | undefined
  onDisabledIds?: (ids: string[]) => void
}

export interface UseComposerMarketResult {
  domains: ComposerDomainsMap
  setDomains: Dispatch<SetStateAction<ComposerDomainsMap>>
  domainsRef: ComposerRefBox<ComposerDomainsMap>
  queryMap: ComposerTextMap
  setQueryMap: Dispatch<SetStateAction<ComposerTextMap>>
  queryRef: ComposerRefBox<ComposerTextMap>
  categoryMap: ComposerTextMap
  setCategoryMap: Dispatch<SetStateAction<ComposerTextMap>>
  categoryRef: ComposerRefBox<ComposerTextMap>
  loadingMore: boolean
  loadDomain: (
    kindOfDomain: RecentKindId,
    options?: ComposerMarketLoadOptions | null,
  ) => Promise<void>
  loadMoreFor: (kind: RecentKindId) => Promise<boolean>
  domainReloader: DomainReloader<RecentKindId, Promise<void>>
  searchDebounce: DebounceScope
}

function patchKindMap<T>(
  previous: Record<RecentKindId, T>,
  key: RecentKindId,
  value: T,
): Record<RecentKindId, T> {
  return patchMapState(previous, key, value) as Record<RecentKindId, T>
}

/**
 * 胶囊入口的「市场浏览线」hook：
 * - 非 append 先 `domainLoading(previous[kind])`——保住 groups 防止换分类时闪骨架；
 * - 连接器域取数成功后无条件写回停用表（`disabledIdsOf` 返回空数组是有意义的答案），
 *   写回动作经 `onDisabledIds` 注入；
 * - append 失败走提示条、非 append 失败走 `domainFailed`；
 * - `searchDebounce` 在 hook 自己的卸载 effect 里 cancel。
 */
export function useComposerMarket(
  input?: UseComposerMarketOptions | null,
): UseComposerMarketResult {
  const props = input === undefined || input === null ? ({} as UseComposerMarketOptions) : input
  const providers = props.providers
  const kind = props.kind
  const onDisabledIds = props.onDisabledIds

  const domainsPair = React.useState<ComposerDomainsMap>(domainMap<DomainState | null>(null))
  const domains = domainsPair[0]
  const setDomains = domainsPair[1]
  const queryPair = React.useState<ComposerTextMap>(domainMap<string>(''))
  const queryMap = queryPair[0]
  const setQueryMap = queryPair[1]
  const categoryPair = React.useState<ComposerTextMap>(domainMap<string>(''))
  const categoryMap = categoryPair[0]
  const setCategoryMap = categoryPair[1]
  const loadingMorePair = React.useState<boolean>(false)
  const loadingMore = loadingMorePair[0]
  const setLoadingMore = loadingMorePair[1]
  // pager 是 `useMemo` 出来的（依赖里不能放 `loadingMore`），所以「正在加载」
  // 必须经 ref 读最新值：直接闭包捕获会把它永久冻结在创建那一刻的 `false`。
  const loadingMoreRef = React.useRef<boolean>(false)
  loadingMoreRef.current = loadingMore
  const searchDebounce = React.useMemo(() => openDebounce(350), [])
  const domainsRef = React.useRef<ComposerDomainsMap>(domains)
  domainsRef.current = domains
  const queryRef = React.useRef<ComposerTextMap>(queryMap)
  queryRef.current = queryMap
  const categoryRef = React.useRef<ComposerTextMap>(categoryMap)
  categoryRef.current = categoryMap
  const sessionIdRef = React.useRef<unknown>(props.sessionId)
  const requestSeqRef = React.useRef<number>(0)
  const prevSessionRef = React.useRef<unknown>(props.sessionId)
  sessionIdRef.current = props.sessionId

  // 切换会话时立即清空上一个会话的三域缓存与筛选词，防止旧会话列表与在途响应串入新会话。
  React.useEffect(() => {
    if (prevSessionRef.current === props.sessionId) return
    prevSessionRef.current = props.sessionId
    requestSeqRef.current += 1
    searchDebounce.cancel()
    setDomains(domainMap<DomainState | null>(null))
    setQueryMap(domainMap<string>(''))
    setCategoryMap(domainMap<string>(''))
  }, [props.sessionId, searchDebounce])

  const loadDomain = React.useCallback(
    async (
      kindOfDomain: RecentKindId,
      options?: ComposerMarketLoadOptions | null,
    ): Promise<void> => {
      const ids = activeProviderIds(providers).slice()
      const opts = options === undefined || options === null ? {} : options
      const effectiveCategory =
        opts.categoryId !== undefined ? textOf(opts.categoryId) : categoryRef.current[kindOfDomain]
      const allowEmptyProviders = kindOfDomain === 'skill' && effectiveCategory === 'skillMarket'
      if (ids.length === 0 && !allowEmptyProviders) {
        setDomains((previous) => patchKindMap(previous, kindOfDomain, domainState('ready')))
        return
      }
      const fetchOpts: ComposerMarketLoadOptions = allowEmptyProviders
        ? Object.assign({}, opts, {
            categoryId: effectiveCategory,
            query: opts.query !== undefined ? opts.query : queryRef.current[kindOfDomain],
          })
        : opts
      const append = fetchOpts.append === true
      const reqSessionId = props.sessionId
      const reqSeq = requestSeqRef.current
      if (append !== true) {
        setDomains((previous) =>
          // 保住上一个状态的 groups 与分页字段：整域清成 loading 会让面板在
          // 取数期间闪成空骨架，而用户只是换了分类。
          patchKindMap(previous, kindOfDomain, domainLoading(previous[kindOfDomain])),
        )
      }
      try {
        const result = await fetchDomain(kindOfDomain, reqSessionId, ids, fetchOpts)
        if (requestSeqRef.current !== reqSeq || sessionIdRef.current !== reqSessionId) return
        setDomains((previous) => {
          const current = previous[kindOfDomain]
          const next =
            append === true && current !== null && current !== undefined
              ? Object.assign({}, result, {
                  groups: mergeDomainGroups(current.groups, result.groups),
                })
              : result
          return patchKindMap(previous, kindOfDomain, next)
        })
        if (kindOfDomain === 'connector' && typeof onDisabledIds === 'function') {
          onDisabledIds(disabledIdsOf(result))
        }
      } catch (error) {
        if (requestSeqRef.current !== reqSeq || sessionIdRef.current !== reqSessionId) return
        if (append === true) {
          showNoticeOf(props, '加载更多失败：' + messageOf(error), 'error')
        } else {
          setDomains((previous) =>
            patchKindMap(
              previous,
              kindOfDomain,
              domainFailed(previous[kindOfDomain], messageOf(error)),
            ),
          )
        }
      }
    },
    // 依赖里不带 `onDisabledIds`：它是组件里稳定的 setState 包装，带上会让
    // loadDomain 每帧重建、三个 kit 的 deps 跟着连锁重建。
    [props.sessionId, providers.activeProviders, providers.phase],
  )

  // 「取下一页」的守卫与收尾在 `createDomainPager()`。
  const domainPager = React.useMemo(
    () =>
      createDomainPager<RecentKindId>({
        readDomain: (kindOfDomain) => domainsRef.current[kindOfDomain],
        readProviderIds: () => activeProviderIds(providers),
        readLoading: () => loadingMoreRef.current === true,
        setLoading: setLoadingMore,
        loadPage: (kindOfDomain, paging) =>
          loadDomain(kindOfDomain, {
            append: true,
            page: paging.page,
            query: paging.query,
            categoryId: paging.categoryId,
          }),
      }),
    // 依赖只放 `loadDomain`：`providers` 与 `loadingMore` 都经 ref 读最新值，
    // 放进依赖会让每次取数都重建 pager，守卫里的「正在加载」就是旧值。
    [loadDomain],
  )
  const loadMoreFor = domainPager.loadMore

  // 「按当前筛选条件重取第一页」的拼装在 `createDomainReloader()`。
  const domainReloader = React.useMemo(
    () =>
      createDomainReloader<RecentKindId, Promise<void>>({
        readQuery: (kindOfDomain) => queryRef.current[kindOfDomain],
        readCategory: (kindOfDomain) => categoryRef.current[kindOfDomain],
        reloadPage: (kindOfDomain, request) => loadDomain(kindOfDomain, request),
      }),
    // 两个 ref 与 setter 都是稳定引用，只有 `loadDomain` 会被重建。
    [loadDomain],
  )

  // kind 打开且该域还没有数据时取一次数（首载入口，单库重试走 reload）。
  React.useEffect(() => {
    if (kind === null || kind === undefined) return
    if (domains[kind] !== null) return
    void loadDomain(kind)
  }, [domains, kind, loadDomain])

  // 防抖随线搬入：组件卸载时取消待发的远端请求，别让一个已死的组件补发一次。
  React.useEffect(() => {
    return () => {
      searchDebounce.cancel()
    }
  }, [searchDebounce])

  return {
    domains,
    setDomains,
    domainsRef,
    queryMap,
    setQueryMap,
    queryRef,
    categoryMap,
    setCategoryMap,
    categoryRef,
    loadingMore,
    loadDomain,
    loadMoreFor,
    domainReloader,
    searchDebounce,
  }
}
