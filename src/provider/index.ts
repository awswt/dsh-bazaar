/**
 * provider 契约的公开入口（package.json 的 ./provider）。
 */
export {
  ACCOUNT_ACTIONS,
  API_VERSION,
  CAPABILITY_DOMAINS,
  CONNECTOR_ACTIONS,
  CONNECTOR_STATE_KEYS,
  CONNECTOR_STATUS_FILTERS,
  PROVIDER_ID_PATTERN,
  REQUIRED_DECLARATION_FIELDS,
  REQUIRED_METHODS,
  declarationOf,
  declaresDomain,
  methodSurface,
  normalizeCapabilities,
  validateContract,
} from './contract.js'

export type {
  AccountAction,
  AccountDomainImpl,
  CapabilityDomain,
  ConnectorAction,
  ConnectorMarketImpl,
  ConnectorStateKey,
  ConnectorStatusFilter,
  DomainMethod,
  ExpertMarketImpl,
  MemoryMarketImpl,
  ProviderCapabilities,
  ProviderContractInput,
  ProviderCustomAction,
  ProviderDeclaration,
  ProviderDeclarationProjection,
  ProviderImpl,
  ProviderRecord,
  SkillMarketImpl,
  ValidateContractResult,
} from './contract.js'

export { BazaarError, CODES, fail, isFailure, ok, toEnvelope } from './errors.js'
export type { EnvelopeContext, ErrorCode, UnknownProviderOptions } from './errors.js'

export {
  PROVIDERS_DIR_NAME,
  assertProviderId,
  credentialNameFor,
  ownedProviderIdOf,
  providerDir,
  providerLayout,
  providersRoot,
  resolveCredentialName,
  safeJoin,
} from './paths.js'
export type {
  AssertProviderIdResult,
  CredentialNameResult,
  PathResult,
  ProviderLayoutResult,
  ProviderLayoutSuccess,
  ResolveCredentialNameInput,
  ResolvedCredentialNameResult,
} from './paths.js'

export { createProviderRegistry } from './registry.js'
export type {
  ProviderRegistry,
  ProviderRegistryOptions,
  RegistryChangeEvent,
  RegistrySessionAdapter,
} from './registry.js'

export { createDomainDispatcher } from './dispatch.js'
export type {
  DomainDispatchRequest,
  DomainDispatcher,
  DomainDispatcherOptions,
} from './dispatch.js'

export { createDomainViews } from './domains.js'
export type { DomainGroup, DomainGroupItem, DomainViews, DomainViewsDeps } from './domains.js'
