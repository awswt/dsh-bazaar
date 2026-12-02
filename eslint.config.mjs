import js from '@eslint/js'
import tseslint from 'typescript-eslint'

/**
 * 质量门的规则面（TypeScript 标准仓库形态）：
 * - src/** 与 test/** 走 typescript-eslint recommended + 严格零 any / 零 @ts-ignore / eqeqeq；
 * - scripts/** 与 examples/** 走 @eslint/js recommended + no-unused-vars / eqeqeq；
 * - scripts/** 开启 no-console（统一走 forward() / process.stderr.write，零抑制基线）。
 */
const NODE_AND_WEB_GLOBALS = {
  console: 'readonly',
  process: 'readonly',
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setImmediate: 'readonly',
  clearImmediate: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  queueMicrotask: 'readonly',
  structuredClone: 'readonly',
  fetch: 'readonly',
  Response: 'readonly',
  Request: 'readonly',
  Headers: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  CustomEvent: 'readonly',
  Event: 'readonly',
  EventTarget: 'readonly',
  DOMParser: 'readonly',
  Node: 'readonly',
  Element: 'readonly',
  HTMLElement: 'readonly',
  document: 'readonly',
  window: 'readonly',
  navigator: 'readonly',
  location: 'readonly',
  localStorage: 'readonly',
  requestAnimationFrame: 'readonly',
  getComputedStyle: 'readonly',
  globalThis: 'readonly',
}

export default [
  {
    ignores: [
      'node_modules/**',
      'openspec/**',
      '.agents/**',
      '.worktree/**',
      'docs/**',
      'dist/**',
      'release/**',
      'coverage/**',
      'eslint.config.mjs',
    ],
  },
  {
    files: ['scripts/**/*.mjs', 'examples/**/*.mjs'],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: NODE_AND_WEB_GLOBALS,
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': 'error',
      eqeqeq: 'error',
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    rules: {
      'no-console': 'error',
    },
  },
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: ['src/**/*.ts', 'test/**/*.ts'],
  })),
  {
    files: ['src/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
    },
    rules: {
      eqeqeq: 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
]
