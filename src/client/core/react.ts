/**
 * React 与可选 react-dom Portal 的宿主适配封装。
 *
 * 纪律：
 * - react 与 react-dom 在 esbuild 打包时均标为 external，绝不打入产物；
 * - 宿主缺少 react-dom 时 createPortal 降级为 null（组件就地渲染，不崩溃）；
 * - 保持以 `React.use*` 命名调用所有 Hook，便于静态守卫与代码审阅。
 */
import ReactNamespace from 'react'

declare function require(id: string): unknown

export type CreatePortalFn = (
  children: ReactNamespace.ReactNode,
  container: Element | DocumentFragment,
  key?: string | null,
) => ReactNamespace.ReactPortal

let resolvedCreatePortal: CreatePortalFn | null = null
try {
  const reactDom = require('react-dom') as { createPortal?: CreatePortalFn } | null | undefined
  resolvedCreatePortal =
    reactDom !== null && reactDom !== undefined && typeof reactDom.createPortal === 'function'
      ? reactDom.createPortal
      : null
} catch {
  resolvedCreatePortal = null
}

export const React = ReactNamespace
export const h = ReactNamespace.createElement
export const createPortal = resolvedCreatePortal
