import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * React Hook 规则静态守卫：任何条件 return 都不能站在 hook 前面。
 * 直接扫描 `src/client/**` 下的全部模块化 TypeScript 源码，避免因打包变形漏检。
 */

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const clientRoot = path.join(root, 'src', 'client')

function collectClientSources(dir: string, out: Array<{ rel: string; source: string }> = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) collectClientSources(full, out)
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      const rel = path.relative(root, full).split(path.sep).join('/')
      out.push({ rel, source: readFileSync(full, 'utf8') })
    }
  }
  return out
}

const clientFiles = collectClientSources(clientRoot)
const allClientSource = clientFiles.map((file) => file.source).join('\n')

const HOOK_PATTERN =
  /React\.use(State|Effect|Callback|Memo|Ref|Reducer|LayoutEffect|Context|Transition|DeferredValue|Id|ImperativeHandle|SyncExternalStore)\(/

interface FunctionBody {
  file: string
  name: string
  from: number
  lines: string[]
}

/** 把文件顶层 `function Name(` / `export function Name(` 切出来（不含函数体内缩进嵌套函数）。 */
function functionBodies(source: string, file = '<inline>'): FunctionBody[] {
  const lines = source.split('\n')
  const starts: Array<{ name: string; line: number }> = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = (lines[index] ?? '').match(/^(?:export\s+)?function ([A-Za-z0-9_]+)\s*\(/)
    if (match !== null && match[1] !== undefined) starts.push({ name: match[1], line: index })
  }
  const bodies: FunctionBody[] = []
  for (let index = 0; index < starts.length; index += 1) {
    const current = starts[index]!
    const from = current.line
    const to = index + 1 < starts.length ? starts[index + 1]!.line : lines.length
    bodies.push({ file, name: current.name, from, lines: lines.slice(from, to) })
  }
  return bodies
}

function allFunctionBodies(): FunctionBody[] {
  return clientFiles.flatMap((item) => functionBodies(item.source, item.rel))
}

/**
 * 扫「函数体第一层」的 return，以及它们之后出现的 hook 调用。
 * 先越过参数列表（含可能多行且带 `{}` 的 TypeScript 参数类型标注），从函数体起始 `{` 计 depth=1。
 */
function auditBody(lines: string[]): {
  earlyReturnLine: number | null
  hooksAfterReturn: number[]
} {
  let started = false
  let parenDepth = 0
  let depth = 0
  let earlyReturnLine: number | null = null
  const hooksAfterReturn: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    const atBodyLevel = started && depth === 1
    if (atBodyLevel && index > 0) {
      const isReturn =
        /^return\b/.test(trimmed) ||
        /^if\s*\(.*\)\s*return\b/.test(trimmed) ||
        /^if\s*\(.*\)\s*\{\s*return\b/.test(trimmed)
      if (isReturn && earlyReturnLine === null) earlyReturnLine = index + 1
      if (earlyReturnLine !== null && HOOK_PATTERN.test(line)) hooksAfterReturn.push(index + 1)
    }
    for (const character of line) {
      if (!started) {
        if (character === '(') parenDepth += 1
        else if (character === ')') parenDepth = Math.max(0, parenDepth - 1)
        else if (character === '{' && parenDepth === 0) {
          started = true
          depth = 1
        }
        continue
      }
      if (character === '{') depth += 1
      else if (character === '}') depth -= 1
    }
  }
  return { earlyReturnLine, hooksAfterReturn }
}

test('没有组件把 hook 写在条件 return 之后（含反向控制）', () => {
  const planted = [
    'function Bad(props) {',
    '  if (props.open !== true) return null',
    '  const pair = React.useState(0)',
    '  return null',
    '}',
  ]
  const plantedAudit = auditBody(planted)
  assert.equal(plantedAudit.earlyReturnLine, 2)
  assert.deepEqual(plantedAudit.hooksAfterReturn, [3], '反向控制：return 后的 hook 必须被点名')

  const healthy = [
    'function Good(props) {',
    '  const pair = React.useState(0)',
    '  if (props.open !== true) return null',
    '  return null',
    '}',
  ]
  assert.deepEqual(auditBody(healthy).hooksAfterReturn, [])

  const offenders: string[] = []
  const bodies = allFunctionBodies()
  assert.equal(bodies.length > 30, true, '函数切分自身要能切出足够多的函数')
  for (const body of bodies) {
    const { earlyReturnLine, hooksAfterReturn } = auditBody(body.lines)
    if (hooksAfterReturn.length > 0 && earlyReturnLine !== null) {
      offenders.push(
        `${body.file}#${body.name}: return at line ${earlyReturnLine + body.from}, hooks after it at ${hooksAfterReturn
          .map((line) => line + body.from)
          .join(', ')}`,
      )
    }
  }
  assert.deepEqual(
    offenders,
    [],
    '有条件 return 挡在 hook 前面；后果是整个 entry 被退栈而不是只坏一个面板：\n' +
      offenders.join('\n'),
  )
})

test('面板与弹窗的关闭态早退都排在最后一个 hook 之后', () => {
  const bodies = allFunctionBodies()
  for (const name of ['SessionPanel', 'PickerDialog']) {
    const body = bodies.find((item) => item.name === name)
    assert.ok(body !== undefined, `${name} must exist in src/client/`)
    const { earlyReturnLine, hooksAfterReturn } = auditBody(body.lines)
    assert.notEqual(
      earlyReturnLine,
      null,
      `${name} is expected to keep a closed-state early return`,
    )
    assert.deepEqual(
      hooksAfterReturn,
      [],
      `${name}: the early return must come after the last hook`,
    )
    const lastHook = Math.max(
      ...body.lines.map((line, index) => (HOOK_PATTERN.test(line) ? index : -1)),
    )
    const returnIndex = body.lines.findIndex((_line, index) => index + 1 === earlyReturnLine)
    assert.ok(returnIndex > lastHook, `${name}: 早退必须晚于最后一个 hook`)
  }
  const dialog = bodies.find((item) => item.name === 'PickerDialog')
  assert.ok(dialog !== undefined)
  assert.match(dialog.lines.join('\n'), /if \(props\.open !== true\) return null/)
})

test('弹窗包在自家边界里，pill 画在边界之外（含反向控制）', () => {
  function pillOutsideBoundary(text: string): boolean {
    const boundaryAt = text.indexOf('DialogBoundary')
    const pillAt = text.indexOf("className: 'bz-pill'")
    if (boundaryAt < 0 || pillAt < 0) return false
    return pillAt < boundaryAt
  }

  const planted = "h(DialogBoundary, null, h('button', { className: 'bz-pill' }, '集市'))"
  assert.equal(pillOutsideBoundary(planted), false)

  const composer = allFunctionBodies().find((body) => body.name === 'ComposerEntry')
  assert.ok(composer !== undefined, 'ComposerEntry must exist in src/client/')
  const source = composer.lines.join('\n')
  assert.match(source, /h\(\s*DialogBoundary,\s*null,\s*h\(PickerDialog,\s*\{/)
  assert.match(source, /open === true\s*\?\s*h\(\s*DialogBoundary/)
  assert.match(source, /:\s*null,/)
  assert.equal(pillOutsideBoundary(source), true, 'pill 必须在边界之外渲染')
})

test('崩溃边界接住自己：拿掉 getDerivedStateFromError 就必须判违规（含反向控制）', () => {
  function auditBoundary(text: string) {
    return {
      derived: /getDerivedStateFromError/.test(text),
      didCatch: /componentDidCatch/.test(text),
      failedNull: /state\.failed === true\) return null/.test(text),
      childrenFallback: /this\.props\.children === undefined \? null : this\.props\.children/.test(
        text,
      ),
    }
  }

  const planted = 'Boundary.prototype.componentDidCatch = function (e) {}'
  assert.equal(auditBoundary(planted).derived, false)

  const audit = auditBoundary(allClientSource)
  assert.deepEqual(audit, {
    derived: true,
    didCatch: true,
    failedNull: true,
    childrenFallback: true,
  })
  const composer = allFunctionBodies().find((body) => body.name === 'ComposerEntry')
  assert.ok(composer !== undefined)
  const source = composer.lines.join('\n')
  assert.equal(source.indexOf("className: 'bz-pill'") < source.indexOf('DialogBoundary'), true)
})
