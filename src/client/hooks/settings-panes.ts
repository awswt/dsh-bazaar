/**
 * 设置页的「面板取数线」：按 providerId 分键的 panes state + 三块一起取的
 * loadPane + 单块重取的 refreshPane + 两个 reload 包装。
 */
import { ROUTES } from '../core/constants.ts'
import { getJson, messageOf, paneEntries, queryOf, settle } from '../core/http.ts'
import { React } from '../core/react.ts'
import { patchMapState, type ProviderPaneState } from '../domain/provider-selection.ts'

export interface UseSettingsPanesInput {
  sessionId?: unknown
}

export type ProviderPaneMap = Record<string, ProviderPaneState>

export interface UseSettingsPanesResult {
  panes: ProviderPaneMap
  patchPane: (providerId: string, patch: Partial<ProviderPaneState>) => void
  loadPane: (providerId: string) => Promise<void>
  reloadAccounts: (providerId: string) => Promise<void>
  reloadConnectors: (providerId: string) => Promise<void>
}

type PaneEntriesKey = 'accounts' | 'connectors'

/**
 * 刷新一个面板里的单块（账号 / 连接器）。
 *
 * `loadPane` 是「三块一起取，状态块失败整页进错误态」；这里是「只重取一块」。
 * 两处共用 `paneEntries` 的相位判定，同一块数据不会出现两种失败长相。
 */
function refreshPane(
  patchPaneFn: (providerId: string, patch: Partial<ProviderPaneState>) => void,
  providerId: string,
  sessionId: unknown,
  key: PaneEntriesKey,
  routeOf: (providerId: unknown) => string,
): Promise<void> {
  return settle(getJson(routeOf(providerId) + queryOf({ sessionId }))).then((result) => {
    const next: Partial<ProviderPaneState> = {}
    next[key] = paneEntries(result)
    patchPaneFn(providerId, next)
  })
}

/**
 * 设置页的「面板取数线」：状态块是面板骨架，它失败整页进 error 态（不渲染假数据）；
 * 账号/连接器块各自 settle，失败只写空数组不让位整页；单块重取共用 `paneEntries` 判定。
 */
export function useSettingsPanes(input?: UseSettingsPanesInput | null): UseSettingsPanesResult {
  const props = input === undefined || input === null ? {} : input
  const sessionId = props.sessionId

  const panesPair = React.useState<ProviderPaneMap>({})
  const panes = panesPair[0]
  const setPanes = panesPair[1]

  const patchPane = React.useCallback(
    (providerId: string, patch: Partial<ProviderPaneState>): void => {
      setPanes((previous) =>
        patchMapState(
          previous,
          providerId,
          Object.assign({}, previous[providerId], patch) as ProviderPaneState,
        ),
      )
    },
    [],
  )

  const loadPane = React.useCallback(
    async (providerId: string): Promise<void> => {
      patchPane(providerId, { phase: 'loading', message: null })
      const [statusResult, accountsResult, connectorsResult] = await Promise.all([
        settle(getJson(ROUTES.providerStatus(providerId) + queryOf({ sessionId }))),
        settle(getJson(ROUTES.providerAccounts(providerId) + queryOf({ sessionId }))),
        settle(getJson(ROUTES.providerConnectors(providerId) + queryOf({ sessionId }))),
      ])
      if (statusResult.ok !== true) {
        // 状态是这页的骨架：它失败，页签进错误态（内容不渲染假数据）。
        patchPane(providerId, { phase: 'error', message: messageOf(statusResult.error) })
        return
      }
      patchPane(providerId, {
        phase: 'ready',
        message: null,
        status: statusResult.body,
        accounts: paneEntries(accountsResult),
        connectors: paneEntries(connectorsResult),
      })
    },
    [patchPane, sessionId],
  )

  const reloadAccounts = React.useCallback(
    (providerId: string): Promise<void> =>
      refreshPane(patchPane, providerId, sessionId, 'accounts', ROUTES.providerAccounts),
    [patchPane, sessionId],
  )

  const reloadConnectors = React.useCallback(
    (providerId: string): Promise<void> =>
      refreshPane(patchPane, providerId, sessionId, 'connectors', ROUTES.providerConnectors),
    [patchPane, sessionId],
  )

  return {
    panes,
    patchPane,
    loadPane,
    reloadAccounts,
    reloadConnectors,
  }
}
