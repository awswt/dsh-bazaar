/**
 * 连接器授权五动作与确认/弹层接线（工作台与胶囊共用）。
 */
import { ROUTES } from '../core/constants.ts'
import { openExternalUrl, optional, textOf } from '../core/format.ts'
import { httpError, messageOf, postJson, type ClientRecord } from '../core/http.ts'
import { itemKey } from '../domain/recent.ts'

export interface ConnectorRowLike {
  providerId: string
  id: string
  displayName?: string
  name?: string
  stateKey?: unknown
  connected?: unknown
  authorized?: unknown
  credentialReady?: unknown
  sessionDisabled?: unknown
  source?: unknown
  serverName?: unknown
}

export type ConnectorAuthPhase =
  'device-code' | 'pending' | 'granted' | 'aborted' | 'failed' | 'needs-token'

export interface ConnectorAuthFieldView {
  key: string
  label: string
  required?: boolean
  type?: string
  placeholder?: string
  help?: string
}

export interface ConnectorAuthState {
  row: ConnectorRowLike
  phase: ConnectorAuthPhase
  sessionId?: string
  userCode?: string
  authorizeUrl?: string
  manual?: boolean
  message?: string
  fallbackToToken?: boolean
  serverName?: string
  applied?: boolean
  providerSide?: boolean
  credentialLabel?: string
  credentialHelp?: string
  fields?: ConnectorAuthFieldView[]
}

export interface ConnectorConfirmPayload {
  title: string
  body: string
  confirmLabel: string
  action: string
  run: () => Promise<void>
}

export interface ConnectorAuthScope {
  start: (suffix: unknown, fn: () => void, ms: number) => unknown
  stop: (suffix: unknown) => void
}

export interface ConnectorAuthKitOptions {
  scope: ConnectorAuthScope
  setBusy: (key: string | null) => void
  setConnectorAuth: (next: ConnectorAuthState | null) => void
  setDisabledConnectors: (next: string[]) => void
  showNotice: (text: string, kind?: string) => unknown
  sessionId?: unknown
  refresh?: () => unknown
  onAuthorized?: (row: ConnectorRowLike) => void
  getCurrent?: () => ConnectorAuthState | null | undefined
  onEnabled?: (row: ConnectorRowLike) => void
  setConfirm?: (next: ConnectorConfirmPayload | null) => void
}

export interface ConnectorAuthDialogOptions {
  afterClose?: () => unknown
}

export interface ConnectorAuthDialogProps {
  request: ConnectorAuthState | null
  onPoll: () => void
  onCancel: () => void
  onClose: () => void
  onRetry: () => void
  onFallbackToken: () => void
  onSubmitToken: (token: unknown) => void
  onSubmitFields?: (values: Record<string, string>) => void
}

export interface ConnectorAuthKit {
  toggleConnector: (
    row: ConnectorRowLike,
    disabledConnectors: readonly string[] | null | undefined,
  ) => Promise<string[]>
  authorizeConnector: (row: ConnectorRowLike) => Promise<void>
  pollConnectorAuth: (request: ConnectorAuthState) => Promise<void>
  cancelConnectorAuth: () => Promise<void>
  openConnectorNeedsToken: (row: ConnectorRowLike) => Promise<void>
  submitConnectorToken: (token: unknown) => Promise<void>
  submitConnectorFields: (values: Record<string, string>) => Promise<void>
  disconnectConnector: (row: ConnectorRowLike) => Promise<void>
  requestDisconnectConnector: (row: ConnectorRowLike) => void
  authDialogProps: (
    request: ConnectorAuthState | null,
    options?: ConnectorAuthDialogOptions | null,
  ) => ConnectorAuthDialogProps
}

export function createConnectorAuthKit(options?: ConnectorAuthKitOptions | null): ConnectorAuthKit {
  const settings =
    options === null || options === undefined ? ({} as ConnectorAuthKitOptions) : options
  const rawSettings = settings as unknown as ClientRecord
  const scope = settings.scope
  const setBusy = settings.setBusy
  const setConnectorAuth = settings.setConnectorAuth
  const setDisabledConnectors = settings.setDisabledConnectors
  const showNotice = settings.showNotice
  const sessionId = textOf(settings.sessionId)
  // 授权成功后刷新域数据：工作台递增 tick 重算，胶囊重新拉 connector 域。
  const refresh = optional(rawSettings, 'refresh')
  // 胶囊侧要记「常用」；工作台不记。默认空实现，避免每个分支都写 if。
  const onAuthorized = optional(rawSettings, 'onAuthorized')
  // 读「当前正在进行的授权」必须走调用方的 ref：useState 的值在回调闭包里是旧的。
  const getCurrent = optional(rawSettings, 'getCurrent', null)
  // 会话级停用/启用：胶囊侧多一步「恢复时记常用」，由 `onEnabled` 注入。
  const onEnabled = optional(rawSettings, 'onEnabled')
  // 断开要先过二次确认框；谁来渲染那个框由调用方决定（两屏各挂各的）。
  const setConfirm = optional(rawSettings, 'setConfirm')
  // 前端单飞锁：避免 1.5s/2s 定时轮询在服务端挂载耗时期间并发重入。
  const inFlightPolls = new Set<string>()

  function authKeyOf(row: ConnectorRowLike): string {
    return 'connector-auth:' + itemKey(textOf(row.providerId), textOf(row.id))
  }

  /**
   * 本会话启用/停用一个连接器。
   *
   * 市场连接器走会话白名单（支持已存凭据的静默热挂载），装机插件走会话黑名单，
   * 均不弹出确认警告、不删除凭据、不重启宿主，且立刻刷新列表与胶囊计数。
   */
  async function toggleConnector(
    row: ConnectorRowLike,
    disabledConnectors: readonly string[] | null | undefined,
  ): Promise<string[]> {
    const current = Array.isArray(disabledConnectors) ? disabledConnectors.slice() : []
    const at = current.indexOf(row.id)
    const currentlyOff =
      row.stateKey === 'session-disabled' ||
      row.sessionDisabled === true ||
      at !== -1 ||
      ((row.authorized === true || row.credentialReady === true) && row.connected !== true)
    const wantEnable = currentlyOff
    if (wantEnable) {
      if (at !== -1) current.splice(at, 1)
    } else if (at === -1) {
      current.push(row.id)
    }
    setBusy(itemKey(row.providerId, row.id))
    let resolvedDisabled = current
    try {
      const body = await postJson(ROUTES.connectorsSession, {
        sessionId,
        connectorId: row.id,
        providerId: row.providerId,
        enabled: wantEnable,
        source: textOf(row.source),
        serverName: textOf(row.serverName),
        autoConnect:
          wantEnable &&
          row.connected !== true &&
          (row.authorized === true || row.credentialReady === true),
        disabled: current,
      })
      if (Array.isArray(body.disabled)) {
        resolvedDisabled = (body.disabled as unknown[]).map((id) => textOf(id)).filter(Boolean)
      }
      setDisabledConnectors(resolvedDisabled)
      // 停用不算「常用」，恢复/启用时才算——所以只在这一个分支回调。
      if (wantEnable) onEnabled(row)
      showNotice(wantEnable ? '已在本会话启用该连接器。' : '已在本会话停用该连接器。')
      await refresh()
    } catch (error) {
      showNotice('切换失败：' + messageOf(error), 'error')
    } finally {
      setBusy(null)
    }
    return resolvedDisabled
  }

  function startPolling(request: ConnectorAuthState, intervalMs: unknown): void {
    const interval = Number(intervalMs)
    scope.start(
      authKeyOf(request.row),
      () => {
        void pollConnectorAuth(request)
      },
      Math.max(1500, (Number.isFinite(interval) && interval > 0 ? interval : 5) * 1000),
    )
  }

  /**
   * 发起授权：device-code / oauth / manual / 老形状四个分支。
   */
  async function authorizeConnector(row: ConnectorRowLike): Promise<void> {
    setBusy(itemKey(row.providerId, row.id))
    try {
      const body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
        providerId: row.providerId,
        action: 'authorize',
        id: row.id,
        sessionId,
      })
      onAuthorized(row)
      const mode = textOf(body.mode)
      if (mode === 'device-code') {
        const devRequest: ConnectorAuthState = {
          row,
          phase: 'device-code',
          sessionId: textOf(body.sessionId),
          userCode: textOf(body.userCode),
          authorizeUrl: textOf(
            body.verificationUriComplete || body.authorizeUrl || body.verificationUri,
          ),
        }
        setConnectorAuth(devRequest)
        openExternalUrl(devRequest.authorizeUrl)
        startPolling(devRequest, body.interval)
        return
      }
      if (mode === 'oauth') {
        const request: ConnectorAuthState = {
          row,
          phase: 'pending',
          sessionId: textOf(body.sessionId),
          authorizeUrl: textOf(body.authorizeUrl),
          // 没有链接的会话（扫码/确认型）照样能轮询，弹层就不该说「已在浏览器打开」。
          manual: textOf(body.authorizeUrl) === '',
        }
        setConnectorAuth(request)
        openExternalUrl(request.authorizeUrl)
        startPolling(request, body.interval)
        return
      }
      if (mode === 'manual') {
        setConnectorAuth({
          row,
          phase: 'pending',
          sessionId: '',
          authorizeUrl: textOf(body.authorizeUrl),
          manual: true,
        })
        openExternalUrl(textOf(body.authorizeUrl))
        return
      }
      const manualUrl = textOf(body.authorizeUrl)
      if (manualUrl !== '') {
        setConnectorAuth({
          row,
          phase: 'pending',
          sessionId: textOf(body.sessionId),
          authorizeUrl: manualUrl,
          manual: true,
        })
        openExternalUrl(manualUrl)
        return
      }
      showNotice('已发起授权，请按提示完成。')
      await refresh()
    } catch (error) {
      const detail =
        error !== null && error !== undefined && typeof error === 'object' && 'detail' in error
          ? (error as { detail?: unknown }).detail
          : null
      const canFallback =
        detail !== null &&
        detail !== undefined &&
        typeof detail === 'object' &&
        (detail as ClientRecord).fallbackToToken === true
      setConnectorAuth({
        row,
        phase: 'failed',
        message: messageOf(error),
        fallbackToToken: canFallback,
      })
      showNotice('授权失败：' + messageOf(error), 'error')
    } finally {
      setBusy(null)
    }
  }

  /** 轮询授权会话：判据只看 `done`；成功后刷新域数据让行状态跟上。 */
  async function pollConnectorAuth(request: ConnectorAuthState): Promise<void> {
    const key = authKeyOf(request.row)
    if (inFlightPolls.has(key)) return
    inFlightPolls.add(key)
    try {
      const body = await postJson(ROUTES.providerConnectorAction(request.row.providerId), {
        providerId: request.row.providerId,
        action: 'poll',
        id: request.row.id,
        sessionId,
        authorizeSessionId: request.sessionId,
      })
      if (body.done !== true) return
      scope.stop(key)
      if (body.success === true) {
        const providerSide = body.providerSide === true
        setConnectorAuth({
          row: request.row,
          phase: 'granted',
          serverName: textOf(body.serverName),
          applied: body.applied !== false,
          providerSide,
          message: textOf(body.message),
        })
        showNotice(
          providerSide === true
            ? '授权完成：该连接器在豆包侧可用。'
            : body.applied === false
              ? '授权成功：配置已写入 profile，重启 DSH 后生效。'
              : '授权成功，连接器已挂进本会话。',
        )
        await refresh()
        return
      }
      setConnectorAuth({
        row: request.row,
        phase: body.expired === true || body.state === 'aborted' ? 'aborted' : 'failed',
        message: textOf(body.message),
      })
    } catch (error) {
      scope.stop(key)
      setConnectorAuth({
        row: request.row,
        phase: 'failed',
        message: messageOf(error),
      })
    } finally {
      inFlightPolls.delete(key)
    }
  }

  /** 取消授权：停轮询、关弹层、通知服务端作废会话。 */
  async function cancelConnectorAuth(): Promise<void> {
    const current = getCurrent() as ConnectorAuthState | null | undefined
    setConnectorAuth(null)
    if (current === null || current === undefined) return
    scope.stop(authKeyOf(current.row))
    if (textOf(current.sessionId) === '') return
    try {
      await postJson(ROUTES.providerConnectorAction(current.row.providerId), {
        providerId: current.row.providerId,
        action: 'cancel',
        id: current.row.id,
        sessionId,
        authorizeSessionId: current.sessionId,
      })
    } catch (error) {
      void error
    }
  }

  /** 需要手填令牌的连接器：先连一次拿到「要填什么」，再弹表单。 */
  async function openConnectorNeedsToken(row: ConnectorRowLike): Promise<void> {
    setBusy(itemKey(row.providerId, row.id))
    try {
      const body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
        providerId: row.providerId,
        action: 'connect',
        id: row.id,
        sessionId,
      })
      if (body.needsToken === true || body.needsFields === true) {
        const fields =
          Array.isArray(body.fields) && body.fields.length > 0
            ? (body.fields as ConnectorAuthFieldView[])
            : undefined
        setConnectorAuth({
          row,
          phase: 'needs-token',
          credentialLabel: textOf(body.credentialLabel),
          credentialHelp: textOf(body.credentialHelp),
          fields,
          authorizeUrl: textOf(body.authorizeUrl),
          message: textOf(body.message),
        })
        return
      }
      const mode = textOf(body.mode)
      if (mode === 'manual' || mode === 'oauth' || mode === 'device-code') {
        // `connect` 发现端点是空挂载后改走豆包侧授权：这里必须开授权流程，
        // 不能落到下面的 granted 分支装作「已连接」。
        const request: ConnectorAuthState = {
          row,
          phase: mode === 'device-code' ? 'device-code' : 'pending',
          sessionId: textOf(body.sessionId),
          userCode: textOf(body.userCode),
          authorizeUrl: textOf(body.authorizeUrl),
          manual: mode === 'manual' || textOf(body.authorizeUrl) === '',
          providerSide: body.providerSide === true,
          message: textOf(body.message),
        }
        setConnectorAuth(request)
        openExternalUrl(request.authorizeUrl)
        if (mode === 'oauth') startPolling(request, body.interval)
        showNotice(
          body.providerSide === true
            ? '该连接器需要先在豆包侧完成授权，请按弹层提示继续。'
            : '已发起授权，请按提示完成。',
        )
        return
      }
      if (body.done === false) {
        setConnectorAuth({
          row,
          phase: 'failed',
          message: textOf(body.message),
          fallbackToToken: body.fallbackToToken === true,
        })
        showNotice('连接未完成：' + (textOf(body.message) || '端点没有注册任何工具'), 'error')
        await refresh()
        return
      }
      const providerSide = body.providerSide === true
      setConnectorAuth({
        row,
        phase: 'granted',
        serverName: textOf(body.serverName),
        applied: body.applied !== false,
        providerSide,
        message: textOf(body.message),
      })
      showNotice(
        providerSide === true
          ? '授权完成：该连接器在豆包侧可用。'
          : body.applied === false
            ? '已写入配置：重启 DSH 后生效。'
            : '已连接，连接器已挂进本会话。',
      )
      await refresh()
    } catch (error) {
      showNotice('连接失败：' + messageOf(error), 'error')
    } finally {
      setBusy(null)
    }
  }

  /** 提交手填凭据：单字段走 token，多字段走 values；与 OAuth 同一条收尾。 */
  async function submitConnectorCredentials(
    token: unknown,
    values?: Record<string, string>,
  ): Promise<void> {
    const current = getCurrent() as ConnectorAuthState | null | undefined
    if (current === null || current === undefined) return
    const row = current.row
    setBusy(itemKey(row.providerId, row.id))
    try {
      const body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
        providerId: row.providerId,
        action: 'connect',
        id: row.id,
        sessionId,
        token: String(token ?? ''),
        ...(values === undefined ? {} : { values }),
      })
      if (body.ok === false) throw httpError(String(body.code), messageOf(body.error), body)
      setConnectorAuth({
        row,
        phase: 'granted',
        serverName: textOf(body.serverName),
        applied: body.applied !== false,
        message: textOf(body.message),
      })
      showNotice(
        body.applied === false
          ? '已连接：配置已写入 profile，重启 DSH 后生效。'
          : '已连接，连接器已挂进本会话。',
      )
      await refresh()
    } catch (error) {
      setConnectorAuth({ row, phase: 'failed', message: messageOf(error) })
    } finally {
      setBusy(null)
    }
  }

  async function submitConnectorToken(token: unknown): Promise<void> {
    return submitConnectorCredentials(token)
  }

  async function submitConnectorFields(values: Record<string, string>): Promise<void> {
    return submitConnectorCredentials('', values)
  }

  /** 断开一个已连接的连接器（先卸挂载再删令牌，由服务端保证顺序与幂等）。 */
  async function disconnectConnector(row: ConnectorRowLike): Promise<void> {
    setBusy(itemKey(row.providerId, row.id))
    try {
      const body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
        providerId: row.providerId,
        action: 'disconnect',
        id: row.id,
        sessionId,
      })
      if (body.removed === false) {
        showNotice('该连接器本来就没有挂载，无需断开。')
      } else if (body.applied === false) {
        showNotice('已断开连接器：配置已写入 profile，重启 DSH 后生效。')
      } else {
        showNotice('已断开连接器：其工具随即不可用，需要时须重新授权。')
      }
      await refresh()
    } catch (error) {
      showNotice('断开失败：' + messageOf(error), 'error')
    } finally {
      setBusy(null)
    }
  }

  /** 断开的二次确认框组装。 */
  function requestDisconnectConnector(row: ConnectorRowLike): void {
    const payload: ConnectorConfirmPayload = {
      title: '断开连接器',
      body:
        '将卸载「' +
        (textOf(row.displayName) === '' ? textOf(row.id) : textOf(row.displayName)) +
        '」在宿主 MCP 里的挂载并删除本机令牌，需要时须重新授权。',
      confirmLabel: '断开',
      action: 'disconnect-connector',
      run: () => disconnectConnector(row),
    }
    setConfirm(payload)
  }

  /** 授权弹层（`ConnectorAuthDialog`）的唯一接线。 */
  function authDialogProps(
    request: ConnectorAuthState | null,
    dialogOptions?: ConnectorAuthDialogOptions | null,
  ): ConnectorAuthDialogProps {
    const dialogSettings =
      dialogOptions === null || dialogOptions === undefined ? {} : dialogOptions
    const afterClose = dialogSettings.afterClose
    return {
      request,
      onPoll: () => {
        const current = getCurrent() as ConnectorAuthState | null | undefined
        if (current !== null && current !== undefined) void pollConnectorAuth(current)
      },
      onCancel: () => {
        void cancelConnectorAuth()
      },
      // 关弹层先清授权状态再刷新，防止刷新中打开的下一次授权被清掉。
      onClose: () => {
        setConnectorAuth(null)
        if (typeof afterClose === 'function') void afterClose()
        else void refresh()
      },
      onRetry: () => {
        const current = getCurrent() as ConnectorAuthState | null | undefined
        if (current !== null && current !== undefined) void authorizeConnector(current.row)
      },
      // 服务不支持自动浏览器 OAuth 时的退路：把同一条弹层翻成手填令牌态。
      onFallbackToken: () => {
        const current = getCurrent() as ConnectorAuthState | null | undefined
        if (current === null || current === undefined) return
        setConnectorAuth({
          row: current.row,
          phase: 'needs-token',
          credentialLabel: '访问令牌',
          credentialHelp: '粘贴从服务商获取的访问令牌 / Bearer Token',
          message: '该服务不支持自动浏览器 OAuth，可粘贴已有令牌直接连接。',
        })
      },
      onSubmitToken: (token: unknown) => {
        void submitConnectorToken(token)
      },
      onSubmitFields: (values: Record<string, string>) => {
        void submitConnectorFields(values)
      },
    }
  }

  return {
    toggleConnector,
    authorizeConnector,
    pollConnectorAuth,
    cancelConnectorAuth,
    openConnectorNeedsToken,
    submitConnectorToken,
    submitConnectorFields,
    disconnectConnector,
    requestDisconnectConnector,
    authDialogProps,
  }
}
