/**
 * 两屏共用的骨架 state 段与三个底层装配 Hook（Provider 加载、活跃集切换、面板状态加载）。
 */
import type { Dispatch, SetStateAction } from 'react'
import type { ConfirmRequest } from '../components/dialogs.ts'
import type { ClientRecord } from '../core/http.ts'
import { React } from '../core/react.ts'
import {
  openDebounce,
  openNoticeScope,
  type DebounceScope,
  type NoticePayload,
  type NoticeScope,
} from '../core/scopes.ts'
import {
  createActiveSwitcher,
  createPanelLoader,
  createProviderLoader,
  type ActiveSwitcher,
  type PanelLoader,
  type PanelState,
  type ProviderLoader,
  type ProvidersState,
} from '../domain/provider-selection.ts'

export interface UseScreenCoreOptions {
  loadingMore?: boolean
}

export interface ScreenCoreBase {
  disabledConnectors: string[]
  setDisabledConnectors: Dispatch<SetStateAction<string[]>>
  busy: string | null
  setBusy: Dispatch<SetStateAction<string | null>>
  notice: NoticePayload | null
  setNotice: Dispatch<SetStateAction<NoticePayload | null>>
  tick: number
  setTick: Dispatch<SetStateAction<number>>
  searchDebounce: DebounceScope
  confirmRequest: ConfirmRequest | null
  setConfirm: Dispatch<SetStateAction<ConfirmRequest | null>>
  noticeScope: NoticeScope
  showNotice: NoticeScope['show']
  providers: ProvidersState
  setProviders: Dispatch<SetStateAction<ProvidersState>>
  panel: PanelState
  setPanel: Dispatch<SetStateAction<PanelState>>
}

export interface ScreenCoreWithLoadingMore extends ScreenCoreBase {
  loadingMore: boolean
  setLoadingMore: Dispatch<SetStateAction<boolean>>
}

export interface ScreenCoreWithoutLoadingMore extends ScreenCoreBase {
  loadingMore: null
  setLoadingMore: null
}

export interface ScreenCoreState extends ScreenCoreBase {
  loadingMore: boolean | null
  setLoadingMore: Dispatch<SetStateAction<boolean>> | null
}

export interface UseProviderLoadersOptions {
  sessionId?: string | null
  setProviders: (next: ProvidersState) => void
  applyActive: ActiveSwitcher['apply']
}

export interface UseProviderLoadersResult {
  loadProviders: ProviderLoader['load']
}

export interface UseActiveSwitcherOptions {
  sessionId?: string | null
  setProviders: (updater: (previous: ProvidersState) => ProvidersState) => void
  setTick: (updater: (previous: number) => number) => void
  showNotice: (text: string, kind?: string) => unknown
  resetDomains?: (() => void) | null
}

export interface UseActiveSwitcherResult {
  apply: ActiveSwitcher['apply']
}

export interface UsePanelLoaderOptions {
  sessionId?: string | null
  setPanel: (next: PanelState) => void
  onStateChange?: (payload: ClientRecord | null) => void
}

export interface UsePanelLoaderResult {
  load: PanelLoader['load']
}

/**
 * 两屏共用的「骨架 state 段」hook：停用表 / 忙标志 / 提示条 / 重取计数 / 确认框 /
 * 提示条作用域 / providers 集合 / panel 信封。
 *
 * `noticeScope` 必须经 useMemo 引用稳定（它是 `useMarketActions` 的注入项，每帧新建
 * 会让 kit 的 deps 断言失真）。屏 A 的翻页 loadingMore 与搜索防抖也是同一批样板，
 * 经 `loadingMore` 开关带上；胶囊的这两样来自 `useComposerMarket`，传 false 即可。
 */
export function useScreenCore(options: { loadingMore: true }): ScreenCoreWithLoadingMore
export function useScreenCore(
  options?: { loadingMore?: false } | null,
): ScreenCoreWithoutLoadingMore
export function useScreenCore(options?: UseScreenCoreOptions | null): ScreenCoreState
export function useScreenCore(options?: UseScreenCoreOptions | null): ScreenCoreState {
  const wantsLoadingMore = options !== null && options !== undefined && options.loadingMore === true
  // two screens share the providers-shape and the panel-envelope verbatim;
  // keep them here so the shape is declared once (see docs 4.3.2 cut 19).
  const providersPair = React.useState<ProvidersState>({
    phase: 'loading',
    items: [],
    activeProviders: [],
    message: null,
  })
  const providers = providersPair[0]
  const setProviders = providersPair[1]
  const panelPair = React.useState<PanelState>({ phase: 'loading', data: null, message: null })
  const panel = panelPair[0]
  const setPanel = panelPair[1]
  const disabledPair = React.useState<string[]>([])
  const disabledConnectors = disabledPair[0]
  const setDisabledConnectors = disabledPair[1]
  const busyPair = React.useState<string | null>(null)
  const busy = busyPair[0]
  const setBusy = busyPair[1]
  const noticePair = React.useState<NoticePayload | null>(null)
  const notice = noticePair[0]
  const setNotice = noticePair[1]
  const tickPair = React.useState<number>(0)
  const tick = tickPair[0]
  const setTick = tickPair[1]
  const loadingMorePair = React.useState<boolean>(false)
  const loadingMore = wantsLoadingMore ? loadingMorePair[0] : null
  const setLoadingMore = wantsLoadingMore ? loadingMorePair[1] : null
  const searchDebounce = React.useMemo(() => openDebounce(350), [])
  const confirmPair = React.useState<ConfirmRequest | null>(null)
  const confirmRequest = confirmPair[0]
  const setConfirm = confirmPair[1]
  const noticeScope = React.useMemo(() => openNoticeScope(setNotice), [])
  const showNotice = noticeScope.show
  return {
    disabledConnectors,
    setDisabledConnectors,
    busy,
    setBusy,
    notice,
    setNotice,
    tick,
    setTick,
    loadingMore,
    setLoadingMore,
    searchDebounce,
    confirmRequest,
    setConfirm,
    noticeScope,
    showNotice,
    providers,
    setProviders,
    panel,
    setPanel,
  }
}

/**
 * 「读 Provider 集合」的 useMemo 装配：自动激活的标记位（`autoActivatedRef`）与它的
 * 换会话重置 effect 都归 hook 持有，不向外暴露 ref。
 */
export function useProviderLoaders(options: UseProviderLoadersOptions): UseProviderLoadersResult {
  const sessionId = options && options.sessionId
  const setProviders = options && options.setProviders
  const applyActive = options && options.applyActive
  const autoActivatedRef = React.useRef<boolean>(false)
  const providerLoader = React.useMemo(
    () =>
      createProviderLoader({
        getSessionId: () => (sessionId === undefined || sessionId === null ? '' : sessionId),
        setProviders,
        readAutoActivated: () => autoActivatedRef.current,
        markAutoActivated: () => {
          autoActivatedRef.current = true
        },
        // silent：这不是用户点的，不弹「已在当前会话启用 N 个来源」。
        autoActivate: (ids) => applyActive(ids, { silent: true }),
      }),
    [applyActive, sessionId],
  )
  // 换会话要把「已自动激活过」清掉，否则第二个新会话不会再自动启用任何库。
  React.useEffect(() => {
    autoActivatedRef.current = false
  }, [sessionId])
  return { loadProviders: providerLoader.load }
}

/**
 * 「切换本会话启用的库」的装配线：把 `createActiveSwitcher()` 接上组件状态。
 *
 * `resetDomains` 经 ref 转发、不进 deps：调用点常写内联箭头/函数字面量，引用每帧都变，
 * 会连带把 `useProviderLoaders` 的 `loadProviders`（deps 含 `applyActive`）拖成每帧重建，
 * 引发请求风暴。其余注入项是稳定引用（state setter / useMemo 产物），照常进 deps。
 */
export function useActiveSwitcher(options: UseActiveSwitcherOptions): UseActiveSwitcherResult {
  const sessionId = options && options.sessionId
  const setProviders = options && options.setProviders
  const setTick = options && options.setTick
  const showNotice = options && options.showNotice
  const resetDomainsRef = React.useRef<(() => void) | null | undefined>(
    options && options.resetDomains,
  )
  resetDomainsRef.current = options && options.resetDomains
  const switcher = React.useMemo(
    () =>
      createActiveSwitcher({
        getSessionId: () => (sessionId === undefined || sessionId === null ? '' : sessionId),
        setProviders,
        setTick,
        showNotice,
        resetDomains: () => {
          const reset = resetDomainsRef.current
          if (typeof reset === 'function') reset()
        },
      }),
    [sessionId, setProviders, setTick, showNotice],
  )
  return { apply: switcher.apply }
}

/**
 * 「读面板状态」的装配线：把 `createPanelLoader()` 接上组件状态。
 *
 * `onStateChange` 是可选注入——屏 A 把同一份 payload 往上传，屏 B 不传
 * （内嵌的 SessionPanel 自己带回调，本层再调一次就是同一份 payload 调两遍）。
 */
export function usePanelLoader(options: UsePanelLoaderOptions): UsePanelLoaderResult {
  const sessionId = options && options.sessionId
  const setPanel = options && options.setPanel
  const onStateChange = options && options.onStateChange
  const loader = React.useMemo(
    () =>
      createPanelLoader({
        getSessionId: () => (sessionId === undefined || sessionId === null ? '' : sessionId),
        setPanel,
        onStateChange,
      }),
    [onStateChange, sessionId, setPanel],
  )
  return { load: loader.load }
}
