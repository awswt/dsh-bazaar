/**
 * 二次确认弹窗、就地认证卡片与连接器授权弹层。
 */
import type { Key, MouseEvent, ReactElement, ReactNode } from 'react'
import { copyText, textOf } from '../core/format.ts'
import { React, h } from '../core/react.ts'
import { StateBlock, mountBodyOverlay } from './primitives.ts'

type DomElementAttrs = Record<string, unknown> & {
  key?: Key | null
}

export interface ConfirmRequest {
  title: string
  body: ReactNode
  confirmLabel: string
  action: string
  run?: (() => unknown) | null
}

export interface ConfirmDialogProps {
  request?: ConfirmRequest | null
  onCancel: () => void
  onConfirm: () => void
}

export interface InlineAuthState {
  busy?: boolean
  loginId?: string | null
  url?: string | null
}

export interface InlineAuthBoxProps {
  providerId: string
  providerName?: string | null
  message?: string | null
  authState?: InlineAuthState | null
  onStart?: () => void
  onPoll?: () => void
  onCancel?: () => void
  onRetry?: () => void
}

export interface ConnectorAuthRow {
  id?: string | null
  providerId?: string | null
  qualifiedName?: string | null
  name?: string | null
  displayName?: string | null
}

export interface ConnectorAuthFieldView {
  key?: string | null
  label?: string | null
  required?: boolean
  type?: string | null
  placeholder?: string | null
  help?: string | null
}

export interface ConnectorAuthRequest {
  phase?: string | null
  row?: ConnectorAuthRow | null
  sessionId?: string | null
  authorizeUrl?: string | null
  userCode?: string | null
  verificationUri?: string | null
  verificationUriComplete?: string | null
  manual?: boolean
  serverName?: string | null
  applied?: boolean
  providerSide?: boolean
  message?: string | null
  credentialLabel?: string | null
  credentialHelp?: string | null
  fallbackToToken?: boolean
  fields?: ConnectorAuthFieldView[] | null
}

export interface ConnectorAuthDialogProps {
  request?: ConnectorAuthRequest | null
  onClose?: () => void
  onCancel?: () => void
  onPoll?: () => void
  onRetry?: () => void
  onFallbackToken?: () => void
  onSubmitToken?: (token: string) => void
  onSubmitFields?: (values: Record<string, string>) => void
}

export function ConfirmDialog(props: ConfirmDialogProps): ReactNode {
  const request = props.request
  if (request === null || request === undefined) return null
  const confirmButtonAttrs: DomElementAttrs = {
    type: 'button',
    className: 'bz-btn bz-btn--danger',
    'data-confirm': request.action,
    onClick: props.onConfirm,
  }
  const dialog = h(
    'div',
    {
      className: 'bz-confirm',
      role: 'presentation',
      onMouseDown: (event: MouseEvent<HTMLDivElement>) => {
        if (event.target === event.currentTarget) props.onCancel()
      },
    },
    h(
      'div',
      {
        className: 'bz-confirm__box',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': request.title,
      },
      h('h4', { className: 'bz-confirm__title' }, request.title),
      h('p', { className: 'bz-confirm__body' }, request.body),
      h(
        'div',
        { className: 'bz-confirm__actions' },
        h('button', { type: 'button', className: 'bz-btn', onClick: props.onCancel }, '取消'),
        h('button', confirmButtonAttrs, request.confirmLabel),
      ),
    ),
  )
  // 确认框必须和快捷弹层一样挂到 body：面板内部常带 overflow/transform 产生的
  // 独立层叠上下文，留在面板里时 z-index 再高也压不过 body 上的弹层。挂到同一层后
  // 由 `bz-confirm` 的 z-index 决定层级，断开连接器这类二次确认才不会被遮住。
  return mountBodyOverlay(dialog)
}

/**
 * 二次确认框的挂载点：`ConfirmDialog` 的「取消 / 确认」两个回调只写一处。
 *
 * 1. **先关框、再执行**。反过来会让 `run()` 里的 `setConfirm(...)`（例如连接器授权
 *    失败后要改弹令牌框）先写入，随后被这一句 `setConfirm(null)` 清掉——用户看到
 *    确认框消失、什么也没发生，也没有任何报错。
 * 2. **`run` 可能是缺失或非函数**。这里判 `typeof` 之后什么都不做，而不是抛异常。
 */
export function openConfirmDialog(
  confirmRequest: ConfirmRequest | null | undefined,
  setConfirm: (next: ConfirmRequest | null) => void,
): ReactElement {
  return h(ConfirmDialog, {
    request: confirmRequest,
    onCancel: () => {
      setConfirm(null)
    },
    onConfirm: () => {
      const request = confirmRequest
      setConfirm(null)
      if (request === null || request === undefined) return
      if (typeof request.run === 'function') void request.run()
    },
  })
}

/** 会话面板与完整工作台共用的就地一键认证卡片（纯展示，无 Hook）。 */
export function InlineAuthBox(props: InlineAuthBoxProps): ReactElement {
  const providerId = textOf(props.providerId)
  const providerName = textOf(props.providerName) || providerId
  const authState =
    props.authState === undefined || props.authState === null ? null : props.authState
  if (authState !== null && textOf(authState.loginId) !== '') {
    const authUrl = typeof authState.url === 'string' ? authState.url : textOf(authState.url)
    const pollButtonAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-inline-poll': providerId,
      onClick: () => {
        if (typeof props.onPoll === 'function') props.onPoll()
      },
    }
    const cancelButtonAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-inline-cancel': providerId,
      onClick: () => {
        if (typeof props.onCancel === 'function') props.onCancel()
      },
    }
    return h(
      'div',
      { className: 'bz-active', role: 'status' },
      h('b', null, providerName + ' · 等待浏览器完成认证'),
      h(
        'p',
        { className: 'bz-note' },
        '已在浏览器打开认证页，请在网页确认授权后自动生效（loginId ' +
          String(authState.loginId) +
          '）。',
      ),
      textOf(authState.url) === ''
        ? null
        : h(
            'p',
            null,
            h(
              'a',
              {
                className: 'bz-mono',
                href: authUrl,
                target: '_blank',
                rel: 'noreferrer noopener',
              },
              authUrl,
            ),
          ),
      h(
        'div',
        { className: 'bz-row' },
        h('button', pollButtonAttrs, '我已完成'),
        h('button', cancelButtonAttrs, '取消'),
      ),
    )
  }
  const busy = authState !== null && authState.busy === true
  const loginButtonAttrs: DomElementAttrs = {
    type: 'button',
    className: 'bz-btn bz-btn--primary bz-btn--sm',
    'data-inline-login': providerId,
    disabled: busy,
    onClick: () => {
      if (typeof props.onStart === 'function') props.onStart()
    },
  }
  const onRetry = props.onRetry
  const retryButtonAttrs: DomElementAttrs = {
    type: 'button',
    className: 'bz-btn bz-btn--sm',
    'data-inline-retry': providerId,
    onClick: () => {
      if (typeof onRetry === 'function') onRetry()
    },
  }
  return h(
    StateBlock,
    { kind: 'error', title: providerName + ' 尚未完成市场认证' },
    h(
      'p',
      { className: 'bz-note' },
      textOf(props.message) === ''
        ? '尚未完成市场认证，请点击「立即登录认证」完成网页授权（单凭证独立存储）。'
        : props.message,
    ),
    h(
      'div',
      { className: 'bz-row', style: { marginTop: '8px' } },
      h('button', loginButtonAttrs, busy ? '正在拉起认证…' : '立即登录认证'),
      typeof onRetry === 'function' ? h('button', retryButtonAttrs, '刷新状态') : null,
    ),
  )
}

/**
 * 连接器授权弹层。
 *
 * 一个连接器一次授权的完整生命周期都在这里呈现：发起（给出可点的授权链接）、
 * 等待（轮询由宿主组件的 interval 驱动，「我已完成授权」只是手动补一次轮询）、
 * 成功（说明挂载到了哪）、需要手填令牌、失败/中断（给出原因与重试入口）。
 * 遮罩刻意不做「点空白处关闭」：授权做到一半把流程状态丢掉，比多按一下「取消」
 * 更伤——所以关闭必须显式走按钮。
 */
export function ConnectorAuthDialog(props: ConnectorAuthDialogProps): ReactNode {
  // hook 必须在函数顶层：先调用全部 React.use*，再根据 request 决定是否提前 return null，
  // 否则 useRef/useState 会落在条件 return 后面（hook-order 用例守着这条）。
  const tokenInputRef = React.useRef<HTMLInputElement | null>(null)
  const fieldInputs = React.useRef<Record<string, HTMLInputElement | null>>({})
  const copiedPair = React.useState<boolean>(false)
  const copied = copiedPair[0]
  const setCopied = copiedPair[1]
  const request = props.request
  if (request === null || request === undefined) return null
  const phase = textOf(request.phase)
  const row = request.row
  const rowId = textOf(row === undefined || row === null ? '' : row.id)
  const name =
    row === undefined || row === null
      ? '连接器'
      : textOf(row.qualifiedName) || textOf(row.name) || textOf(row.displayName) || textOf(row.id)
  const url = textOf(request.authorizeUrl)
  const userCode = textOf(request.userCode)
  const message = textOf(request.message)
  const credentialLabel = textOf(request.credentialLabel)
  const credentialHelp = textOf(request.credentialHelp)
  const applied = request.applied !== false
  const close = (): void => {
    if (typeof props.onClose === 'function') props.onClose()
  }
  const cancel = (): void => {
    if (typeof props.onCancel === 'function') props.onCancel()
  }
  const retry = (): void => {
    if (typeof props.onRetry === 'function') props.onRetry()
  }
  const submitToken = (): void => {
    const fields = Array.isArray(request?.fields) ? request.fields : []
    if (fields.length > 0 && typeof props.onSubmitFields === 'function') {
      const values: Record<string, string> = {}
      for (const field of fields) {
        const key = textOf(field.key)
        if (key === '') continue
        values[key] = fieldInputs.current[key]?.value ?? ''
      }
      props.onSubmitFields(values)
      return
    }
    if (typeof props.onSubmitToken !== 'function') return
    const input = tokenInputRef.current
    props.onSubmitToken(input === null || input === undefined ? '' : input.value)
  }
  const copyUserCode = (): void => {
    if (userCode === '') return
    void copyText(userCode).then((ok) => {
      if (ok === true) {
        setCopied(true)
        setTimeout(() => {
          setCopied(false)
        }, 2000)
      }
    })
  }
  let body: ReactNode[]
  if (phase === 'device-code') {
    const codeAttrs: DomElementAttrs = {
      className: 'bz-mono',
      'data-connector-user-code': rowId,
      style: { fontSize: '18px', fontWeight: 700, letterSpacing: '2px' },
    }
    const copyAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-connector-copy-code': rowId,
      onClick: copyUserCode,
    }
    const pollAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-connector-poll': rowId,
      onClick: () => {
        if (typeof props.onPoll === 'function') props.onPoll()
      },
    }
    const cancelAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-connector-cancel': rowId,
      onClick: cancel,
    }
    body = [
      h(
        'p',
        { className: 'bz-note' },
        '请打开授权页并输入下方一次性授权码完成授权（无需回调地址）。完成后本弹层会自动连接。',
      ),
      userCode === ''
        ? null
        : h(
            'div',
            {
              className: 'bz-row',
              style: {
                alignItems: 'center',
                gap: '8px',
                padding: '8px 10px',
                marginBottom: '8px',
                borderRadius: '6px',
                border: '1px solid var(--bz-border)',
                background: 'var(--bz-bg-alt)',
              },
            },
            h('code', codeAttrs, userCode),
            h('button', copyAttrs, copied === true ? '已复制' : '复制授权码'),
          ),
      url === ''
        ? null
        : h(
            'p',
            { className: 'bz-confirm__link' },
            h('a', { href: url, target: '_blank', rel: 'noreferrer noopener' }, url),
          ),
      h(
        'div',
        { className: 'bz-row' },
        h('button', pollAttrs, '我已完成授权'),
        h('button', cancelAttrs, '取消'),
      ),
    ]
  } else if (phase === 'pending') {
    const manualMode = request.manual === true
    const pollAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-connector-poll': rowId,
      onClick: () => {
        if (typeof props.onPoll === 'function') props.onPoll()
      },
    }
    const cancelAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-connector-cancel': rowId,
      onClick: cancel,
    }
    body = [
      h(
        'p',
        { className: 'bz-note' },
        manualMode
          ? '已在浏览器打开授权页。完成授权后点「我已完成授权」即可；豆包侧没有可自动轮询的会话。'
          : '已在浏览器打开授权页。完成授权后本弹层会自动更新；若浏览器没有自动弹出，请点下面的链接。',
      ),
      url === ''
        ? null
        : h(
            'p',
            { className: 'bz-confirm__link' },
            h('a', { href: url, target: '_blank', rel: 'noreferrer noopener' }, url),
          ),
      h(
        'div',
        { className: 'bz-row' },
        h('button', pollAttrs, '我已完成授权'),
        h('button', cancelAttrs, '取消'),
      ),
    ]
  } else if (phase === 'granted') {
    const closeAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-connector-close': rowId,
      onClick: close,
    }
    body = [
      h(
        'p',
        { className: 'bz-note' },
        message === ''
          ? request.providerSide === true
            ? '已在豆包侧完成授权。'
            : applied === true
              ? '已连接。'
              : '配置已写入 profile。'
          : message,
      ),
      textOf(request.serverName) === ''
        ? null
        : h('p', { className: 'bz-note' }, 'MCP 服务名：' + textOf(request.serverName) + '。'),
      applied === true
        ? h('p', { className: 'bz-note' }, '连接器已挂进当前会话。')
        : request.providerSide === true
          ? h(
              'p',
              { className: 'bz-note bz-confirm__hint' },
              '该连接器在豆包侧生效，本机没有挂载 MCP server，因此本会话里看不到它的工具。',
            )
          : h(
              'p',
              { className: 'bz-note bz-confirm__hint' },
              '配置已写入 profile，重启 DSH 后生效。',
            ),
      h('div', { className: 'bz-row' }, h('button', closeAttrs, '完成')),
    ]
  } else if (phase === 'needs-token') {
    const submitAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-connector-token-submit': rowId,
      onClick: submitToken,
    }
    const cancelAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-connector-cancel': rowId,
      onClick: cancel,
    }
    const fields = Array.isArray(request.fields) ? request.fields : []
    const fieldNodes =
      fields.length > 0
        ? fields.map((field) => {
            const key = textOf(field.key)
            const label = textOf(field.label) || key
            const inputType = textOf(field.type) === 'text' ? 'text' : 'password'
            const inputId = 'bz-connector-field-' + key
            return h(
              'div',
              { className: 'bz-field', key },
              h(
                'label',
                { htmlFor: inputId },
                label,
                field.required === true
                  ? h('span', { className: 'bz-field__required' }, '必填')
                  : null,
              ),
              h('input', {
                id: inputId,
                ref: (element: HTMLInputElement | null) => {
                  fieldInputs.current[key] = element
                },
                type: inputType,
                className: 'bz-input bz-confirm__input',
                placeholder: textOf(field.placeholder) || '粘贴' + label,
                autoComplete: 'off',
                required: field.required === true,
                'aria-required': field.required === true ? 'true' : 'false',
                'aria-describedby': inputId + '-help',
              }),
              h(
                'p',
                { id: inputId + '-help', className: 'bz-note' },
                textOf(field.help) || '凭据只保存在本机凭据库。',
              ),
            )
          })
        : [
            h(
              'p',
              null,
              h(
                'label',
                { htmlFor: 'bz-connector-token-input' },
                credentialLabel === '' ? '访问令牌' : credentialLabel,
              ),
              // 必填不是「颜色深一点」而是可判定的语义：读屏要念出 required，
              // 视觉侧用同一行文字，两者不靠颜色互相替代（DESIGN.md 的凭据输入框行）。
              h('span', { className: 'bz-field__required' }, '必填'),
            ),
            h('input', {
              id: 'bz-connector-token-input',
              ref: tokenInputRef,
              type: 'password',
              className: 'bz-input bz-confirm__input',
              placeholder: '粘贴' + (credentialLabel === '' ? '访问令牌' : credentialLabel),
              autoComplete: 'off',
              required: true,
              'aria-required': 'true',
              'aria-describedby': 'bz-connector-token-help',
            }),
            // 说明文案必须带 id 并被 aria-describedby 指向，否则「为什么需要它」只对
            // 看得见的人存在。没有说明或与顶部消息重复时回退为简短默认提示，绝不重复渲染同一段报错。
            h(
              'p',
              { id: 'bz-connector-token-help', className: 'bz-note' },
              credentialHelp === '' || credentialHelp === message
                ? '令牌仅保存在本机凭据库，不会写入配置文件。'
                : credentialHelp,
            ),
          ]
    body = [
      message === '' ? null : h('p', { className: 'bz-note' }, message),
      url === ''
        ? null
        : h(
            'p',
            { className: 'bz-confirm__link' },
            h('a', { href: url, target: '_blank', rel: 'noreferrer noopener' }, url),
          ),
      ...fieldNodes,
      h(
        'div',
        { className: 'bz-row' },
        h('button', submitAttrs, '保存并连接'),
        h('button', cancelAttrs, '取消'),
      ),
    ]
  } else {
    // failed / aborted / 未知：给出原因与重试入口；若支持手动令牌降级，增加「改用手动令牌连接」主按钮。
    const allowTokenFallback = request.fallbackToToken === true
    const fallbackAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-connector-fallback-token': rowId,
      onClick: () => {
        if (typeof props.onFallbackToken === 'function') props.onFallbackToken()
      },
    }
    const retryAttrs: DomElementAttrs = {
      type: 'button',
      className: allowTokenFallback ? 'bz-btn bz-btn--sm' : 'bz-btn bz-btn--primary bz-btn--sm',
      'data-connector-retry': rowId,
      onClick: retry,
    }
    const cancelAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-connector-cancel': rowId,
      onClick: cancel,
    }
    body = [
      h('p', { className: 'bz-note', role: 'alert' }, message === '' ? '授权未完成。' : message),
      h(
        'div',
        { className: 'bz-row' },
        allowTokenFallback ? h('button', fallbackAttrs, '改用手动令牌连接') : null,
        h('button', retryAttrs, '重新发起'),
        h('button', cancelAttrs, '关闭'),
      ),
    ]
  }
  const title =
    phase === 'granted'
      ? name +
        ' · ' +
        (request.providerSide === true
          ? '已授权'
          : applied === true
            ? '已连接'
            : '已写入配置（待重启）')
      : phase === 'needs-token'
        ? name + ' · 填写凭据'
        : phase === 'failed' || phase === 'aborted'
          ? name + ' · 授权未完成'
          : name + ' · 等待授权'
  return mountBodyOverlay(
    h(
      'div',
      {
        className: 'bz-confirm',
        role: 'presentation',
        onMouseDown: (event: MouseEvent<HTMLDivElement>) => {
          void event
        },
      },
      h(
        'div',
        {
          className: 'bz-confirm__box bz-confirm__box--wide',
          role: 'dialog',
          'aria-modal': 'true',
        },
        h('h3', { className: 'bz-confirm__title' }, title),
        h('div', { className: 'bz-confirm__body' }, body),
      ),
    ),
  )
}
