// Historical manifest identities and bounds; no current execution plan is constructed.
import { PROVIDER_BASELINE_COHORT_ID } from './contracts.js';

export const PROVIDER_BASELINE_MANIFEST_ID = `provider-baseline.${PROVIDER_BASELINE_COHORT_ID}`;
export const PROVIDER_BASELINE_REVIEW_ID = `review.provider-baseline.${PROVIDER_BASELINE_COHORT_ID}`;

export const PROVIDER_BASELINE_CALL_BOUNDS = Object.freeze({
  providers: Object.freeze([
    Object.freeze({ providerId: 'openai', minCalls: 8, maxCalls: 8 }),
    Object.freeze({ providerId: 'anthropic', minCalls: 5, maxCalls: 6 }),
    Object.freeze({ providerId: 'google', minCalls: 5, maxCalls: 5 }),
  ] as const),
  global: Object.freeze({ minCalls: 18, maxCalls: 19 }),
});
