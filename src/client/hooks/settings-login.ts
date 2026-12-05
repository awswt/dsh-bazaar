/**
 * 设置页的「动作线」：`ui` 按库分键的忙碌/登录槽 + `confirm` + 令牌表单三份 state，
 * 连同七段动作（连接器动作 / 本页连接 / 令牌提交 / 登录轮询 / 发起登录 / 刷新凭证 /
 * 取消登录）、全局启用开关与 pending 续轮询。
 */
import type { Dispatch, SetStateAction } from 'react'
import type { ConfirmRequest, ConnectorAuthRow } from '../components/dialogs.ts'
import { ROUTES } from '../core/constants.ts'
import { openExternalUrl, textOf } from '../core/format.ts'
import { messageOf, postJson, type ClientRecord } from '../core/http.ts'
import { React } from '../core/react.ts'
import {
  hasProviderAction,
  notifyProvidersChanged,
  patchMapState,
  providerById,
  uiOf,
  type ProviderLike,
  type ProviderUiState,
} from '../domain/provider-selection.ts'
import { readLoginDirect, readLoginPoll, readLoginStart } from '../kits/inline-auth.ts'

export type ProviderUiMap = Record<string, ProviderUiState>

export interface SettingsLoginScope {
  start: (suffix: unknown, fn: () => void, ms: number) => unknown
  stop: (suffix: unknown) => void
  markDriven: (loginId: unknown, suffix: unknown) => void
  releaseDriven: (loginId: unknown) => void
  isDriven: (loginId: unknown) => boolean
}

export interface SettingsConnectorItem {
  id?: unknown
  providerId?: unknown
  qualifiedName?: unknown
  name?: unknown
  displayName?: unknown
  [key: string]: unknown
}

export interface SettingsAccountItem {
  accountId?: unknown
  [key: string]: unknown
}

export interface SettingsTokenTarget {
  providerId: string
  item: ConnectorAuthRow
  credentialLabel: string
  credentialHelp: string
  message: string
}

export interface SettingsPanePendingLike {
  accounts?: { pending?: readonly ClientRecord[] | null } | null
}

export interface UseSettingsLoginInput {
  scope: SettingsLoginScope
  sessionId?: unknown
  reloadAccounts: (providerId: string) => Promise<unknown> | unknown
  loadPane: (providerId: string) => Promise<unknown> | unknown
  reloadConnectors: (providerId: string) => Promise<unknown> | unknown
  loadProviders: () => Promise<unknown> | unknown
  readListItems?: (() => readonly (ProviderLike | null | undefined)[] | null | undefined) | null
  showNotice?: ((message: string, kindOfNotice?: string) => unknown) | null
}

export interface UseSettingsLoginResult {
  ui: ProviderUiMap
  patchUi: (providerId: string, patch: Partial<ProviderUiState>) => void
  confirm: ConfirmRequest | null
  setConfirm: Dispatch<SetStateAction<ConfirmRequest | null>>
  tokenTarget: SettingsTokenTarget | null
  setTokenTarget: Dispatch<SetStateAction<SettingsTokenTarget | null>>
  runConnectorAction: (
    providerId: string,
    item: SettingsConnectorItem,
    action: string,
  ) => Promise<void>
  connectConnectorHere: (providerId: string, item: SettingsConnectorItem) => Promise<void>
  submitToken: (token: string) => Promise<void>
  pollLogin: (providerId: string, loginId: string) => Promise<void>
  startLogin: (providerId: string) => Promise<void>
  refreshAccount: (providerId: string, item?: SettingsAccountItem | null) => Promise<void>
  cancelLogin: (providerId: string) => Promise<void>
  toggleProviderEnabled: (providerId: string, enabled: boolean) => Promise<void>
  resumePendingLogin: (
    providerId: string | null | undefined,
    pane: SettingsPanePendingLike | null | undefined,
  ) => void
}

/**
 * hook 的提示条转发：经 input 注入 `showNotice`（= `noticeScope.show`），缺省静默。
 * 第二参数是提示条 kind（'ok' | 'error' | 'warn'），失败一律 'error'。
 */
function showNoticeOf(
  props: { showNotice?: ((message: string, kindOfNotice?: string) => unknown) | null },
  message: string,
  kindOfNotice?: string,
): void {
  const show = props.showNotice
  if (typeof show === 'function') show(message, kindOfNotice)
}

export function useSettingsLogin(input?: UseSettingsLoginInput | null): UseSettingsLoginResult {
  const props = input === undefined || input === null ? ({} as UseSettingsLoginInput) : input

  const uiPair = React.useState<ProviderUiMap>({})
  const ui = uiPair[0]
  const setUi = uiPair[1]
  const confirmPair = React.useState<ConfirmRequest | null>(null)
  const confirm = confirmPair[0]
  const setConfirm = confirmPair[1]
  // 设置页的令牌表单：`connect` 回 needsToken 时用它收令牌。与会话面板的
  // `connectorAuth` 分开存——设置页没有会话上下文，两者的 row 形状也不同。
  const tokenTargetPair = React.useState<SettingsTokenTarget | null>(null)
  const tokenTarget = tokenTargetPair[0]
  const setTokenTarget = tokenTargetPair[1]
  // `cancelLogin` / 续轮询要读「当前槽」：回调闭包里的 state 是旧的，镜像 ref。
  const uiRef = React.useRef<ProviderUiMap>(ui)
  uiRef.current = ui
  // 目标经 `tokenTargetRef` 读：表单弹层挂在渲染树外层，回调闭包里是旧值。
  const tokenTargetRef = React.useRef<SettingsTokenTarget | null>(tokenTarget)
  tokenTargetRef.current = tokenTarget

  const patchUi = React.useCallback((providerId: string, patch: Partial<ProviderUiState>): void => {
    setUi((previous) =>
      patchMapState(
        previous,
        providerId,
        Object.assign({}, previous[providerId], patch) as ProviderUiState,
      ),
    )
  }, [])

  const runConnectorAction = React.useCallback(
    async (providerId: string, item: SettingsConnectorItem, action: string): Promise<void> => {
      try {
        const body = await postJson(ROUTES.providerConnectorAction(providerId), {
          providerId,
          action,
          id: item.id,
          sessionId: props.sessionId,
        })
        // 设置页只发两种动作：`authorize`（走 OAuth）与 `disconnect`（卸挂载 +
        // 清本机令牌）。「清除授权」必须走断开，不能走 provider 的 `remove`：
        // 连接器挂在宿主 MCP 上，remove 只删 provider 自己的记录，令牌和挂载
        // 仍留着，下一个会话还能继续用。
        if (action === 'authorize') {
          const authorizeUrl = textOf(body.authorizeUrl)
          if (authorizeUrl !== '') {
            openExternalUrl(authorizeUrl)
            showNoticeOf(
              props,
              textOf(body.message) === ''
                ? '已在浏览器打开授权页：完成授权后该连接器即可使用。'
                : textOf(body.message),
            )
          } else {
            showNoticeOf(
              props,
              textOf(body.message) === '' ? '已发起授权，请按提示完成。' : textOf(body.message),
            )
          }
        } else if (action === 'disconnect') {
          showNoticeOf(
            props,
            textOf(body.message) === ''
              ? '已清除授权：连接器已从本机断开并清除令牌，需要时须重新授权。'
              : textOf(body.message),
          )
        } else {
          showNoticeOf(props, '已执行「' + action + '」。')
        }
        await props.reloadConnectors(providerId)
      } catch (error) {
        showNoticeOf(props, messageOf(error), 'error')
      }
    },
    [props.reloadConnectors, props.sessionId],
  )

  /**
   * 设置页的「连接」：端点已下发到本机、且不需要本机凭据的连接器直接挂进宿主 MCP。
   * 需要令牌的端点，provider 会回 `needsToken: true`，这里弹同一个令牌表单。
   */
  const connectConnectorHere = React.useCallback(
    async (providerId: string, item: SettingsConnectorItem): Promise<void> => {
      try {
        const body = await postJson(ROUTES.providerConnectorAction(providerId), {
          providerId,
          action: 'connect',
          id: item.id,
          sessionId: props.sessionId,
        })
        if (body.needsToken === true) {
          setTokenTarget({
            providerId,
            item: item as ConnectorAuthRow,
            credentialLabel: textOf(body.credentialLabel),
            credentialHelp: textOf(body.credentialHelp),
            message: textOf(body.message),
          })
          return
        }
        showNoticeOf(
          props,
          textOf(body.message) === ''
            ? body.applied === false
              ? '已连接：配置已写入 profile，重启 DSH 后生效。'
              : '已连接，连接器已挂进宿主 MCP。'
            : textOf(body.message),
        )
        await props.reloadConnectors(providerId)
      } catch (error) {
        showNoticeOf(props, messageOf(error), 'error')
      }
    },
    [props.reloadConnectors, props.sessionId],
  )

  /**
   * 设置页令牌表单的提交：同一个 `connect` 动作带上 token 再发一次。
   */
  const submitToken = React.useCallback(
    async (token: string): Promise<void> => {
      const target = tokenTargetRef.current
      if (target === null || target === undefined) return
      try {
        const body = await postJson(ROUTES.providerConnectorAction(target.providerId), {
          providerId: target.providerId,
          action: 'connect',
          id: target.item.id,
          sessionId: props.sessionId,
          token,
        })
        setTokenTarget(null)
        showNoticeOf(
          props,
          textOf(body.message) === ''
            ? body.applied === false
              ? '已连接：配置已写入 profile，重启 DSH 后生效。'
              : '已连接，连接器已挂进宿主 MCP。'
            : textOf(body.message),
        )
        await props.reloadConnectors(target.providerId)
      } catch (error) {
        showNoticeOf(props, messageOf(error), 'error')
      }
    },
    [props.reloadConnectors, props.sessionId],
  )

  const pollLogin = React.useCallback(
    async (providerId: string, loginId: string): Promise<void> => {
      try {
        const body = await postJson(ROUTES.providerAccountsAction(providerId), {
          providerId,
          action: 'poll',
          loginId,
          sessionId: props.sessionId,
        })
        // 判据在 `kits/inline-auth.ts` 的 `readLoginPoll()` 一处：pending 不是失败。
        // 这里只保留本屏的差异——作用域键是裸 providerId、落状态走 `patchUi`。
        const outcome = readLoginPoll(body)
        if (outcome.state === 'pending') return
        if (outcome.state === 'failed') throw outcome.error
        props.scope.releaseDriven(loginId)
        props.scope.stop(providerId)
        patchUi(providerId, { login: null, busy: null })
        showNoticeOf(props, '登录成功：已保存该专家库的账号。')
        await props.reloadAccounts(providerId)
        void props.loadPane(providerId)
      } catch (error) {
        props.scope.releaseDriven(loginId)
        props.scope.stop(providerId)
        patchUi(providerId, { login: null, busy: null })
        showNoticeOf(props, '登录失败：' + messageOf(error), 'error')
      }
    },
    [patchUi, props.loadPane, props.reloadAccounts, props.scope, props.sessionId],
  )

  const startLogin = React.useCallback(
    async (providerId: string): Promise<void> => {
      /*
       * 没有 account 域、但有 `login` 动作的库（豆包）走同步直登路径，没有 loginId 轮询。
       * 分流判据与回执解析都在 `kits/inline-auth.ts`（`readLoginDirect` / `readLoginStart`）。
       */
      if (
        hasProviderAction(
          providerById(
            typeof props.readListItems === 'function' ? props.readListItems() : [],
            providerId,
          ),
          'login',
        )
      ) {
        patchUi(providerId, { busy: 'login', notice: null })
        try {
          const direct = await postJson(ROUTES.providerAction(providerId, 'login'), {
            providerId,
            sessionId: props.sessionId,
          })
          const directOutcome = readLoginDirect(direct)
          if (directOutcome.state === 'failed') throw directOutcome.error
          showNoticeOf(
            props,
            directOutcome.message === ''
              ? '登录完成：已保存该专家库的登录态。'
              : directOutcome.message,
          )
          patchUi(providerId, { busy: null })
          await props.reloadAccounts(providerId)
          await props.loadPane(providerId)
        } catch (error) {
          patchUi(providerId, { busy: null })
          showNoticeOf(props, '登录没有完成：' + messageOf(error), 'error')
        }
        return
      }
      patchUi(providerId, { busy: 'login', notice: null })
      try {
        const body = await postJson(ROUTES.providerAccountsAction(providerId), {
          providerId,
          action: 'login',
          sessionId: props.sessionId,
        })
        const outcome = readLoginStart(body, '登录申请没有返回 loginId：')
        if (outcome.state === 'failed') throw outcome.error
        patchUi(providerId, {
          busy: null,
          login: {
            loginId: outcome.loginId,
            url: outcome.url,
            region: outcome.region,
          },
        })
        if (outcome.url !== null) openExternalUrl(outcome.url)
        props.scope.markDriven(outcome.loginId, providerId)
        props.scope.start(
          providerId,
          () => {
            void pollLogin(providerId, outcome.loginId)
          },
          1500,
        )
      } catch (error) {
        patchUi(providerId, { busy: null })
        showNoticeOf(props, '登录没有发起：' + messageOf(error), 'error')
      }
    },
    [
      patchUi,
      pollLogin,
      props.loadPane,
      props.readListItems,
      props.reloadAccounts,
      props.scope,
      props.sessionId,
    ],
  )

  const refreshAccount = React.useCallback(
    async (providerId: string, item?: SettingsAccountItem | null): Promise<void> => {
      patchUi(providerId, { busy: 'refresh' })
      try {
        await postJson(ROUTES.providerAccountsAction(providerId), {
          providerId,
          action: 'refresh',
          accountId: item === undefined || item === null ? undefined : item.accountId,
          sessionId: props.sessionId,
        })
        showNoticeOf(props, '已刷新市场认证凭证。')
        await props.reloadAccounts(providerId)
        await props.loadPane(providerId)
      } catch (error) {
        showNoticeOf(props, '刷新失败：' + messageOf(error), 'error')
      } finally {
        patchUi(providerId, { busy: null })
      }
    },
    [patchUi, props.loadPane, props.reloadAccounts, props.sessionId],
  )

  const cancelLogin = React.useCallback(
    async (providerId: string): Promise<void> => {
      const state = uiOf(uiRef.current, providerId)
      const login = state.login
      props.scope.stop(providerId)
      patchUi(providerId, { login: null, busy: null })
      if (login === undefined || login === null) return
      try {
        await postJson(ROUTES.providerAccountsAction(providerId), {
          providerId,
          action: 'cancel',
          loginId: login.loginId,
          sessionId: props.sessionId,
        })
        showNoticeOf(props, '已取消这次登录申请。')
      } catch (error) {
        showNoticeOf(props, '取消失败：' + messageOf(error), 'error')
      }
    },
    [patchUi, props.scope, props.sessionId],
  )

  /** 全局启用/禁用：整台机器上这家库到底出不出现在界面里。 */
  const toggleProviderEnabled = React.useCallback(
    async (providerId: string, enabled: boolean): Promise<void> => {
      try {
        await postJson(ROUTES.providerEnabled(providerId), {
          providerId,
          enabled,
        })
        showNoticeOf(
          props,
          enabled === true
            ? '已启用该 Provider：它会在会话面板与完整面板中出现。'
            : '已禁用该 Provider：它的专家、技能与连接器不再出现在会话面板与完整面板。',
        )
        await props.loadProviders()
        notifyProvidersChanged({ providerId, enabled })
      } catch (error) {
        showNoticeOf(props, '切换失败：' + messageOf(error), 'error')
      }
    },
    [props.loadProviders],
  )

  /**
   * 等待中的授权要能跨重挂活下来：按 `/accounts` 的服务端 `pending` 续上轮询定时器，
   * 只补「本 provider 还没有等待态」的那一家，不覆盖用户刚发起的登录。
   */
  const resumePendingLogin = React.useCallback(
    (
      providerId: string | null | undefined,
      pane: SettingsPanePendingLike | null | undefined,
    ): void => {
      if (providerId === null || providerId === undefined) return
      if (pane === null || pane === undefined) return
      // paneOf 缺省形状里 accounts 是 null；patchPane 浅合并下先设 status 没
      // 设 accounts 的 pane，`accounts` 会是 undefined——两者都要挡住。
      if (pane.accounts === null || pane.accounts === undefined) return
      const pending = Array.isArray(pane.accounts.pending) ? pane.accounts.pending : []
      if (pending.length === 0) return
      const existing = uiOf(uiRef.current, providerId).login
      if (existing !== null && existing !== undefined && textOf(existing.loginId) !== '') return
      const target = pending[0]
      if (target === undefined || target === null) return
      const rawLoginId = target.loginId
      if (textOf(rawLoginId) === '') return
      const loginId = typeof rawLoginId === 'string' ? rawLoginId : String(rawLoginId)
      // 本页面已经在驱动这一条就不再续（重挂会把 effect 再跑一遍）。
      if (props.scope.isDriven(loginId) === true) return
      props.scope.markDriven(loginId, providerId)
      patchUi(providerId, {
        login: { loginId, url: null, region: target.region },
      })
      props.scope.start(
        providerId,
        () => {
          void pollLogin(providerId, loginId)
        },
        1500,
      )
    },
    [patchUi, pollLogin, props.scope],
  )

  return {
    ui,
    patchUi,
    confirm,
    setConfirm,
    tokenTarget,
    setTokenTarget,
    runConnectorAction,
    connectConnectorHere,
    submitToken,
    pollLogin,
    startLogin,
    refreshAccount,
    cancelLogin,
    toggleProviderEnabled,
    resumePendingLogin,
  }
}
