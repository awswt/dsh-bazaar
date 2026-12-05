/**
 * 前端不可变外部契约常量与路由表。
 *
 * 三个 slot 名、order（25 / 26）、entry id 及 bz- 样式前缀属于宿主稳定契约，禁止改动。
 */

export const PACKAGE_ID = 'dsh-bazaar'
export const SLOT_NAME = 'conversation.input.left'
export const ENTRY_ID = 'bazaar-expert-picker'
export const ENTRY_ORDER = 26
export const SETTINGS_SLOT = 'settings.section'
export const SETTINGS_ICON_SLOT = 'settings.section.icon'
export const SETTINGS_ENTRY_ID = 'bazaar-account'
export const SETTINGS_ENTRY_ORDER = 25
export const STYLE_ID = PACKAGE_ID + '-styles'

export const PREFIX = '/dsh-bazaar'
export const PROVIDER_SEGMENT = '/providers'

export const inject = ['slots'] as const

export const ROUTES = {
  state: PREFIX + '/state',
  experts: PREFIX + '/experts',
  skillMarket: PREFIX + '/skill-market',
  skillInstall: PREFIX + '/skill-install',
  skillUninstall: PREFIX + '/skill-uninstall',
  connectors: PREFIX + '/connectors',
  connectorsSession: PREFIX + '/connectors/session',
  connectorsAction: PREFIX + '/connectors/action',
  select: PREFIX + '/select',
  skills: PREFIX + '/skills',
  off: PREFIX + '/off',
  update: PREFIX + '/update',
  updateAction: PREFIX + '/update/action',
  thirdPartyMarkets: PREFIX + '/third-party-markets',
  providers: PREFIX + PROVIDER_SEGMENT,
  providersActive: PREFIX + PROVIDER_SEGMENT + '/active',
  provider(providerId: unknown): string {
    return PREFIX + PROVIDER_SEGMENT + '/' + encodeURIComponent(String(providerId))
  },
  providerStatus(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/status'
  },
  providerEnabled(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/enabled'
  },
  providerAccounts(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/accounts'
  },
  providerAccountsAction(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/accounts/action'
  },
  providerConnectors(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/connectors'
  },
  providerConnectorAction(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/connectors/action'
  },
  providerAction(providerId: unknown, name: unknown): string {
    return ROUTES.provider(providerId) + '/actions/' + encodeURIComponent(String(name))
  },
  providerCacheClear(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/cache/clear'
  },
  providerExperts(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/experts'
  },
  providerSkillMarket(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/skill-market'
  },
  providerSkillInstall(providerId: unknown): string {
    return ROUTES.provider(providerId) + '/skill-install'
  },
} as const
