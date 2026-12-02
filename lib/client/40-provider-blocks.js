    // ── 能力域判定（契约字段的唯一解读点）────────────────────────────────────
    function declares(capabilities, domain) {
      return (
        capabilities !== null && typeof capabilities === 'object' && capabilities[domain] === true
      )
    }

    /**
     * provider 级自定义动作（契约里的 `actions`，投影后是键名数组）。
     *
     * 有的库没有 account 域（豆包就不声明：它不用宿主的凭据体系），但确实需要一个
     * 「打开浏览器把登录态拿回来」的入口。这类登录走 `actions.login`，不是账号域，
     * 所以判定必须看动作表而不是 capabilities —— 否则界面会以「未声明账号能力」为由
     * 把唯一的登录入口藏起来，用户永远拿不到需要登录态的专家列表。
     */
    function hasProviderAction(provider, name) {
      if (provider === null || typeof provider !== 'object') return false
      var actions = provider.actions
      if (!Array.isArray(actions)) return false
      return actions.indexOf(name) !== -1
    }

    /** 在 provider 列表里按 id 找一条；找不到返 null（调用方一律按「没有这个库」处理）。 */
    function providerById(items, providerId) {
      if (!Array.isArray(items)) return null
      for (var index = 0; index < items.length; index += 1) {
        if (items[index] !== null && items[index].id === providerId) return items[index]
      }
      return null
    }

    // ── 屏 A：设置页 ──────────────────────────────────────────────────────────

    function paneOf(panes, providerId) {
      var pane = panes[providerId]
      if (pane !== undefined) return pane
      return { phase: 'loading', status: null, accounts: null, connectors: null, message: null }
    }

    function uiOf(ui, providerId) {
      var state = ui[providerId]
      if (state !== undefined) return state
      return { busy: null, notice: null }
    }

    /** 屏 A 的单凭证市场认证块：未认证 / 等待授权 / 已认证（独立存储，无需多账号或区域选择）。 */
    /**
     * 没有 account 域、但有 `login` 动作的 provider 的登录块（豆包）。
     *
     * 与 AccountBlock 的区别：这类库不用宿主的凭据体系，登录态由 provider 自己存进自己的
     * vault，所以没有「账号列表 / 退出登录 / 刷新凭证」这些概念，只有一件事——拉起浏览器、
     * 把 cookie 拿回来。动作是同步阻塞的（最长 5 分钟），没有 loginId 可轮询，因此这里
     * 只表达「正在进行」与「可以开始」两态。
     */
    function ProviderLoginBlock(props) {
      var provider = props.provider
      var status = props.status
      var ui = props.ui
      var busy = ui.busy === 'login'
      var credential = status === null ? null : status.credential
      var source = credential === null || credential === undefined ? '' : textOf(credential.source)
      var hostOwned = source !== 'connector-missing'
      var rows = [
        h(
          Field,
          {
            key: 'state',
            label: '登录方式',
            hint: '该专家库用自己的登录态，不占用宿主凭据；登录结果单独存放，不与其他插件共用。',
          },
          h(Tag, { kind: hostOwned ? 'muted' : 'info' }, '库内浏览器登录'),
        ),
        h(
          Field,
          {
            key: 'login-action',
            label: '操作',
            hint: busy
              ? '浏览器窗口已打开：请在其中完成扫码或授权。完成后本页会自动刷新，不要关闭窗口。'
              : '点击后自动拉起浏览器打开登录页；登录成功后自动保存，最长等待 5 分钟。',
          },
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-provider-login': provider.id,
              disabled: busy,
              'aria-disabled': busy ? 'true' : 'false',
              onClick: function () {
                props.onLogin()
              },
            },
            busy ? '正在等待浏览器登录…' : '打开浏览器登录',
          ),
          busy ? h(Tag, { kind: 'muted' }, '等待中') : null,
        ),
      ]
      if (busy === true) {
        rows.push(
          h(
            'div',
            { key: 'busy', className: 'bz-active' },
            h(
              'p',
              { className: 'bz-note' },
              '正在读取浏览器登录结果：拿到登录态后会自动保存并刷新专家列表。',
            ),
          ),
        )
      }
      return h('div', null, rows)
    }

    function AccountBlock(props) {
      var provider = props.provider
      var status = props.status
      var accounts = props.accounts
      var ui = props.ui
      var accountDeclared = declares(provider.capabilities, 'account') === true
      var loginAction = hasProviderAction(provider, 'login')
      if (accountDeclared !== true && loginAction !== true) {
        return h(
          StateBlock,
          { kind: 'empty', title: '未声明账号能力' },
          h(
            'p',
            { className: 'bz-note' },
            '该 provider 未声明 account 能力：这里不渲染登录入口，调用该域返回 BAZAAR_CAPABILITY_UNDECLARED。',
          ),
        )
      }
      if (accountDeclared !== true) {
        return h(ProviderLoginBlock, {
          provider: provider,
          status: status,
          ui: ui,
          onLogin: props.onLogin,
        })
      }
      if (accounts === null || accounts.phase === 'loading') {
        return h(
          StateBlock,
          { kind: 'loading', title: '正在读取认证状态…' },
          h(Skeleton, { widths: ['w60', 'w40'] }),
        )
      }
      if (accounts.phase === 'error') {
        return h(
          StateBlock,
          { kind: 'error', title: '认证状态读取失败' },
          h('p', { className: 'bz-note' }, accounts.message),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-retry': 'accounts-' + provider.id,
              onClick: function () {
                props.onRetry()
              },
            },
            '重试',
          ),
        )
      }
      var items = Array.isArray(accounts.items) ? accounts.items : []
      var credential = status === null ? null : status.credential
      var credSource =
        credential === null || credential === undefined ? '' : textOf(credential.source)
      var webAuthSupported = credSource === 'token-required' || credSource === 'provider-accounts'
      // 有的库根本不用宿主凭据（豆包把登录态存在自己的 vault 里，注册时也不给
      // credentialRef），注册层因此回 source='connector-missing'。这不是「配错了」，
      // 是「不适用」——把它染成红色「未配置」会让人以为要手动填 token，而实际该走
      // 库自己的登录入口。中性化只影响配色与文案，不改变任何能力判定。
      var hostCredentialNA = credSource === 'connector-missing'
      var configured =
        credential === null || credential === undefined || webAuthSupported || hostCredentialNA
          ? true
          : credential.configured === true
      var login = ui.login
      var rows = []
      if (items.length > 0) {
        var account = items[0]
        var tokenDead = account.expired === true && account.usable === false
        rows.push(
          h(
            Field,
            {
              key: 'logged',
              label: '认证状态',
              hint: '市场访问凭证独立存储在当前 Provider 专属目录，不依赖其他插件。',
            },
            h(Tag, { kind: tokenDead ? 'warn' : 'ok' }, tokenDead ? '凭证已过期' : '已认证'),
            h(Tag, { kind: 'readonly' }, '只读'),
          ),
          h(
            Field,
            { key: 'expiry', label: '凭证有效期' },
            h(
              'span',
              { className: 'bz-val bz-mono' },
              account.expired === true
                ? account.hasRefreshToken === true
                  ? '即将自动续期'
                  : '访问凭证已过期，请重新登录认证'
                : '到期 ' + fmtTime(account.expiresAt),
            ),
          ),
          h(
            Field,
            {
              key: 'logout',
              label: '操作',
              hint: '重新认证将自动覆盖旧凭证；退出登录会二次确认。',
            },
            account.hasRefreshToken === true
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'bz-btn bz-btn--sm',
                    'data-refresh-account': provider.id,
                    disabled: ui.busy === 'refresh',
                    onClick: function () {
                      if (typeof props.onRefresh === 'function') props.onRefresh(account)
                    },
                  },
                  ui.busy === 'refresh' ? '刷新中…' : '刷新凭证',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--danger bz-btn--sm',
                'data-logout': provider.id,
                onClick: function () {
                  props.onLogout(account)
                },
              },
              '退出登录',
            ),
            h(Tag, { kind: 'danger' }, '危险'),
          ),
        )
        return h('div', null, rows)
      }
      rows.push(
        h(
          Field,
          {
            key: 'state',
            label: '认证状态',
            hint: '每个 Provider 仅需完成一次网页授权即可访问在线专家与技能市场（单凭证独立存储）。',
          },
          h(Tag, { kind: 'empty' }, '未认证'),
        ),
      )
      if (login !== undefined && login !== null && login.loginId !== undefined) {
        rows.push(
          h(
            'div',
            { key: 'waiting', className: 'bz-active' },
            h(
              'p',
              { className: 'bz-note' },
              '等待你在浏览器中完成网页授权；loginId ' + login.loginId,
            ),
            login.url === undefined || login.url === null
              ? null
              : h(
                  'p',
                  null,
                  h(
                    'a',
                    {
                      className: 'bz-mono',
                      href: login.url,
                      target: '_blank',
                      rel: 'noreferrer noopener',
                    },
                    login.url,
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
                  'data-login-poll': provider.id,
                  onClick: function () {
                    props.onPoll()
                  },
                },
                '我已完成',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  'data-login-cancel': provider.id,
                  onClick: function () {
                    props.onCancelLogin()
                  },
                },
                '取消',
              ),
            ),
          ),
        )
      } else {
        rows.push(
          h(
            Field,
            {
              key: 'login-action',
              label: '操作',
              hint:
                configured === true
                  ? '点击后自动拉起浏览器完成授权，授权成功即自动保存市场访问凭证。'
                  : '禁用原因：该 provider 的凭据 ' +
                    textOf(credential === null ? '' : credential.name) +
                    ' 尚未配置，登录必然失败，故不开放入口。',
            },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-login': provider.id,
                disabled: configured !== true || ui.busy === 'login',
                'aria-disabled': configured === true ? 'false' : 'true',
                onClick: function () {
                  props.onLogin()
                },
              },
              ui.busy === 'login' ? '正在拉起认证…' : '立即登录认证',
            ),
            configured === true ? null : h(Tag, { kind: 'disabled' }, '禁用：凭据未配置'),
          ),
        )
      }
      return h('div', null, rows)
    }

    function CredentialBlock(props) {
      var provider = props.provider
      var status = props.status
      if (status === null) {
        return h(
          StateBlock,
          { kind: 'loading', title: '正在读取凭据状态…' },
          h(Skeleton, { widths: ['w60'] }),
        )
      }
      var credential = status.credential
      var configured = credential.configured === true
      var webAuthPending = configured !== true && textOf(credential.source) === 'token-required'
      // 与 AccountBlock 同一判据：不用宿主凭据的库回 connector-missing，属「不适用」，
      // 用中性态而不是「未配置」——后者会被读成「你漏填了 token」。
      var hostCredentialNA = textOf(credential.source) === 'connector-missing'
      var errorId = 'cred-' + provider.id + '-err'
      var labelId = 'cred-' + provider.id + '-label'
      var rows = [
        h(
          Field,
          {
            key: 'name',
            label: '凭证引用名',
            hint: '由 providerId 推导（默认 BAZAAR_<ID>_TOKEN），可被 providers.<id>.credentialRef 覆盖。',
          },
          h('code', { className: 'bz-mono' }, credential.name),
          h(Tag, { kind: 'readonly' }, '只读'),
        ),
        h(
          Field,
          { key: 'configured', label: '是否已配置' },
          h(
            Tag,
            {
              kind: configured ? 'ok' : webAuthPending || hostCredentialNA ? 'muted' : 'empty',
            },
            configured
              ? '已配置'
              : webAuthPending
                ? '待网页认证'
                : hostCredentialNA
                  ? '不适用'
                  : '未配置',
          ),
          h(
            'span',
            { className: 'bz-note' },
            hostCredentialNA
              ? '该库不使用宿主凭据：登录态由库自己的登录入口保存。'
              : '模式 ' + textOf(credential.mode) + ' · 来源 ' + textOf(credential.source),
          ),
        ),
      ]
      if (configured === true) {
        rows.push(
          h(
            Field,
            {
              key: 'value',
              label: '值',
              labelId: labelId,
              labelTag: h(Tag, { kind: 'readonly' }, '只读'),
              hint: '值永不回显、不可在此编辑；请到宿主凭据服务中维护。配置里出现内联密钥会被拒绝（BAZAAR_AUTH_INLINE）。',
            },
            h(
              'span',
              {
                role: 'textbox',
                'aria-readonly': 'true',
                'aria-labelledby': labelId,
                className: 'bz-val bz-mono bz-mask',
              },
              textOf(credential.masked) === '' ? '••••••' : credential.masked,
            ),
          ),
        )
      } else if (webAuthPending === true) {
        rows.push(
          h(
            Field,
            {
              key: 'value',
              label: '值',
              labelId: labelId,
              labelTag: h(Tag, { kind: 'readonly' }, '可选'),
              hint: '当前默认使用左侧「账号与登录」的独立网页认证凭证，无需手动填写宿主凭据。',
            },
            h(
              'span',
              {
                role: 'textbox',
                'aria-readonly': 'true',
                'aria-labelledby': labelId,
                className: 'bz-val',
              },
              '使用网页认证凭证（待登录）',
            ),
          ),
        )
      } else {
        rows.push(
          h(
            Field,
            {
              key: 'value',
              label: '值',
              labelId: labelId,
              labelTag: h(Tag, { kind: 'error' }, '出错'),
              invalid: true,
              errorId: errorId,
              hint:
                '错在哪：该 provider 的 ' +
                textOf(credential.name) +
                ' 尚未在宿主凭据服务中写入。怎么改：打开宿主凭据设置，新建名为 ' +
                textOf(credential.name) +
                ' 的条目并粘贴令牌；保存后回到本页。未配置前该库的在线市场与账号相关入口保持禁用（错误码 BAZAAR_AUTH_MISSING）。',
            },
            h(
              'span',
              {
                role: 'textbox',
                'aria-readonly': 'true',
                'aria-invalid': 'true',
                'aria-describedby': errorId,
                className: 'bz-val',
              },
              '未配置凭证',
            ),
          ),
        )
      }
      return h('div', null, rows)
    }

    function CacheBlock(props) {
      var provider = props.provider
      var status = props.status
      if (status === null) {
        return h(
          StateBlock,
          { kind: 'loading', title: '正在统计缓存…' },
          h(Skeleton, { widths: ['w40'] }),
        )
      }
      var cache = status.cache
      var bytes = Number(cache.bytes)
      var hasCache = Number.isFinite(bytes) === true && bytes > 0
      return h(
        'div',
        null,
        h(
          Field,
          {
            label: '占用',
            hint: '目录：' + textOf(cache.dir) + (cache.truncated === true ? '（统计已截断）' : ''),
          },
          h('span', { className: 'bz-val bz-mono' }, fmtBytes(bytes)),
          h(
            'span',
            { className: 'bz-note' },
            '共 ' + String(cache.entries === undefined ? 0 : cache.entries) + ' 个条目',
          ),
        ),
        h(
          Field,
          {
            label: '清理',
            hint:
              hasCache === true
                ? '清理会删除该库的缓存目录，下次取数需重新拉取；需二次确认。'
                : '禁用原因：该 provider 目前没有缓存占用。',
          },
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--danger bz-btn--sm',
              'data-clear-cache': provider.id,
              disabled: hasCache !== true,
              'aria-disabled': hasCache === true ? 'false' : 'true',
              onClick: function () {
                props.onClearCache()
              },
            },
            '清理缓存',
          ),
          h(Tag, { kind: 'danger' }, '危险'),
          hasCache === true ? null : h(Tag, { kind: 'disabled' }, '禁用：当前无缓存'),
        ),
      )
    }

    function ConnectorBlock(props) {
      var provider = props.provider
      var connectors = props.connectors
      // 设置页默认只显示「已连接 + 少量可连接」的五项，搜索/展开才看全量。
      // 343 项一次性铺开会把整页拖成一条长表，用户真正要操作的通常只有已连接几条。
      var queryPair = React.useState('')
      var query = queryPair[0]
      var setQuery = queryPair[1]
      var expandedPair = React.useState(false)
      var expanded = expandedPair[0]
      var setExpanded = expandedPair[1]
      var hostedPair = React.useState(false)
      var showHosted = hostedPair[0]
      var setShowHosted = hostedPair[1]
      if (declares(provider.capabilities, 'connectorMarket') !== true) {
        return h(
          StateBlock,
          { kind: 'empty', title: '未声明连接器能力' },
          h(
            'p',
            { className: 'bz-note' },
            '该 provider 未声明 connectorMarket 能力，本块不渲染连接器列表。',
          ),
        )
      }
      if (connectors === null || connectors.phase === 'loading') {
        return h(
          StateBlock,
          { kind: 'loading', title: '正在读取连接器…' },
          h(Skeleton, { widths: ['w80', 'w60'] }),
        )
      }
      if (connectors.phase === 'error') {
        return h(
          StateBlock,
          { kind: 'error', title: '连接器读取失败' },
          h('p', { className: 'bz-note' }, connectors.message),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-retry': 'connectors-' + provider.id,
              onClick: function () {
                props.onRetry()
              },
            },
            '重试',
          ),
        )
      }
      var items = Array.isArray(connectors.items) ? connectors.items : []
      var inactive = props.disabled === true
      if (items.length === 0) {
        return h(
          StateBlock,
          { kind: 'empty', title: '没有可用连接器' },
          h('p', { className: 'bz-note' }, '该 provider 当前没有返回连接器条目。'),
        )
      }

      function displayOf(item) {
        return textOf(item.displayName) || textOf(item.name) || textOf(item.id)
      }

      function connectedOf(item) {
        var key = textOf(item.stateKey) || textOf(item.state)
        return item.connected === true || key === 'connected' || key === 'session-disabled'
      }

      var needle = textOf(query).trim().toLowerCase()
      var matched =
        needle === ''
          ? items
          : items.filter(function (item) {
              return [displayOf(item), item.id, item.summary, item.category]
                .join(' ')
                .toLowerCase()
                .includes(needle)
            })
      var connectedRows = matched.filter(connectedOf)
      var hostRows = matched.filter(function (item) {
        return connectedOf(item) !== true && item.providerHosted === true
      })
      var actionableRows = matched.filter(function (item) {
        return connectedOf(item) !== true && item.providerHosted !== true
      })
      var orderedRows = connectedRows.concat(actionableRows, hostRows)
      // 「显示云端托管」是切换视图，不是把 22 条追加到 321 条后面：后者在
      // 默认 5 行/展开 50 行的窗口里永远滚不到，按钮看起来就是坏的。
      var scopedRows =
        needle === '' && showHosted === true
          ? hostRows
          : needle === '' && showHosted !== true
            ? orderedRows.filter(function (item) {
                return item.providerHosted !== true
              })
            : orderedRows
      var visibleLimit = expanded === true || needle !== '' || showHosted === true ? 50 : 5
      var visibleItems = scopedRows.slice(0, visibleLimit)
      var expandableCount = connectedRows.length + actionableRows.length
      var connectedCount = items.filter(connectedOf).length
      var hostedCount = items.filter(function (item) {
        return item.providerHosted === true
      }).length
      var actionableCount = items.length - hostedCount - connectedCount
      var rows = visibleItems.map(function (item) {
        var toolCount = Array.isArray(item.tools)
          ? item.tools.length
          : Number(item.tools === undefined ? 0 : item.tools) || 0
        // 状态标签与动作按钮的判定不在这里：`connectorActionPlan()` 是唯一判定点，
        // 本函数只负责把它给的标签与按钮摆成设置页的 `ul > li` 布局。
        // `scope: 'settings'` 让已连接行的危险动作是 `remove`（只删本 provider 的
        // 授权记录），而不是会话面板那边的 `disconnect`（卸挂载 + 删令牌）。
        var plan = connectorActionPlan(item, { scope: 'settings', inactive: inactive, busy: false })
        var built = connectorActionButtons(plan, {
          target: item,
          busy: false,
          rowId: item.id,
          keyOf: function () {
            return itemKey(provider.id, item.id)
          },
          handlers: {
            'connect-connector': props.onConnect,
            'authorize-connector': props.onAuthorize,
            revoke: props.onRevoke,
          },
        })
        var stateTag = connectorStateTag(plan)
        var metaText =
          item.providerHosted === true ? '' : toolCount > 0 ? String(toolCount) + ' 个工具' : ''
        return h(
          'li',
          { key: item.id },
          h(
            'div',
            null,
            h(
              'div',
              { className: 'bz-row' },
              h('span', { className: 'bz-val' }, displayOf(item)),
              metaText === '' ? null : h('span', { className: 'bz-note' }, metaText),
              stateTag,
              inactive === true ? h(Tag, { kind: 'disabled' }, '该 Provider 已禁用') : null,
            ),
            plan.reason === null || item.providerHosted === true
              ? null
              : h('p', { className: 'bz-note' }, plan.reason),
          ),
          h('div', { className: 'bz-workbench-item__side' }, built.nodes),
        )
      })
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'bz-connector-toolbar' },
          h('input', {
            type: 'search',
            className: 'bz-connector-search',
            placeholder: '搜索连接器',
            value: query,
            'data-connector-search': provider.id,
            onChange: function (event) {
              setQuery(event.target.value)
            },
          }),
          h(
            'span',
            { className: 'bz-note' },
            '已连接 ' +
              String(connectedCount) +
              ' · 可操作 ' +
              String(Math.max(0, actionableCount)) +
              ' · 云端 ' +
              String(hostedCount),
          ),
        ),
        h(
          'p',
          { className: 'bz-field-hint' },
          needle === ''
            ? '默认只显示已连接与前 5 项；可用搜索或“查看全部”展开。'
            : '搜索“' + textOf(query) + '”命中 ' + String(matched.length) + ' 项。',
        ),
        visibleItems.length === 0
          ? h(
              StateBlock,
              { kind: 'empty', title: '没有匹配的连接器' },
              h('p', { className: 'bz-note' }, '换个关键词，或展开云端托管条目。'),
            )
          : h('ul', { className: 'bz-list' }, rows),
        h(
          'div',
          { className: 'bz-connector-footer' },
          orderedRows.length > visibleItems.length &&
            expanded !== true &&
            needle === '' &&
            showHosted !== true
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--quiet bz-btn--sm',
                  'data-connector-expand': provider.id,
                  onClick: function () {
                    setExpanded(true)
                  },
                },
                '查看全部 ' + String(expandableCount) + ' 项',
              )
            : null,
          hostedCount > 0 && showHosted !== true && needle === ''
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--quiet bz-btn--sm',
                  'data-connector-hosted': provider.id,
                  onClick: function () {
                    setShowHosted(true)
                  },
                },
                '显示云端托管 ' + String(hostedCount) + ' 项',
              )
            : null,
          expanded === true || showHosted === true
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--quiet bz-btn--sm',
                  'data-connector-collapse': provider.id,
                  onClick: function () {
                    setExpanded(false)
                    setShowHosted(false)
                  },
                },
                '收起',
              )
            : null,
        ),
        h(
          'p',
          { className: 'bz-field-hint' },
          inactive === true
            ? '禁用原因：该 Provider 已在上方全局禁用，重新启用后可操作。'
            : '连接器工作台：连接后挂进本会话；云端托管条目只在豆包客户端内运行，需要本机能力可在技能市场安装对应技能。',
        ),
      )
    }

    function SettingsPane(props) {
      var provider = props.provider
      var pane = props.pane
      var muted = props.muted === true
      var head = h(
        'div',
        { className: 'bz-settings__head bz-settings__head--pane' },
        h('h3', { className: 'bz-title' }, provider.displayName),
      )
      if (pane.phase === 'loading') {
        return h(
          'div',
          {
            className: 'bz-pane',
            role: 'tabpanel',
            id: 'pane-' + provider.id,
            'aria-labelledby': 'tab-' + provider.id,
          },
          head,
          h(
            StateBlock,
            { kind: 'loading', title: '加载中' },
            h(Skeleton, { widths: ['w60', 'w80', 'w40'] }),
            h('p', { className: 'bz-note' }, '只加载当前页签的内容；其他页签的加载状态不受影响。'),
          ),
        )
      }
      if (pane.phase === 'error') {
        return h(
          'div',
          {
            className: 'bz-pane',
            role: 'tabpanel',
            id: 'pane-' + provider.id,
            'aria-labelledby': 'tab-' + provider.id,
          },
          head,
          h(
            StateBlock,
            { kind: 'error', title: provider.displayName + ' 加载失败' },
            h('p', { className: 'bz-note' }, pane.message),
            h(
              'div',
              { className: 'bz-row' },
              h(
                'span',
                { className: 'bz-note' },
                '只有本页签内容报错；页签条仍可切换，其他专家库不受影响，也不隐藏本页签。',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--primary bz-btn--sm',
                  'data-retry-settings': provider.id,
                  onClick: function () {
                    props.onRetry()
                  },
                },
                '重试',
              ),
            ),
          ),
        )
      }
      return h(
        'div',
        {
          className: 'bz-pane',
          role: 'tabpanel',
          id: 'pane-' + provider.id,
          'aria-labelledby': 'tab-' + provider.id,
        },
        head,
        muted === true
          ? h(
              'p',
              { className: 'bz-note bz-note--tight' },
              '该 Provider 已在设置页全局禁用：内容仍可查看，重新启用后恢复。',
            )
          : null,
        h(
          'div',
          {
            className: 'bz-cards bz-cards--settings',
            'data-muted': muted === true ? 'true' : 'false',
          },
          h(
            'article',
            { className: 'bz-card bz-card--account' },
            h(
              'div',
              { className: 'bz-card__head' },
              h('h4', { className: 'bz-card__title' }, '账号与登录'),
            ),
            h(AccountBlock, {
              provider: provider,
              status: pane.status,
              accounts: pane.accounts,
              ui: props.ui,
              onLogin: props.onLogin,
              onPoll: props.onPoll,
              onCancelLogin: props.onCancelLogin,
              onRefresh: props.onRefresh,
              onLogout: props.onLogout,
              onRetry: props.onRetryAccounts,
            }),
          ),
          h(
            'article',
            { className: 'bz-card bz-card--connectors' },
            h(
              'div',
              { className: 'bz-card__head' },
              h('h4', { className: 'bz-card__title' }, '连接器'),
              h(
                Tag,
                { kind: 'muted' },
                String(
                  pane.connectors === null || Array.isArray(pane.connectors.items) !== true
                    ? 0
                    : pane.connectors.items.length,
                ) + ' 项',
              ),
            ),
            h(ConnectorBlock, {
              provider: provider,
              status: pane.status,
              connectors: pane.connectors,
              disabled: muted,
              onAuthorize: props.onAuthorize,
              onConnect: props.onConnect,
              onRevoke: props.onRevoke,
              onRetry: props.onRetryConnectors,
            }),
          ),
        ),
        h(
          'details',
          { className: 'bz-advanced', 'data-advanced-settings': provider.id },
          h('summary', null, '高级设置与诊断'),
          h(
            'div',
            { className: 'bz-advanced__body' },
            h(
              'article',
              { className: 'bz-card' },
              h(
                'div',
                { className: 'bz-card__head' },
                h('h4', { className: 'bz-card__title' }, '宿主凭据'),
                h(
                  Tag,
                  {
                    kind:
                      pane.status === null
                        ? 'muted'
                        : pane.status.credential.configured === true
                          ? 'ok'
                          : textOf(pane.status.credential.source) === 'token-required' ||
                              textOf(pane.status.credential.source) === 'connector-missing'
                            ? 'muted'
                            : 'error',
                  },
                  pane.status === null
                    ? '读取中'
                    : pane.status.credential.configured === true
                      ? '已配置'
                      : textOf(pane.status.credential.source) === 'token-required'
                        ? '待网页认证'
                        : textOf(pane.status.credential.source) === 'connector-missing'
                          ? '不适用'
                          : '未配置',
                ),
              ),
              h(CredentialBlock, { provider: provider, status: pane.status }),
            ),
            h(
              'article',
              { className: 'bz-card' },
              h(
                'div',
                { className: 'bz-card__head' },
                h('h4', { className: 'bz-card__title' }, '本地缓存'),
                h(
                  'span',
                  { className: 'bz-mono bz-note' },
                  pane.status === null
                    ? '统计中'
                    : fmtBytes(pane.status.cache.bytes) +
                        ' · ' +
                        String(
                          pane.status.cache.entries === undefined ? 0 : pane.status.cache.entries,
                        ) +
                        ' 条',
                ),
              ),
              h(CacheBlock, {
                provider: provider,
                status: pane.status,
                onClearCache: props.onClearCache,
              }),
            ),
            h(
              'div',
              { className: 'bz-advanced__actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--quiet bz-btn--sm',
                  'data-replay-settings': provider.id,
                  onClick: function () {
                    props.onRetry()
                  },
                },
                '重新加载本页签',
              ),
            ),
          ),
        ),
      )
    }

