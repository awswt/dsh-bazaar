/**
 * 前端单产物总入口（由 scripts/build-client.mjs 经 esbuild 打包输出 dist/client.js）。
 *
 * 保持不可变宿主契约：
 * - conversation.input.left / id: 'bazaar-expert-picker' / order: 26
 * - settings.section / id: 'bazaar-account' / order: 25
 * - settings.section.icon / id: 'bazaar-account'
 */
import {
  ENTRY_ID,
  ENTRY_ORDER,
  PACKAGE_ID,
  PREFIX,
  ROUTES,
  SETTINGS_ENTRY_ID,
  SETTINGS_ENTRY_ORDER,
  SETTINGS_ICON_SLOT,
  SETTINGS_SLOT,
  SLOT_NAME,
  inject,
} from './core/constants.ts'
import { optional, pendingLoginError } from './core/format.ts'
import { openDebounce, openNoticeScope, openTimerScope } from './core/scopes.ts'
import { CSS, installStyles } from './styles/index.ts'
import { connectorActionPlan } from './domain/connector-plan.ts'
import {
  CATEGORIES,
  createDomainPager,
  createDomainReloader,
  disabledIdsOf,
  domainCarry,
  domainFailed,
  domainLoading,
  domainState,
  fetchDomain,
  filterRows,
  hasRemoteFilter,
  mergeDomainGroups,
  reloadOnCategory,
  rowsOf,
  supportsRemoteSearch,
} from './domain/market-state.ts'
import {
  activeProviderIds,
  autoActivatePlan,
  conflictOwnerNameOf,
  createActiveSwitcher,
  createPanelLoader,
  createProviderLoader,
  declares,
  domainMap,
  fetchProviders,
  patchMapState,
  providerNameOf,
  providerNamer,
  toggleInList,
} from './domain/provider-selection.ts'
import { RECENT_KINDS, RECENT_LIMIT, recentOf } from './domain/recent.ts'
import { createConnectorAuthKit } from './kits/connector-auth.ts'
import { createExpertActionKit } from './kits/expert-actions.ts'
import {
  createInlineAuthKit,
  readLoginDirect,
  readLoginPoll,
  readLoginStart,
} from './kits/inline-auth.ts'
import { createSkillActionKit } from './kits/skill-actions.ts'
import { ConfirmDialog, ConnectorAuthDialog, openConfirmDialog } from './components/dialogs.ts'
import { SettingsIcon } from './components/icons.ts'
import { MarketRow } from './components/market-row.ts'
import { connectorActionButtons, connectorStateTag } from './components/primitives.ts'
import { useComposerMarket } from './hooks/composer-market.ts'
import {
  estimatePillMeasure,
  measureComposerBudget,
  planComposerOverflow,
  useComposerResponsive,
} from './hooks/composer-responsive.ts'
import { useMarketActions } from './hooks/market-actions.ts'
import { popoverPortalStyle, usePopoverAnchor } from './hooks/popover-anchor.ts'
import {
  useActiveSwitcher,
  usePanelLoader,
  useProviderLoaders,
  useScreenCore,
} from './hooks/screen-core.ts'
import { useSessionPanelDomain } from './hooks/session-domain.ts'
import { useSettingsLogin } from './hooks/settings-login.ts'
import { useSettingsPanes } from './hooks/settings-panes.ts'
import {
  AccountBlock,
  CacheBlock,
  ConnectorBlock,
  CredentialBlock,
} from './settings/provider-blocks.ts'
import { SettingsScreen, VersionUpdateBlock } from './settings/settings-screen.ts'
import { createPanelRenderers } from './session/panel-renderers.ts'
import { SessionPanel } from './session/session-panel.ts'
import { ComposerEntry } from './composer/composer-entry.ts'
import { MarketPopover } from './composer/market-popover.ts'
import { MARKET_POPOVER_LIMIT, PickerDialog } from './composer/picker-dialog.ts'
import { createPickerRenderers } from './composer/picker-renderers.ts'

export interface ClientSlotsLike {
  inject: (slotName: string, factory: () => unknown) => unknown
  register: (meta: Record<string, unknown>, component: unknown) => unknown
}

export interface ClientHostContext {
  slots?: ClientSlotsLike | null
}

export function apply(ctx: ClientHostContext | null | undefined): void {
  installStyles()
  const slots = ctx !== null && ctx !== undefined ? ctx.slots : undefined
  if (slots === undefined || slots === null) return
  try {
    slots.inject(SLOT_NAME, () =>
      slots.register(
        {
          name: SLOT_NAME,
          id: ENTRY_ID,
          order: ENTRY_ORDER,
          label: () => '集市',
        },
        ComposerEntry,
      ),
    )
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[' + PACKAGE_ID + '] composer pill registration failed:', error)
    }
  }
  try {
    slots.inject(SETTINGS_SLOT, () =>
      slots.register(
        {
          name: SETTINGS_SLOT,
          id: SETTINGS_ENTRY_ID,
          order: SETTINGS_ENTRY_ORDER,
          label: () => '集市',
        },
        SettingsScreen,
      ),
    )
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[' + PACKAGE_ID + '] settings section registration failed:', error)
    }
  }
  try {
    slots.inject(SETTINGS_ICON_SLOT, () =>
      slots.register({ name: SETTINGS_ICON_SLOT, id: SETTINGS_ENTRY_ID }, SettingsIcon),
    )
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[' + PACKAGE_ID + '] settings icon registration failed:', error)
    }
  }
}

export { inject }

export const __internals = {
  ROUTES,
  CSS,
  PREFIX,
  SETTINGS_ENTRY_ID,
  SETTINGS_SLOT,
  SETTINGS_ICON_SLOT,
  SLOT_NAME,
  ENTRY_ID,
  PickerDialog,
  openConfirmDialog,
  ConfirmDialog,
  ComposerEntry,
  MarketPopover,
  MarketRow,
  SessionPanel,
  SettingsScreen,
  VersionUpdateBlock,
  AccountBlock,
  CredentialBlock,
  CacheBlock,
  ConnectorBlock,
  RECENT_KINDS,
  RECENT_LIMIT,
  MARKET_POPOVER_LIMIT,
  recentOf,
  providerNameOf,
  providerNamer,
  conflictOwnerNameOf,
  fetchProviders,
  toggleInList,
  activeProviderIds,
  patchMapState,
  domainMap,
  autoActivatePlan,
  createActiveSwitcher,
  createProviderLoader,
  optional,
  createPanelLoader,
  createSkillActionKit,
  createExpertActionKit,
  categoryOf(kind: string) {
    return (CATEGORIES as Record<string, unknown>)[kind]
  },
  filterRows,
  rowsOf,
  disabledIdsOf,
  fetchDomain,
  domainState,
  createDomainPager,
  createDomainReloader,
  domainCarry,
  domainLoading,
  domainFailed,
  mergeDomainGroups,
  supportsRemoteSearch,
  reloadOnCategory,
  hasRemoteFilter,
  declares,
  pendingLoginError,
  ConnectorAuthDialog,
  connectorActionPlan,
  connectorActionButtons,
  connectorStateTag,
  createConnectorAuthKit,
  readLoginPoll,
  readLoginStart,
  readLoginDirect,
  createInlineAuthKit,
  createPanelRenderers,
  createPickerRenderers,
  openTimerScope,
  usePopoverAnchor,
  popoverPortalStyle,
  openNoticeScope,
  openDebounce,
  useComposerMarket,
  estimatePillMeasure,
  measureComposerBudget,
  planComposerOverflow,
  useComposerResponsive,
  useMarketActions,
  useSessionPanelDomain,
  useSettingsPanes,
  useSettingsLogin,
  useScreenCore,
  useProviderLoaders,
  useActiveSwitcher,
  usePanelLoader,
}
