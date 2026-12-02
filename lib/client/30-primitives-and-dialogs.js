    // ── 图标 ──────────────────────────────────────────────────────────────────

    function svg(paths, size) {
      var box = size === undefined ? 14 : size
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: box,
          height: box,
          fill: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        paths,
      )
    }

    function strokePath(d, extra) {
      var attrs = {
        d: d,
        stroke: 'currentColor',
        'stroke-width': 1.5,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }
      var keys = Object.keys(extra === undefined ? {} : extra)
      for (var index = 0; index < keys.length; index += 1) attrs[keys[index]] = extra[keys[index]]
      return h('path', attrs)
    }

    function personIcon(size) {
      return svg(
        [
          strokePath('M8 7.6a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6Z'),
          strokePath('M3.2 13.6a4.8 4.8 0 0 1 9.6 0'),
        ],
        size,
      )
    }

    function boltIcon(size) {
      return svg([strokePath('M8.6 1.8 4 8.6h3.6L7 14.2l5.4-7H8.9l-.3-5.4Z')], size)
    }

    function plugIcon(size) {
      return svg(
        [
          strokePath(
            'M6 2.2v3M10 2.2v3M4 5h8v2.8A3.8 3.8 0 0 1 8.2 11.6h-.4A3.8 3.8 0 0 1 4 7.8V5Z',
          ),
          strokePath('M8 11.6v2.2'),
        ],
        size,
      )
    }

    /** 通用兜底图标：未知 kind 用它。记忆能力已从前端下线，它不再代表任何域。 */
    function memoryIcon(size) {
      return svg(
        [
          h('circle', { cx: 8, cy: 8, r: 5.6, stroke: 'currentColor', 'stroke-width': 1.35 }),
          strokePath('M8 4.8v3.4l2.2 1.4'),
        ],
        size,
      )
    }

    function searchIcon(size) {
      return svg(
        [
          h('circle', { cx: 7, cy: 7, r: 4.4, stroke: 'currentColor', 'stroke-width': 1.4 }),
          strokePath('M10.4 10.4l3.2 3.2'),
        ],
        size,
      )
    }

    function closeIcon(size) {
      return svg([strokePath('M4 4l8 8M12 4l-8 8', { 'stroke-width': 1.7 })], size)
    }

    function chevronIcon(size) {
      return svg([strokePath('M6.4 3.6 10.4 8l-4 4.4', { 'stroke-width': 1.8 })], size)
    }

    function gridIcon(size) {
      return svg(
        [
          h('rect', {
            x: 2.4,
            y: 2.4,
            width: 4.6,
            height: 4.6,
            rx: 1.2,
            stroke: 'currentColor',
            'stroke-width': 1.35,
          }),
          h('rect', {
            x: 9,
            y: 2.4,
            width: 4.6,
            height: 4.6,
            rx: 1.2,
            stroke: 'currentColor',
            'stroke-width': 1.35,
          }),
          h('rect', {
            x: 2.4,
            y: 9,
            width: 4.6,
            height: 4.6,
            rx: 1.2,
            stroke: 'currentColor',
            'stroke-width': 1.35,
          }),
          h('rect', {
            x: 9,
            y: 9,
            width: 4.6,
            height: 4.6,
            rx: 1.2,
            stroke: 'currentColor',
            'stroke-width': 1.35,
          }),
        ],
        size,
      )
    }

    function kindIcon(kind, size) {
      if (kind === 'expert') return personIcon(size)
      if (kind === 'skill') return boltIcon(size)
      if (kind === 'connector') return plugIcon(size)
      return memoryIcon(size)
    }

    // ── 基础组件 ──────────────────────────────────────────────────────────────

    /**
     * 状态徽标。`title` / `role` / `aria-busy` 要能透传——`unsupported` 条目的原因
     * （「CLI 命令行套件（无 MCP 端点）」）与「授权中」的忙态都挂在这三处上。
     * 之前只认 `kind` 与 `children`，传进来的 `title` 被静默丢弃，鼠标悬停看不到原因。
     */
    function Tag(props) {
      var attrs = {
        className: 'bz-tag',
        'data-kind': props.kind === undefined ? 'info' : props.kind,
      }
      if (typeof props.title === 'string' && props.title !== '') attrs.title = props.title
      if (typeof props.role === 'string' && props.role !== '') attrs.role = props.role
      if (props.busy === true) {
        attrs['aria-busy'] = 'true'
        if (attrs.role === undefined) attrs.role = 'status'
      }
      return h('span', attrs, props.children)
    }

    /**
     * 连接器一行的状态标签：`connectorActionPlan()` 给什么就显示什么，不做二次判定。
     *
     * `busy` 只在 `kind === 'loading'` 时给——`Tag` 会把它翻成 `aria-busy="true"` 与
     * `role="status"`，读屏才知道这一行正在等上游。抽之前只有设置页传了这一项。
     */
    function connectorStateTag(plan) {
      return h(
        Tag,
        {
          key: 'state',
          kind: plan.tag.kind,
          title: plan.tag.title,
          busy: plan.tag.kind === 'loading',
        },
        plan.tag.text,
      )
    }

    /**
     * 把 `connectorActionPlan()` 给的 action 描述摆成 `button` 节点。
     *
     * 抽之前的形态是「一份判定 + 两个各自组装的渲染器」，而这两份组装已经分叉：
     * 设置页只认三个 `data`（`connect-connector` / `authorize-connector` / `revoke`），
     * 会话面板认五个；`aria-pressed` 只有会话面板挂；`busyLabel` 只有会话面板用；
     * `onClick` 一层包一层只在设置页有。于是同一份 plan 过两个渲染器会得到两种结果，
     * 而任一侧给 plan 加一个新 `data`，另一侧会 `continue` 静默丢按钮、不报错。
     *
     * 现在只剩这一处组装：
     *   - `handlers` 由调用方显式给（两屏的 props 名字不同，但键就是 `data` 语义名）。
     *   - 缺 handler **不静默**：跳过并把 `data` 记进 `missing`，调用方可以断言，
     *     `test/connector-action-buttons.test.mjs` 就是拿它做反向控制的。
     *   - `onClick` 一律包一层并把 `options.target` 传进去：会话面板的 handler 已经
     *     闭包住了 row、忽略实参，设置页的 handler 需要实参——同一层包法两边都对。
     *   - `data-toggle-connector` 用 `options.rowId`（裸 id），其余用 `options.keyOf(target)`
     *     （`providerId:id`）：停用开关是「一行一个开关」，两屏的 e2e 用同一个选择器驱动。
     */
    function connectorActionButtons(plan, options) {
      var opts = options === undefined || options === null ? {} : options
      var handlers = opts.handlers === undefined || opts.handlers === null ? {} : opts.handlers
      var target = opts.target
      var busy = opts.busy === true
      var sessionDisabled = opts.sessionDisabled === true
      var nodes = []
      var missing = []
      for (var index = 0; index < plan.actions.length; index += 1) {
        var action = plan.actions[index]
        var handler = handlers[action.data]
        if (typeof handler !== 'function') {
          missing.push(action.data)
          continue
        }
        var attrs = {
          key: action.key,
          type: 'button',
          className:
            'bz-btn bz-btn--sm' +
            (action.kind === 'primary' ? ' bz-btn--primary' : '') +
            (action.kind === 'danger' ? ' bz-btn--danger' : ''),
          disabled: action.disabled === true,
          'aria-disabled': action.disabled === true ? 'true' : 'false',
          onClick: (function (fn, row) {
            return function () {
              fn(row)
            }
          })(handler, target),
        }
        attrs['data-' + action.data] =
          action.data === 'toggle-connector' ? opts.rowId : opts.keyOf(target)
        // 停用/启用是同一个开关的两个方向，光看文案读屏分不出当前态：
        // 按下 = 已启用，与 DESIGN.md 的连接器条目两行一致。
        if (action.data === 'toggle-connector') {
          attrs['aria-pressed'] = sessionDisabled === true ? 'false' : 'true'
        }
        nodes.push(h('button', attrs, busy === true ? action.busyLabel : action.label))
      }
      return { nodes: nodes, missing: missing }
    }

    /**
     * 一个字段：标签 + 值 + 说明。`invalid` 时挂 `aria-invalid` 与锚定说明 id，
     * 让「错在哪 / 怎么改」被读屏念出来，而不是只靠红边。
     */
    function Field(props) {
      var errorId = props.errorId === undefined ? null : props.errorId
      return h(
        'div',
        { className: 'bz-field' + (props.invalid === true ? ' bz-field--invalid' : '') },
        h(
          'div',
          { className: 'bz-field-label', id: props.labelId === undefined ? null : props.labelId },
          props.label,
          props.labelTag === undefined || props.labelTag === null ? null : props.labelTag,
        ),
        h('div', { className: 'bz-field-value' }, props.children),
        props.hint === undefined || props.hint === null
          ? null
          : h(
              'p',
              {
                className:
                  'bz-field-hint' + (props.invalid === true ? ' bz-field-hint--error' : ''),
                id: errorId,
              },
              props.hint,
            ),
      )
    }

    function StateBlock(props) {
      var error = props.kind === 'error'
      var loading = props.kind === 'loading'
      var attrs = {
        className:
          'bz-state-block' +
          (error ? ' bz-state-block--error' : loading ? ' bz-state-block--loading' : ''),
        role: error ? 'alert' : 'status',
      }
      if (loading === true) attrs['aria-busy'] = 'true'
      return h('div', attrs, h('b', null, props.title), props.children)
    }

    function Skeleton(props) {
      var widths = props.widths === undefined ? ['w80', 'w60', 'w80'] : props.widths
      var rows = []
      for (var index = 0; index < widths.length; index += 1) {
        rows.push(
          h('div', { key: 'skel-' + index, className: 'bz-skel bz-skel--' + widths[index] }),
        )
      }
      return h('div', { 'aria-hidden': 'true' }, rows)
    }

    function Notice(props) {
      var message = props.notice
      if (message === null || message === undefined || message.text === '') return null
      return h(
        'p',
        {
          className: 'bz-toast',
          'data-kind': message.kind === 'error' ? 'error' : 'ok',
          role: 'status',
        },
        message.text,
      )
    }

    /**
     * 所有 `.bz-confirm` 类遮罩的唯一挂载点：必须挂到 body，和 `.bz-popover-portal`
     * 处于同一层叠上下文，`z-index:2030` 才能压过弹层的 `2010`。留在会话/设置面板
     * 内部时，父级的 transform / overflow 会先造出一个局部层叠上下文，数值再高也没用。
     */
    function mountBodyOverlay(node) {
      if (
        typeof createPortal === 'function' &&
        typeof document !== 'undefined' &&
        document !== null &&
        document.body !== null &&
        document.body !== undefined
      ) {
        try {
          return createPortal(node, document.body)
        } catch {
          return node
        }
      }
      return node
    }

    function ConfirmDialog(props) {
      var request = props.request
      if (request === null || request === undefined) return null
      var dialog = h(
        'div',
        {
          className: 'bz-confirm',
          role: 'presentation',
          onMouseDown: function (event) {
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
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--danger',
                'data-confirm': request.action,
                onClick: props.onConfirm,
              },
              request.confirmLabel,
            ),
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
     * 抽之前这段在三个屏（`50-settings.js:1105`、`70-session-panel.js:1092`、
     * `80-picker-and-composer.js:1504`）里逐字重复，十二行里只有 `request` 的来源不同。
     * 它不该被抄三份，因为里面藏着两条容易改坏的顺序：
     *
     * 1. **先关框、再执行**。反过来会让 `run()` 里的 `setConfirm(...)`（例如连接器授权
     *    失败后要改弹令牌框）先写入，随后被这一句 `setConfirm(null)` 清掉——用户看到
     *    确认框消失、什么也没发生，也没有任何报错。
     * 2. **`run` 可能是缺失或非函数**。`setConfirm(...)` 的调用方都传了 `run`，但它是
     *    跨 fragment 的记录对象，运行期拼错一个字母就变成一个空确认框；这里判 `typeof`
     *    之后什么都不做，而不是抛 `request.run is not a function` 把整屏 React 树带崩。
     *
     * 返回值可能是 `null`（`request` 为空时 `ConfirmDialog` 自己不渲染），调用方直接把它
     * 放进 `h(...)` 的子节点列表即可——React 会忽略 `null` 子节点。
     */
    function openConfirmDialog(confirmRequest, setConfirm) {
      return h(ConfirmDialog, {
        request: confirmRequest,
        onCancel: function () {
          setConfirm(null)
        },
        onConfirm: function () {
          var request = confirmRequest
          setConfirm(null)
          if (request === null || request === undefined) return
          if (typeof request.run === 'function') void request.run()
        },
      })
    }

    /** 会话面板与完整工作台共用的就地一键认证卡片（纯展示，无 Hook）。 */
    function InlineAuthBox(props) {
      var providerId = textOf(props.providerId)
      var providerName = textOf(props.providerName) || providerId
      var authState =
        props.authState === undefined || props.authState === null ? null : props.authState
      if (authState !== null && textOf(authState.loginId) !== '') {
        return h(
          'div',
          { className: 'bz-active', role: 'status' },
          h('b', null, providerName + ' · 等待浏览器完成认证'),
          h(
            'p',
            { className: 'bz-note' },
            '已在浏览器打开认证页，请在网页确认授权后自动生效（loginId ' +
              authState.loginId +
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
                    href: authState.url,
                    target: '_blank',
                    rel: 'noreferrer noopener',
                  },
                  authState.url,
                ),
              ),
          h(
            'div',
            { className: 'bz-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-inline-poll': providerId,
                onClick: function () {
                  if (typeof props.onPoll === 'function') props.onPoll()
                },
              },
              '我已完成',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-inline-cancel': providerId,
                onClick: function () {
                  if (typeof props.onCancel === 'function') props.onCancel()
                },
              },
              '取消',
            ),
          ),
        )
      }
      var busy = authState !== null && authState.busy === true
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
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-inline-login': providerId,
              disabled: busy,
              onClick: function () {
                if (typeof props.onStart === 'function') props.onStart()
              },
            },
            busy ? '正在拉起认证…' : '立即登录认证',
          ),
          typeof props.onRetry === 'function'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  'data-inline-retry': providerId,
                  onClick: function () {
                    props.onRetry()
                  },
                },
                '刷新状态',
              )
            : null,
        ),
      )
    }

    /**
     * 连接器授权弹层（纯展示，无 hook）。
     *
     * 一个连接器一次授权的完整生命周期都在这里呈现：发起（给出可点的授权链接）、
     * 等待（轮询由宿主组件的 interval 驱动，「我已完成授权」只是手动补一次轮询）、
     * 成功（说明挂载到了哪）、需要手填令牌、失败/中断（给出原因与重试入口）。
     * 遮罩刻意不做「点空白处关闭」：授权做到一半把流程状态丢掉，比多按一下「取消」
     * 更伤——所以关闭必须显式走按钮。
     */
    function ConnectorAuthDialog(props) {
      // hook 必须在函数顶层：本组件用「分支里放不同 body」而不是「提前 return null」
      // 来表达「没有请求就不渲染」，否则 useRef/useState 会落在条件 return 后面（hook-order 用例守着这条）。
      var tokenInputRef = React.useRef(null)
      var copiedPair = React.useState(false)
      var copied = copiedPair[0]
      var setCopied = copiedPair[1]
      var request = props.request
      if (request === null || request === undefined) return null
      var phase = textOf(request.phase)
      var row = request.row
      var name =
        row === undefined || row === null
          ? '连接器'
          : textOf(row.qualifiedName) ||
            textOf(row.name) ||
            textOf(row.displayName) ||
            textOf(row.id)
      var url = textOf(request.authorizeUrl)
      var userCode = textOf(request.userCode)
      var message = textOf(request.message)
      var credentialLabel = textOf(request.credentialLabel)
      var credentialHelp = textOf(request.credentialHelp)
      var close = function () {
        if (typeof props.onClose === 'function') props.onClose()
      }
      var cancel = function () {
        if (typeof props.onCancel === 'function') props.onCancel()
      }
      var retry = function () {
        if (typeof props.onRetry === 'function') props.onRetry()
      }
      var submitToken = function () {
        if (typeof props.onSubmitToken !== 'function') return
        var input = tokenInputRef.current
        props.onSubmitToken(input === null || input === undefined ? '' : input.value)
      }
      var copyUserCode = function () {
        if (userCode === '') return
        void copyText(userCode).then(function (ok) {
          if (ok === true) {
            setCopied(true)
            setTimeout(function () {
              setCopied(false)
            }, 2000)
          }
        })
      }
      // 分支里各自给 body 赋值；else 兜底是 failed/aborted/未知——不存在
      // 「body 未赋值」的路径，所以这里不做初始化（no-useless-assignment）。
      var body
      if (phase === 'device-code') {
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
                h(
                  'code',
                  {
                    className: 'bz-mono',
                    'data-connector-user-code': textOf(
                      row === undefined || row === null ? '' : row.id,
                    ),
                    style: { fontSize: '18px', fontWeight: 700, letterSpacing: '2px' },
                  },
                  userCode,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'bz-btn bz-btn--sm',
                    'data-connector-copy-code': textOf(
                      row === undefined || row === null ? '' : row.id,
                    ),
                    onClick: copyUserCode,
                  },
                  copied === true ? '已复制' : '复制授权码',
                ),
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
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-poll': textOf(row === undefined || row === null ? '' : row.id),
                onClick: function () {
                  if (typeof props.onPoll === 'function') props.onPoll()
                },
              },
              '我已完成授权',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-connector-cancel': textOf(row === undefined || row === null ? '' : row.id),
                onClick: cancel,
              },
              '取消',
            ),
          ),
        ]
      } else if (phase === 'pending') {
        var manualMode = request.manual === true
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
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-poll': textOf(row === undefined || row === null ? '' : row.id),
                onClick: function () {
                  if (typeof props.onPoll === 'function') props.onPoll()
                },
              },
              '我已完成授权',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-connector-cancel': textOf(row === undefined || row === null ? '' : row.id),
                onClick: cancel,
              },
              '取消',
            ),
          ),
        ]
      } else if (phase === 'granted') {
        var applied = request.applied !== false
        body = [
          h('p', { className: 'bz-note' }, message === '' ? '已连接。' : message),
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
          h(
            'div',
            { className: 'bz-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-close': textOf(row === undefined || row === null ? '' : row.id),
                onClick: close,
              },
              '完成',
            ),
          ),
        ]
      } else if (phase === 'needs-token') {
        body = [
          message === '' ? null : h('p', { className: 'bz-note' }, message),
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
            placeholder: credentialHelp === '' ? '粘贴连接器要求的访问令牌' : credentialHelp,
            autoComplete: 'off',
            required: true,
            'aria-required': 'true',
            'aria-describedby': 'bz-connector-token-help',
          }),
          // 说明文案必须带 id 并被 aria-describedby 指向，否则「为什么需要它」只对
          // 看得见的人存在。没有说明时也保留节点：空描述比悬空引用安全。
          h(
            'p',
            { id: 'bz-connector-token-help', className: 'bz-note' },
            credentialHelp === ''
              ? '该连接器需要你手动粘贴访问令牌，令牌只保存在本机凭据库。'
              : credentialHelp,
          ),
          h(
            'div',
            { className: 'bz-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-token-submit': textOf(
                  row === undefined || row === null ? '' : row.id,
                ),
                onClick: submitToken,
              },
              '保存并连接',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-connector-cancel': textOf(row === undefined || row === null ? '' : row.id),
                onClick: cancel,
              },
              '取消',
            ),
          ),
        ]
      } else {
        // failed / aborted / 未知：给出原因与重试入口；若支持手动令牌降级，增加「改用手动令牌连接」主按钮。
        var allowTokenFallback = request.fallbackToToken === true
        body = [
          h(
            'p',
            { className: 'bz-note', role: 'alert' },
            message === '' ? '授权未完成。' : message,
          ),
          h(
            'div',
            { className: 'bz-row' },
            allowTokenFallback
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'bz-btn bz-btn--primary bz-btn--sm',
                    'data-connector-fallback-token': textOf(
                      row === undefined || row === null ? '' : row.id,
                    ),
                    onClick: function () {
                      if (typeof props.onFallbackToken === 'function') props.onFallbackToken()
                    },
                  },
                  '改用手动令牌连接',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: allowTokenFallback
                  ? 'bz-btn bz-btn--sm'
                  : 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-retry': textOf(row === undefined || row === null ? '' : row.id),
                onClick: retry,
              },
              '重新发起',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-connector-cancel': textOf(row === undefined || row === null ? '' : row.id),
                onClick: cancel,
              },
              '关闭',
            ),
          ),
        ]
      }
      var title =
        phase === 'granted'
          ? name + ' · 已连接'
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
            onMouseDown: function (event) {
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

