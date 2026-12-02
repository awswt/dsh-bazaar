/**
 * 两屏共用的提示条辅助函数与动作装配线 Hook（四个 kit + 两份授权 state + toggleConnector）。
 */
import type { Dispatch, SetStateAction } from 'react'
import type { ConfirmRequest } from '../components/dialogs.ts'
import { React } from '../core/react.ts'
import {
  createConnectorAuthKit,
  type ConnectorAuthKit,
  type ConnectorAuthScope,
  type ConnectorAuthState,
  type ConnectorRowLike,
} from '../kits/connector-auth.ts'
import {
  createExpertActionKit,
  type ExpertActionKit,
  type ExpertActionRowLike,
} from '../kits/expert-actions.ts'
import {
  createInlineAuthKit,
  type InlineAuthKit,
  type InlineAuthKitOptions,
  type InlineAuthMap,
  type InlineAuthScope,
} from '../kits/inline-auth.ts'
import { createSkillActionKit, type SkillActionKit } from '../kits/skill-actions.ts'

export interface NoticeHost {
  showNotice?: ((message: string, kind?: string) => unknown) | null
}

export type MarketActionsScope = InlineAuthScope & ConnectorAuthScope

export interface UseMarketActionsOptions {
  scope: MarketActionsScope
  sessionId?: unknown
  providers: InlineAuthKitOptions['providers']
  showNotice: (text: string, kind?: string) => unknown
  setBusy: (key: string | null) => void
  setConfirm?: (next: ConfirmRequest | null) => void
  setDisabledConnectors: (next: string[]) => void
  refreshInlineAuth?: () => unknown
  refreshExpert?: () => unknown
  refreshSkill?: () => unknown
  refreshConnector?: () => unknown
  labelOf?: (row: ExpertActionRowLike) => unknown
  onAuthorized?: (row: ConnectorRowLike) => void
  onEnabled?: (row: ConnectorRowLike) => void
  readDisabledConnectors?: () => readonly string[] | null | undefined
}

export interface UseMarketActionsResult {
  inlineAuth: InlineAuthMap
  setInlineAuth: Dispatch<SetStateAction<InlineAuthMap>>
  connectorAuth: ConnectorAuthState | null
  setConnectorAuth: Dispatch<SetStateAction<ConnectorAuthState | null>>
  inlineAuthKit: InlineAuthKit
  expertActions: ExpertActionKit
  skillActions: SkillActionKit
  connectorAuthKit: ConnectorAuthKit
  toggleConnector: (row: ConnectorRowLike) => Promise<string[]>
}

/**
 * hook 的失败提示：经 input 注入 `showNotice`（= `noticeScope.show`），缺省静默。
 * 第二参数是提示条 kind（'ok' | 'error' | 'warn'），失败一律 'error'；
 * 缺省 kind 时 `noticeScope.show` 自己会归一成 'ok'。
 */
export function showNoticeOf(
  props: NoticeHost | null | undefined,
  message: string,
  kindOfNotice?: string,
): void {
  const show = props === null || props === undefined ? undefined : props.showNotice
  if (typeof show === 'function') show(message, kindOfNotice)
}

/**
 * 两屏共用的「动作装配线」hook：四个 kit 的 `useMemo` 装配 + 两个授权 state +
 * 两镜像 ref + `toggleConnector` 的 busy 包装。
 *
 * hook 自己持两份授权 state（`inlineAuth` / `connectorAuth`）与内部镜像 ref（不外露）：
 * 四个 kit 的 `getCurrent` 经内部 ref 读最新值；每帧内联新建的闭包注入（四个 `refresh`、
 * `labelOf`、`onAuthorized`、`onEnabled`）一律经 ref 转发而不进 deps，保证 kit 引用稳定。
 */
export function useMarketActions(input?: UseMarketActionsOptions | null): UseMarketActionsResult {
  const props = input === undefined || input === null ? ({} as UseMarketActionsOptions) : input

  const inlineAuthPair = React.useState<InlineAuthMap>({})
  const inlineAuth = inlineAuthPair[0]
  const setInlineAuth = inlineAuthPair[1]
  const connectorAuthPair = React.useState<ConnectorAuthState | null>(null)
  const connectorAuth = connectorAuthPair[0]
  const setConnectorAuth = connectorAuthPair[1]
  // kit 的 `getCurrent` 必须读 ref：回调闭包里的 state 值是旧的。
  const inlineAuthRef = React.useRef<InlineAuthMap>(inlineAuth)
  inlineAuthRef.current = inlineAuth
  const connectorAuthRef = React.useRef<ConnectorAuthState | null>(connectorAuth)
  connectorAuthRef.current = connectorAuth
  // 闭包注入一律经 ref 转发：读 ref 的一侧每帧更新，kit 的 useMemo 不重建。
  const refreshInlineAuthRef = React.useRef<(() => unknown) | undefined>(props.refreshInlineAuth)
  refreshInlineAuthRef.current = props.refreshInlineAuth
  const refreshExpertRef = React.useRef<(() => unknown) | undefined>(props.refreshExpert)
  refreshExpertRef.current = props.refreshExpert
  const refreshSkillRef = React.useRef<(() => unknown) | undefined>(props.refreshSkill)
  refreshSkillRef.current = props.refreshSkill
  const refreshConnectorRef = React.useRef<(() => unknown) | undefined>(props.refreshConnector)
  refreshConnectorRef.current = props.refreshConnector
  const labelOfRef = React.useRef<((row: ExpertActionRowLike) => unknown) | undefined>(
    props.labelOf,
  )
  labelOfRef.current = props.labelOf
  const onAuthorizedRef = React.useRef<((row: ConnectorRowLike) => void) | undefined>(
    props.onAuthorized,
  )
  onAuthorizedRef.current = props.onAuthorized
  const onEnabledRef = React.useRef<((row: ConnectorRowLike) => void) | undefined>(props.onEnabled)
  onEnabledRef.current = props.onEnabled

  const inlineAuthKit = React.useMemo(
    () =>
      createInlineAuthKit({
        scope: props.scope,
        setInlineAuth,
        providers: props.providers,
        showNotice: props.showNotice,
        sessionId: props.sessionId,
        refresh: () => {
          const refresh = refreshInlineAuthRef.current
          if (typeof refresh === 'function') return refresh()
          return undefined
        },
        getCurrent: () => inlineAuthRef.current,
      }),
    [props.providers, props.scope, props.sessionId, props.showNotice],
  )

  const expertActions = React.useMemo(
    () =>
      createExpertActionKit({
        sessionId: props.sessionId,
        setBusy: props.setBusy,
        showNotice: props.showNotice,
        labelOf: (row) => {
          const label = labelOfRef.current
          // 缺省「只报专家名」是 kit 自己的判据（`labelOf` 不注入即退化）；
          // 装配层注入 undefined 就把决定权交还给 kit，不在这里另写一份。
          return typeof label === 'function' ? label(row) : undefined
        },
        refresh: () => {
          const refresh = refreshExpertRef.current
          if (typeof refresh === 'function') return refresh()
          return undefined
        },
      }),
    [props.sessionId, props.setBusy, props.showNotice],
  )

  const skillActions = React.useMemo(
    () =>
      createSkillActionKit({
        sessionId: props.sessionId,
        setBusy: props.setBusy,
        showNotice: props.showNotice,
        setConfirm: props.setConfirm,
        refresh: () => {
          const refresh = refreshSkillRef.current
          if (typeof refresh === 'function') return refresh()
          return undefined
        },
      }),
    [props.sessionId, props.setBusy, props.setConfirm, props.showNotice],
  )

  const connectorAuthKit = React.useMemo(
    () =>
      createConnectorAuthKit({
        scope: props.scope,
        sessionId: props.sessionId,
        setBusy: props.setBusy,
        setConnectorAuth,
        showNotice: props.showNotice,
        setDisabledConnectors: props.setDisabledConnectors,
        setConfirm: props.setConfirm,
        refresh: () => {
          const refresh = refreshConnectorRef.current
          if (typeof refresh === 'function') return refresh()
          return undefined
        },
        onAuthorized: (row) => {
          const handler = onAuthorizedRef.current
          if (typeof handler === 'function') handler(row)
        },
        onEnabled: (row) => {
          const handler = onEnabledRef.current
          if (typeof handler === 'function') handler(row)
        },
        getCurrent: () => connectorAuthRef.current,
      }),
    // 闭包注入经 ref 转发不进 deps（见顶部注释）；deps 只剩稳定引用，与
    // 原两屏的 deps 集合逐项对齐（工作台六项 / 胶囊七项的分叉就此收平）。
    [
      props.scope,
      props.sessionId,
      props.setBusy,
      props.setConfirm,
      props.setDisabledConnectors,
      props.showNotice,
    ],
  )

  // `toggleConnector` 要带上调用方手里的当前停用表（全量替换语义，见 kit
  // 的 `toggleConnector` 注释）；表是 props 派生的，包一层 useCallback。
  const toggleConnector = React.useCallback(
    (row: ConnectorRowLike) =>
      connectorAuthKit.toggleConnector(
        row,
        typeof props.readDisabledConnectors === 'function' ? props.readDisabledConnectors() : [],
      ),
    [connectorAuthKit, props.readDisabledConnectors],
  )

  return {
    inlineAuth,
    setInlineAuth,
    connectorAuth,
    setConnectorAuth,
    inlineAuthKit,
    expertActions,
    skillActions,
    connectorAuthKit,
    toggleConnector,
  }
}
