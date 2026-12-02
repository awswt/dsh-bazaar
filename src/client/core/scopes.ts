/**
 * 定时器作用域、顶栏提示条生命周期与搜索框输入防抖。
 */
import { textOf } from './format.ts'

export interface TimerScope {
  prefix: string
  key: (suffix: unknown) => string
  start: (suffix: unknown, fn: () => void, ms: number) => string
  stop: (suffix: unknown) => void
  stopAll: () => void
  markDriven: (loginId: unknown, suffix: unknown) => void
  releaseDriven: (loginId: unknown) => void
  isDriven: (loginId: unknown) => boolean
}

export interface NoticePayload {
  text: string
  kind: string
}

export interface NoticeScope {
  show: (text: string, kindOfNotice?: string) => NoticePayload
  clear: () => void
}

export interface DebounceScope {
  schedule: (fn: () => void) => ReturnType<typeof setTimeout>
  cancel: () => void
}

function unrefTimer(timer: unknown): void {
  if (timer !== null && typeof timer === 'object' && 'unref' in timer) {
    const fn = (timer as { unref?: unknown }).unref
    if (typeof fn === 'function') fn.call(timer)
  }
}

const timers: Record<string, ReturnType<typeof setInterval>> = Object.create(null) as Record<
  string,
  ReturnType<typeof setInterval>
>
const drivenLogins: Record<string, string> = Object.create(null) as Record<string, string>

export function stopTimer(key: string): void {
  const existing = timers[key]
  if (existing === undefined) return
  try {
    clearInterval(existing)
  } catch {
    // ignore
  }
  delete timers[key]
}

export function startInterval(
  key: string,
  fn: () => void,
  ms: number,
): ReturnType<typeof setInterval> {
  stopTimer(key)
  const timer = setInterval(fn, ms)
  unrefTimer(timer)
  timers[key] = timer
  return timer
}

export function markDriven(loginId: unknown, timerKey: unknown): void {
  const key = textOf(loginId)
  if (key === '') return
  drivenLogins[key] = textOf(timerKey)
}

export function releaseDriven(loginId: unknown): void {
  const key = textOf(loginId)
  if (key !== '') delete drivenLogins[key]
}

export function isDriven(loginId: unknown): boolean {
  const key = textOf(loginId)
  if (key === '') return false
  const timerKey = drivenLogins[key]
  return timerKey !== undefined && timers[timerKey] !== undefined
}

export function stopTimersByPrefix(prefix: string): void {
  const keys = Object.keys(timers)
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]
    if (key !== undefined && key.indexOf(prefix) === 0) stopTimer(key)
  }
}

export function openTimerScope(prefix: unknown): TimerScope {
  const scope = textOf(prefix)
  function keyOf(suffix: unknown): string {
    return scope + textOf(suffix)
  }
  return {
    prefix: scope,
    key: keyOf,
    start(suffix, fn, ms) {
      const key = keyOf(suffix)
      startInterval(key, fn, ms)
      return key
    },
    stop(suffix) {
      stopTimer(keyOf(suffix))
    },
    stopAll() {
      stopTimersByPrefix(scope)
    },
    markDriven(loginId, suffix) {
      markDriven(loginId, keyOf(suffix))
    },
    releaseDriven,
    isDriven,
  }
}

export function openNoticeScope(
  setNotice: (payload: NoticePayload | null) => void,
  ms?: number,
): NoticeScope {
  const stay = typeof ms === 'number' && ms > 0 ? ms : 3500
  let timer: ReturnType<typeof setTimeout> | null = null
  function clear(): void {
    if (timer === null) return
    clearTimeout(timer)
    timer = null
  }
  function show(text: string, kindOfNotice?: string): NoticePayload {
    clear()
    const payload: NoticePayload = {
      text,
      kind: kindOfNotice === undefined ? 'ok' : kindOfNotice,
    }
    setNotice(payload)
    timer = setTimeout(() => {
      timer = null
      setNotice(null)
    }, stay)
    unrefTimer(timer)
    return payload
  }
  return { show, clear }
}

export function openDebounce(ms?: number): DebounceScope {
  const delay = typeof ms === 'number' && ms > 0 ? ms : 350
  let timer: ReturnType<typeof setTimeout> | null = null
  function cancel(): void {
    if (timer === null) return
    clearTimeout(timer)
    timer = null
  }
  function schedule(fn: () => void): ReturnType<typeof setTimeout> {
    cancel()
    timer = setTimeout(() => {
      timer = null
      fn()
    }, delay)
    unrefTimer(timer)
    return timer
  }
  return { schedule, cancel }
}
