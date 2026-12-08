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

/**
 * First-party workload identity federation, by trusted implementation. Only a
 * deployment of one of these implementations, at its reviewed origin, ever
 * exchanges a principal for a token; a host that shares a key profile does not.
 * OpenAI: RFC 8693 token exchange, https://developers.openai.com/api/reference/workload-identity-federation
 * Anthropic: each identity token with a `jti` is accepted once per issuer, so one it accepted is never sent again.
 */
export const workloadIdentityBindings: Readonly<Record<'openai.direct' | 'anthropic.direct', WorkloadIdentityBinding>> = {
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
};
