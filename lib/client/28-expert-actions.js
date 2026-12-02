
    /**
     * 专家选择：两屏共用一份实现。
     *
     * 同一个动作此前在两屏各写一遍，回执文案与副作用都已经漂了：
     *   - 提示条一处是「已选择 X：下一条消息生效。」，另一处是「已选用 P · X（下一条
     *     消息生效）」——同一件事两种说法，用户在两屏看到的是两个产品的口吻。
     *   - 一屏选完清三域缓存（专家/技能/连接器都要按新库重取），另一屏不清，只把
     *     整块 tick 加一让面板自己重取。
     *   - 一屏在成功后还额外 setTick，另一屏靠 loadPanel 自己刷新。
     *
     * 判据收敛到这里：选中谁、退出怎么退、失败怎么说、成功后怎么刷新，只写一次。
     * 两屏的差异只有「怎么刷新」——工作台 setTick(+1) 让整块重取，胶囊清域缓存。
     *
     * 退出专家（clearExpert）此前也是两屏各一份：工作台的签名收一个从未被真正使用的
     * `row`（只在 catch 里 `void row` 一次），胶囊不收参数；失败文案同写「操作失败」，
     * 与选择失败的「选择失败」对不上同一个动作。参数与话术现在都只写一次。
     *
     * @param {object} options
     * @param {string} options.sessionId 当前会话 id，直接透传给路由。
     * @param {(key: string|null) => void} options.setBusy 行级忙标记。
     * @param {(text: string, kind?: string) => void} options.showNotice 顶部提示。
     * @param {(row: object) => string} [options.labelOf] 提示条里怎么称呼这家库；
     *   默认只报专家名，胶囊会传「库名 · 专家名」。
     * @param {() => (void|Promise<void>)} options.refresh 成功后的刷新。
     */
    function createExpertActionKit(options) {
      var opts = options === null || options === undefined ? {} : options
      var sessionId = textOf(opts.sessionId)
      // 三个空实现型注入点走 `optional()`，与两个 auth kit 同一个归一函数。
      var setBusy = optional(opts, 'setBusy')
      var showNotice = optional(opts, 'showNotice')
      var refresh = optional(opts, 'refresh')
      // `labelOf` 是这里唯一保留手写判据的注入点：它的缺省值带真实逻辑（取 `row.name`），
      // `optional()` 只能表达「缺省返回一个常量」。要换成 `optional()`，得先把「缺省用
      // 专家名」这个决定上提到调用方，那属于语义改动，不混进注入点归一这一刀。
      var fallbackLabel = function (row) {
        return textOf(row && row.name) || textOf(row && row.displayName) || textOf(row && row.id)
      }
      var labelOf =
        typeof opts.labelOf === 'function'
          ? function (row) {
              var label = textOf(opts.labelOf(row))
              // 装配层可能包一层动态 ref；注入值暂时为空时仍要报专家名，
              // 不能把提示条写成「已选择 undefined」。
              return label === '' ? fallbackLabel(row) : label
            }
          : fallbackLabel

      /**
       * 选中专家。providerId 必须跟着走：同一个专家 id 在两家的库里是两个专家，
       * 只发 expertId 会让服务端按当前活跃集猜，切库后就选错了。
       */
      async function pickExpert(row) {
        setBusy(itemKey(row.providerId, row.id))
        try {
          await postJson(ROUTES.select, {
            sessionId: sessionId,
            expertId: row.id,
            providerId: row.providerId,
          })
          rememberRecent('expert', row)
          showNotice('已选择 ' + labelOf(row) + '：下一条消息生效。')
          await refresh()
        } catch (error) {
          showNotice('选择失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
        }
      }

      /**
       * 退出当前专家，恢复默认助手。
       *
       * 不收 `row`：这里退的是「本会话选中的那个专家」，不是「列表里的这一行」——
       * 旧实现在工作台收了 `row` 却只在 catch 里 `void row` 一次，是个纯摆设参数。
       */
      async function clearExpert() {
        try {
          await postJson(ROUTES.off, { sessionId: sessionId })
          showNotice('已退出当前专家，恢复默认助手。')
          await refresh()
        } catch (error) {
          showNotice('退出失败：' + messageOf(error), 'error')
        }
      }

      return { pickExpert: pickExpert, clearExpert: clearExpert }
    }
