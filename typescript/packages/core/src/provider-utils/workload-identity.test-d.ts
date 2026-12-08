// Passes iff `pnpm typecheck:tests` accepts it: each `@ts-expect-error` asserts
// the profile below it does not compile.

import type { WorkloadIdentityProfile } from './workload-identity.js';

export const profiles: readonly WorkloadIdentityProfile[] = [
  { exchange: 'openai-token-exchange', tokenEndpoint: 'https://auth.fixture.invalid/oauth/token', reference: 'OPENAI_WORKLOAD_IDENTITY' },
  { exchange: 'anthropic-jwt-bearer', tokenEndpoint: 'https://auth.fixture.invalid/v1/oauth/token', reference: 'ANTHROPIC_WORKLOAD_IDENTITY', anthropicBeta: 'oauth-2025-04-20' },
  // @ts-expect-error an Anthropic profile names the beta its minted tokens need
  { exchange: 'anthropic-jwt-bearer', tokenEndpoint: 'https://auth.fixture.invalid/v1/oauth/token', reference: 'ANTHROPIC_WORKLOAD_IDENTITY' },
  // @ts-expect-error an OpenAI profile has no Anthropic beta
  { exchange: 'openai-token-exchange', tokenEndpoint: 'https://auth.fixture.invalid/oauth/token', reference: 'OPENAI_WORKLOAD_IDENTITY', anthropicBeta: 'oauth-2025-04-20' },
];

const openAiWithABeta = { exchange: 'openai-token-exchange' as const, tokenEndpoint: 'https://auth.fixture.invalid/oauth/token', reference: 'OPENAI_WORKLOAD_IDENTITY', anthropicBeta: 'oauth-2025-04-20' };
// @ts-expect-error an OpenAI profile has no Anthropic beta, from an object that is not a literal too
export const fromAVariable: WorkloadIdentityProfile = openAiWithABeta;
