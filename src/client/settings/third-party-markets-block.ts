/**
 * 设置页「内置第三方市场」配置区块（技能 / 专家 / 连接器）。
 */
import type { ChangeEvent, KeyboardEvent, ReactElement } from 'react'
import { ROUTES } from '../core/constants.ts'
import { textOf } from '../core/format.ts'
import { getJson, messageOf, postJson, queryOf } from '../core/http.ts'
import { React, h } from '../core/react.ts'
import { Tag } from '../components/primitives.ts'

type MarketKind = 'skill' | 'expert' | 'connector'

interface MarketSourceRow {
  id: string
  kind: MarketKind
  name: string
  url: string
  builtin: boolean
  enabled: boolean
  demo?: boolean
  note?: string
  itemCount?: number
  status?: string
  error?: string
}

interface MarketsState {
  skill: MarketSourceRow[]
  expert: MarketSourceRow[]
  connector: MarketSourceRow[]
}

export interface ThirdPartyMarketsBlockProps {
  onNotice?: (text: string, kind?: string) => void
}

const KIND_TABS: ReadonlyArray<{ id: MarketKind; label: string; desc: string }> = [
  {
    id: 'skill',
    label: '技能市场',
    desc: '管理第三方技能市场目录与索引源；在对话栏点击「技能 → 技能市场」时实时查询。',
  },
  {
    id: 'expert',
    label: '专家市场',
    desc: '预留第三方专家市场地址配置（Demo 说明），暂不执行远端拉取。',
  },
  {
    id: 'connector',
    label: '连接器市场',
    desc: '预留第三方连接器市场地址配置（Demo 说明），暂不执行远端拉取。',
  },
]

const EMPTY_MARKETS: MarketsState = { skill: [], expert: [], connector: [] }

function parseMarkets(raw: unknown): MarketsState {
  if (raw === null || raw === undefined || typeof raw !== 'object') return EMPTY_MARKETS
  const rec = raw as Record<string, unknown>
  return {
    skill: Array.isArray(rec.skill) ? (rec.skill as MarketSourceRow[]) : [],
    expert: Array.isArray(rec.expert) ? (rec.expert as MarketSourceRow[]) : [],
    connector: Array.isArray(rec.connector) ? (rec.connector as MarketSourceRow[]) : [],
  }
}

export function ThirdPartyMarketsBlock(props: ThirdPartyMarketsBlockProps): ReactElement {
  const [kind, setKind] = React.useState<MarketKind>('skill')
  const [markets, setMarkets] = React.useState<MarketsState>(EMPTY_MARKETS)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [urlInput, setUrlInput] = React.useState('')
  const [errorText, setErrorText] = React.useState<string | null>(null)

  const loadMarkets = React.useCallback(async (refresh = false) => {
    setLoading(true)
    setErrorText(null)
    try {
      const body = await getJson(
        ROUTES.thirdPartyMarkets + (refresh ? queryOf({ refresh: '1' }) : ''),
      )
      setMarkets(parseMarkets(body.markets))
    } catch (error) {
      setErrorText(messageOf(error))
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void loadMarkets(false)
  }, [loadMarkets])

  const activeTab = KIND_TABS.find((t) => t.id === kind) ?? KIND_TABS[0]!
  const rows = markets[kind]

  const handleRefresh = async (): Promise<void> => {
    setBusy(true)
    setErrorText(null)
    try {
      const body = await postJson(ROUTES.thirdPartyMarkets, { action: 'refresh', kind })
      setMarkets(parseMarkets(body.markets))
      props.onNotice?.('已刷新市场索引。', 'ok')
    } catch (error) {
      const msg = messageOf(error)
      setErrorText(msg)
      props.onNotice?.(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleToggle = async (row: MarketSourceRow): Promise<void> => {
    setBusy(true)
    setErrorText(null)
    try {
      const body = await postJson(ROUTES.thirdPartyMarkets, {
        action: 'toggle',
        kind: row.kind,
        id: row.id,
        enabled: row.enabled !== true,
      })
      setMarkets(parseMarkets(body.markets))
      props.onNotice?.(
        row.enabled === true
          ? '已停用市场源「' + row.name + '」。'
          : '已启用市场源「' + row.name + '」。',
        'ok',
      )
    } catch (error) {
      const msg = messageOf(error)
      setErrorText(msg)
      props.onNotice?.(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleRemove = async (row: MarketSourceRow): Promise<void> => {
    setBusy(true)
    setErrorText(null)
    try {
      const body = await postJson(ROUTES.thirdPartyMarkets, {
        action: 'remove',
        kind: row.kind,
        id: row.id,
      })
      setMarkets(parseMarkets(body.markets))
      props.onNotice?.('已移除市场源「' + row.name + '」。', 'ok')
    } catch (error) {
      const msg = messageOf(error)
      setErrorText(msg)
      props.onNotice?.(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleAdd = async (): Promise<void> => {
    const trimmed = urlInput.trim()
    if (trimmed === '') return
    setBusy(true)
    setErrorText(null)
    try {
      const body = await postJson(ROUTES.thirdPartyMarkets, {
        action: 'add',
        kind,
        url: trimmed,
      })
      setMarkets(parseMarkets(body.markets))
      setUrlInput('')
      props.onNotice?.('已添加市场源。', 'ok')
    } catch (error) {
      const msg = messageOf(error)
      setErrorText(msg)
      props.onNotice?.(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  return h(
    'section',
    { className: 'bz-tpm', 'aria-label': '内置第三方市场' },
    h(
      'div',
      { className: 'bz-tpm__head' },
      h(
        'div',
        null,
        h('h3', { className: 'bz-tpm__title' }, '内置第三方市场'),
        h('p', { className: 'bz-tpm__sub' }, activeTab.desc),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'bz-btn bz-btn--sm',
          disabled: busy === true || loading === true,
          onClick: () => {
            void handleRefresh()
          },
        },
        busy === true ? '刷新中…' : '刷新',
      ),
    ),
    h(
      'div',
      { className: 'bz-tpm__seg', role: 'group', 'aria-label': '第三方市场类型' },
      KIND_TABS.map((item) =>
        h(
          'button',
          {
            key: item.id,
            type: 'button',
            'aria-pressed': kind === item.id ? 'true' : 'false',
            'data-active': kind === item.id ? 'true' : 'false',
            className: 'bz-tpm__seg-btn',
            onClick: () => {
              setKind(item.id)
              setErrorText(null)
            },
          },
          item.label,
        ),
      ),
    ),
    h(
      'div',
      { className: 'bz-tpm__list', role: 'list' },
      loading === true && rows.length === 0
        ? h('div', { className: 'bz-tpm__empty' }, '正在读取市场源…')
        : rows.length === 0
          ? h('div', { className: 'bz-tpm__empty' }, '当前分类下还没有配置第三方市场源。')
          : rows.map((row) =>
              h(
                'div',
                { key: row.id, className: 'bz-tpm__row', role: 'listitem' },
                h(
                  'div',
                  { className: 'bz-tpm__row-main' },
                  h(
                    'div',
                    { className: 'bz-tpm__row-top' },
                    h('span', { className: 'bz-tpm__name' }, row.name),
                    row.builtin === true ? h(Tag, { kind: 'muted' }, '内置') : null,
                    row.demo === true
                      ? h('span', { className: 'bz-tpm__meta' }, 'Demo 预留')
                      : h(
                          'span',
                          { className: 'bz-tpm__count' },
                          String(typeof row.itemCount === 'number' ? row.itemCount : 0) + ' 项',
                        ),
                    textOf(row.error) !== ''
                      ? h('span', { className: 'bz-tpm__err' }, '拉取失败：' + textOf(row.error))
                      : null,
                  ),
                  h('div', { className: 'bz-tpm__url', title: row.url }, row.url),
                  textOf(row.note) !== ''
                    ? h('div', { className: 'bz-tpm__note' }, textOf(row.note))
                    : null,
                ),
                h(
                  'div',
                  { className: 'bz-tpm__row-actions' },
                  row.builtin !== true
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'bz-btn bz-btn--sm bz-btn--ghost',
                          disabled: busy === true,
                          onClick: () => {
                            void handleRemove(row)
                          },
                        },
                        '删除',
                      )
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'switch',
                      'aria-checked': row.enabled === true ? 'true' : 'false',
                      'aria-label': (row.enabled === true ? '停用 ' : '启用 ') + row.name,
                      className: 'bz-tpm__switch',
                      'data-on': row.enabled === true ? 'true' : 'false',
                      disabled: busy === true,
                      onClick: () => {
                        void handleToggle(row)
                      },
                    },
                    h('span', { className: 'bz-tpm__switch-knob' }),
                  ),
                ),
              ),
            ),
    ),
    h(
      'div',
      { className: 'bz-tpm__add' },
      h('input', {
        type: 'text',
        className: 'bz-tpm__input',
        'data-third-party-market-input': 'true',
        'aria-label': '添加第三方市场地址',
        placeholder: 'GitHub 仓库（owner/repo）或 JSON 索引地址',
        value: urlInput,
        onChange: (event: ChangeEvent<HTMLInputElement>) => {
          setUrlInput(event.target.value)
        },
        onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
          if (event.key === 'Enter') void handleAdd()
        },
      }),
      h(
        'button',
        {
          type: 'button',
          className: 'bz-btn bz-btn--primary bz-btn--sm',
          disabled: busy === true || urlInput.trim() === '',
          onClick: () => {
            void handleAdd()
          },
        },
        '添加',
      ),
    ),
    errorText !== null ? h('p', { className: 'bz-error' }, errorText) : null,
  )
}
