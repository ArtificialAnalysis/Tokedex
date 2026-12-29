// The operator tier's shared half: compiling operator-declared
// OpenAI-compatible models into their own sealed authority, with the
// projection, adapter and credential ports that serve it. Hosts keep their
// own declaration rules, egress and credential custody.

export {
  compileOperatorAuthority,
  legacyOperatorDeploymentId,
  OPERATOR_IMPLEMENTATION_ID,
  OPERATOR_NO_CREDENTIAL,
  OPERATOR_PROVIDER_ID,
  OPERATOR_TENANT_ID,
} from './authority.js';
export type {
  OperatorAuthority,
  OperatorCredentialReference,
  OperatorDeployment,
  OperatorModel,
  OperatorRegistries,
} from './authority.js';
export { isOperatorProtocol, OPERATOR_CAPABILITY_PROFILE, OPERATOR_CAPABILITY_PROFILES, OPERATOR_MESSAGES_API_VERSION, OPERATOR_PROTOCOLS } from './capability-profile.js';
export type { OperatorProtocol } from './capability-profile.js';
export { createOperatorProjectionRegistry } from './projection.js';
export { OPERATOR_CLIENT_DIALECTS, OPERATOR_INPUTS, PROVIDER_HOSTED_PROTOCOLS, ProviderHostedError, assertProviderHostedModelId, apiSelectionReason, defaultHostedProtocol, withoutMessagesLimit, isProviderHostedProtocol, installedProviderHostedShadow, installedProviderHostedTemplate, providerHostedClientDialects, providerHostedDegradations, providerHostedProtocols, providerHostedShadow, providerHostedTemplate, providerHostedTemplateIdentity, providerHostedUnavailableReason } from './provider-hosted.js';
export type { OperatorClientDialect, OperatorInput, ProviderHostedProtocol, ProviderHostedTemplate } from './provider-hosted.js';
export { createOperatorAdapterRegistry, operatorCredentialPorts } from './adapters.js';
export type { OperatorCredentialResolver, OperatorTransport } from './adapters.js';
