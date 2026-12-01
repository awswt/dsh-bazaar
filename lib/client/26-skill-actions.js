
    /**
     * 技能安装 / 卸载：两屏共用一份实现。
     *
     * 这两个动作此前在两屏各写一遍，结果**已经漂了**：
     *   - 工作台无论 force 与否都说「已安装技能」，胶囊会说「已重装」——同一个
     *     重装操作在两处给用户两种说法。
     *   - 卸载成功的提示，工作台报的是真正被删的 `slug`，胶囊报的是市场条目 id
     *     `row.id`；包轴条目两者不同，用户按提示去找目录会找错。
     *
     * 判据收敛到这里：谁被删、算不算重装、失败也要刷新（已安装标记由服务端
     * `listInstalledSkills` 决定，本地猜不出来），只写一次。两屏的差异只有「成功后
     * 怎么刷新」——工作台 `setTick(+1)` 让整块重取，胶囊按域重拉。
     *
     * @param {object} options
     * @param {string} options.sessionId 当前会话 id，直接透传给路由。
     * @param {(key: string|null) => void} options.setBusy 行级忙标记。
     * @param {(text: string, kind?: string) => void} options.showNotice 顶部提示。
     * @param {() => (void|Promise<void>)} options.refresh 成功后与失败后的刷新。
     * @param {(next: object) => void} options.setConfirm 打开二次确认框。
     */
    function createSkillActionKit(options) {
      var opts = options === null || options === undefined ? {} : options
      var sessionId = textOf(opts.sessionId)
      // 四个注入点统一走 `20-utils.js` 的 `optional()`。手写 typeof 三元的代价不是行数，
      // 是漏一处的后果不对称：漏了 `refresh` 归一，调用方拿到的是 `undefined`，
      // 一次 `await refresh()` 就是 TypeError，而正确形态是「没注入就不刷新」。
      var setBusy = optional(opts, 'setBusy')
      var showNotice = optional(opts, 'showNotice')
      var refresh = optional(opts, 'refresh')
      var setConfirm = optional(opts, 'setConfirm')

      /**
       * 技能落盘在 `<projectRoot>/.dsh/skills/<slug>/`，卸载必须按 slug 定位目录。
       * `row.slug` 来自 `listInstalledSkills`，`row.id` 是市场条目 id——多数情况两者
       * 相同，但包轴条目 id 是 packageId，所以优先 slug。安装同理：`installId` 优先。
       */
      function skillIdOf(row) {
        return textOf(row.installId) || textOf(row.id)
      }

      function slugOf(row) {
        return textOf(row.slug) || textOf(row.id)
      }

      async function installSkill(row, force) {
        var reinstall = force === true
        setBusy(itemKey(row.providerId, row.id))
        try {
          await postJson(ROUTES.skillInstall, {
            sessionId: sessionId,
            providerId: row.providerId,
            skillId: skillIdOf(row),
            force: reinstall,
          })
          rememberRecent('skill', row)
          showNotice((reinstall ? '已重装' : '已安装') + '技能 ' + row.id + '。')
        } catch (error) {
          showNotice('安装失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
          // 失败也要刷新：服务端可能已经落了一半（例如解压成功但登记失败），
          // 界面不能停留在「未安装」的旧快照上。
          await refresh()
        }
      }

      async function uninstallSkill(row) {
        var slug = slugOf(row)
        setBusy(itemKey(row.providerId, row.id))
        try {
          await postJson(ROUTES.skillUninstall, {
            sessionId: sessionId,
            providerId: row.providerId,
            slug: slug,
          })
          showNotice('已卸载技能 ' + slug + '。')
        } catch (error) {
          showNotice('卸载失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
          await refresh()
        }
      }

      return {
        installSkill: installSkill,
        uninstallSkill: uninstallSkill,
        /**
         * 卸载会删掉磁盘上的 `.dsh/skills/<slug>/`，不可撤销，所以先过确认框。
         * 这里只组装请求，真正执行在 `run` 里——用户点「取消」时一个字节都不动。
         *
         * 两屏原先各抄一份（连注释都一样），唯一的差别本该只有「谁来渲染确认框」，
         * 抄两份只会让文案与 `action` 标识各自漂。所以连「目录用 slug 而不是 id」
         * 这条判据也收在这里，与 `uninstallSkill()` 共用同一个 `slugOf()`。
         */
        requestUninstallSkill: function (row) {
          var slug = slugOf(row)
          setConfirm({
            title: '卸载技能',
            body: '将从本机删除技能目录 .dsh/skills/' + slug + '/，需要时须重新安装。',
            confirmLabel: '卸载',
            action: 'uninstall-skill',
            run: function () {
              return uninstallSkill(row)
            },
          })
        },
      }
    }
