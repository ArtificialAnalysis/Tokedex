import type { ServingDisclosure } from './serving-disclosure.js';
import { type CompiledServingReceipt, servedDisclosure } from '@tokedex/engine';

/** Marks a response served by an operator-declared model. */
export const TRUST_HEADER = 'x-tokedex-trust';

/**
 * Every response carries the request's id under the gateway's own name and
 * the two names the OpenAI and Anthropic SDKs read as their `request_id`.
 */
export const REQUEST_ID_HEADERS = ['x-tokedex-request-id', 'x-request-id', 'request-id'] as const;

/** The request-id headers, for a response the handler builds itself. */
export function requestIdHeaders(requestId: string): Record<string, string> {
  return Object.fromEntries(REQUEST_ID_HEADERS.map((name) => [name, requestId]));
}

const DISCLOSURE_HEADER = {
  provider: 'x-tokedex-provider',
  model: 'x-tokedex-model',
  deployment: 'x-tokedex-deployment',
  strategy: 'x-tokedex-strategy',
  evidence: 'x-tokedex-strategy-evidence',
} as const;

export function disclosureHeaders(disclosure: ServingDisclosure, receipt: CompiledServingReceipt | undefined, metadataDigest: string | undefined): Record<string, string> {
  const served = servedDisclosure(disclosure.served, receipt, metadataDigest);
  if (served === undefined) return {};
  return {
    ...(served.strategyEvidence === undefined ? {} : { [DISCLOSURE_HEADER.evidence]: served.strategyEvidence }),
    [DISCLOSURE_HEADER.provider]: served.provider,
    [DISCLOSURE_HEADER.model]: served.model,
    ...(served.deployment === undefined ? {} : { [DISCLOSURE_HEADER.deployment]: served.deployment }),
    ...(served.strategy === undefined ? {} : { [DISCLOSURE_HEADER.strategy]: served.strategy }),
  };
}

/** Set on a count_tokens response when the count is a local estimate, not the provider's. */
export const TOKEN_COUNT_HEADER = 'x-tokedex-token-count';
