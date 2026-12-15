import type { WorkloadIdentityProfile } from '@tokedex/core/provider-utils';
import type { AuthProfileDefinition } from './schemas.js';

/** Installed static wire profiles; existing literal artifacts carry their IDs only. */
export const staticAuthProfiles = {
  'anthropic.api-key': { type: 'api-key', header: 'x-api-key' },
  'cohere.bearer': { type: 'bearer', header: 'authorization' },
  'google.api-key': { type: 'api-key', header: 'x-goog-api-key' },
  'openai.bearer': { type: 'bearer', header: 'authorization' },
} as const satisfies Readonly<Record<string, AuthProfileDefinition>>;

/** A first-party Provider's reviewed workload identity federation, at the only origin a minted token is sent to. */
export type WorkloadIdentityBinding = WorkloadIdentityProfile & {
  readonly providerId: string;
  /** The only origin a minted token is sent to. */
  readonly origin: string;
};

// Microsoft Entra: client credentials with a federated client assertion. The v1 API and Claude in Microsoft Foundry
// both take an Entra token for https://ai.azure.com/.default as a Bearer token:
// https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle,
// https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry
const ENTRA = {
  providerId: 'azure', exchange: 'entra-client-assertion', tokenEndpoint: 'https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token',
  scope: 'https://ai.azure.com/.default', reference: 'AZURE_WORKLOAD_IDENTITY',
} as const;

/**
 * First-party workload identity federation, by trusted implementation. Only a
 * deployment of one of these implementations, at its reviewed origin, ever
 * exchanges a principal for a token; a host that shares a key profile does not.
 * OpenAI: RFC 8693 token exchange, https://developers.openai.com/api/reference/workload-identity-federation
 * Anthropic: each identity token with a `jti` is accepted once per issuer, so one it accepted is never sent again.
 * Azure: one Entra token serves the Foundry resource's Chat, Responses and Messages routes.
 */
export const workloadIdentityBindings: Readonly<Record<'openai.direct' | 'anthropic.direct' | 'azure.openai-compatible' | 'azure.responses' | 'azure.messages', WorkloadIdentityBinding>> = {
  'openai.direct': {
    providerId: 'openai', origin: 'https://api.openai.com',
    exchange: 'openai-token-exchange', tokenEndpoint: 'https://auth.openai.com/oauth/token', reference: 'OPENAI_WORKLOAD_IDENTITY',
  },
  // RFC 7523 JWT bearer; a minted token also needs the oauth beta on API calls.
  // https://platform.claude.com/docs/en/manage-claude/wif-reference
  'anthropic.direct': {
    providerId: 'anthropic', origin: 'https://api.anthropic.com',
    exchange: 'anthropic-jwt-bearer', tokenEndpoint: 'https://api.anthropic.com/v1/oauth/token', reference: 'ANTHROPIC_WORKLOAD_IDENTITY',
    anthropicBeta: 'oauth-2025-04-20',
  },
  'azure.openai-compatible': { ...ENTRA, origin: 'https://{resource}.services.ai.azure.com/openai' },
  'azure.responses': { ...ENTRA, origin: 'https://{resource}.services.ai.azure.com/openai' },
  'azure.messages': { ...ENTRA, origin: 'https://{resource}.services.ai.azure.com/anthropic' },
};
