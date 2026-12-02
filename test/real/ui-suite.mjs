// 真机两屏 UI 套件（开发测试用，不发布）。
//
// 覆盖 F120 / F121 / F95：DSH 主窗口加载、三胶囊存在、逐个首次点击弹层在视口内、
// Esc 可关、完整面板可开、控制台无 error。设置页与会话面板（F122/F123）在页面
// 没有打开对应区域时不做伪造断言，返回 SKIP 让审计报告如实记录。

import path from 'node:path'

function rectExpression(selector) {
  return (
    '(() => { const el = document.querySelector(' +
    JSON.stringify(selector) +
    '); if (el === null) return null; const r = el.getBoundingClientRect();' +
    ' return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height,' +
    ' viewportW: window.innerWidth, viewportH: window.innerHeight,' +
    ' visible: getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none" } })()'
  )
}

function inViewport(rect) {
  return (
    rect !== null &&
    rect.visible === true &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.top >= -1 &&
    rect.left >= -1 &&
    rect.bottom <= rect.viewportH + 1 &&
    rect.right <= rect.viewportW + 1
  )
}

export async function runUiSuite({ cdp, shotsDir }) {
  const checks = []
  const features = {}
  const add = (feature, name, ok, detail) => {
    checks.push({ feature, name, ok, detail })
    if (feature !== null) {
      if (features[feature] === undefined) features[feature] = { ok: true, evidence: [] }
      if (!ok) features[feature].ok = false
      features[feature].evidence.push(
        (ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' — ' + detail),
      )
    }
  }

  const meta = await cdp.evaluate(
    '({ title: document.title, url: location.href, ready: document.readyState, hasPills: document.querySelectorAll(".bz-pill-btn").length, hasSettings: !!document.querySelector(".bz-settings"), bodyText: document.body.innerText.slice(0, 400) })',
  )
  add(
    'F120',
    'DSH 主窗口加载',
    meta.ready === 'complete' && meta.hasPills >= 3,
    JSON.stringify(meta),
  )
  if (!(meta.hasPills >= 3)) {
    return { ok: false, checks, features, meta, consoleErrors: cdp.consoleErrors }
  }

  const pills = await cdp.evaluate(
    'Array.from(document.querySelectorAll(".bz-pill-btn")).map((el) => ({ kind: el.getAttribute("data-kind"), label: el.getAttribute("aria-label"), expanded: el.getAttribute("aria-expanded") }))',
  )
  const kinds = ['expert', 'skill', 'connector']
  const missing = kinds.filter((kind) => !pills.some((pill) => pill.kind === kind))
  add(
    'F121',
    '三胶囊齐全',
    missing.length === 0,
    '实际：' + JSON.stringify(pills) + (missing.length === 0 ? '' : '；缺：' + missing.join(', ')),
  )

  for (const kind of kinds) {
    let opened = false
    try {
      await cdp.click('[data-kind="' + kind + '"]')
      opened = await cdp.waitFor(
        '!!document.querySelector(".bz-popover-portal, .bz-popover-wrap")',
        8000,
      )
      if (!opened) {
        add('F95', kind + ' 弹层打开', false, '8s 内没有出现 .bz-popover-portal/.bz-popover-wrap')
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
      const rect = await cdp.evaluate(rectExpression('.bz-popover-portal, .bz-popover-wrap'))
      const ok = inViewport(rect)
      add('F95', kind + ' 弹层在视口内', ok, JSON.stringify(rect))
      const shot = await cdp.screenshot(path.join(shotsDir, 'popover-' + kind + '.png'))
      add('F95', kind + ' 截图', true, shot)
      await cdp.pressEscape()
      const closed = await cdp.waitFor(
        '!document.querySelector(".bz-popover-portal, .bz-popover-wrap")',
        5000,
      )
      add('F95', kind + ' 弹层 Esc 关闭', closed, closed ? '' : 'Esc 后弹层仍在')
    } catch (error) {
      add('F95', kind + ' 弹层检查', false, String(error?.message ?? error))
    } finally {
      if (opened) {
        // 下一轮点击前确保上一轮已关；Esc 失败时再点一次当前胶囊兜底。
        const still = await cdp.evaluate(
          '!!document.querySelector(".bz-popover-portal, .bz-popover-wrap")',
        )
        if (still === true) await cdp.click('[data-kind="' + kind + '"]').catch(() => {})
      }
    }
  }

  try {
    await cdp.click('[aria-label="打开能力集市完整面板"]')
    const modalOpen = await cdp.waitFor('!!document.querySelector(".bz-modal")', 8000)
    add('F95', '完整面板打开', modalOpen, modalOpen ? '' : '8s 内没有出现 .bz-modal')
    if (modalOpen) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      const rect = await cdp.evaluate(rectExpression('.bz-modal'))
      add('F95', '完整面板在视口内', inViewport(rect), JSON.stringify(rect))
      const shot = await cdp.screenshot(path.join(shotsDir, 'full-panel.png'))
      add('F95', '完整面板截图', true, shot)
      await cdp.pressEscape()
      const closed = await cdp.waitFor('!document.querySelector(".bz-modal")', 5000)
      add('F95', '完整面板 Esc 关闭', closed, closed ? '' : 'Esc 后面板仍在')
    }
  } catch (error) {
    add('F95', '完整面板检查', false, String(error?.message ?? error))
  }

  // 设置页只在用户打开设置时挂载；没有 .bz-settings 就如实 SKIP，不伪造。
  if (meta.hasSettings === true) {
    const tabs = await cdp.evaluate(
      'Array.from(document.querySelectorAll(".bz-tab")).map((el) => el.textContent.trim())',
    )
    add('F122', '设置页 provider tabs', tabs.length >= 1, JSON.stringify(tabs))
    const blocks = await cdp.evaluate(
      '({ title: !!document.querySelector(".bz-title"), banner: !!document.querySelector(".bz-banner"), switch: !!document.querySelector(".bz-switch-pill") })',
    )
    add(
      'F122',
      '设置页四块骨架',
      blocks.title === true && blocks.banner === true,
      JSON.stringify(blocks),
    )
  } else {
    features.F122 = { ok: false, skip: true, evidence: ['SKIP 设置页未打开，未做伪断言'] }
  }

  // 会话面板同理：没有 .bz-panel 就 SKIP。
  const panel = await cdp.evaluate('!!document.querySelector(".bz-panel")')
  if (panel === true) {
    features.F123 = { ok: true, evidence: ['PASS 会话面板已挂载'] }
  } else {
    features.F123 = { ok: false, skip: true, evidence: ['SKIP 会话面板未打开，未做伪断言'] }
  }

  const consoleErrors = cdp.consoleErrors
  // 宿主自身的 `/api/changes.summary` 在本机会 404（与插件无关）；把它从「插件 error」
  // 里剔除，但原始条目仍原样写进报告，避免为了全绿而掩盖宿主问题。
  const hostNetworkErrors = consoleErrors.filter(
    (entry) => entry.source === 'network' && !/dsh-bazaar|bazaar/i.test(String(entry.url ?? '')),
  )
  const pluginErrors = consoleErrors.filter(
    (entry) => entry.source !== 'network' || /dsh-bazaar|bazaar/i.test(String(entry.url ?? '')),
  )
  add(
    'F120',
    '插件相关 console error 为 0',
    pluginErrors.length === 0,
    pluginErrors.length === 0
      ? '插件 error 0；宿主无关 404 已单列：' + JSON.stringify(hostNetworkErrors)
      : JSON.stringify(pluginErrors),
  )
  const ok = checks.every((check) => check.ok)
  return { ok, checks, features, meta, consoleErrors, hostNetworkErrors, pluginErrors }
}
