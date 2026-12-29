import {
  type FidelityIssue,
  FidelityError,
  type ModelInvocationResult,
  type IngressRequestContext,
  type FidelityReport,
  fidelityReport,
  type PublicIngressCodec,
  createInvocationSecretRegistry,
  type PublicEgressCodec,
} from '@tokedex/core/ir';
import { encodeCanonicalResponsesResponse } from './encode-response.js';
import { decodeCanonicalResponsesRequest } from './decode-request.js';
import type { ResponsesPublicWireResponse, ResponsesPublicWireEvent } from './wire-values.js';
import { encodeCanonicalResponsesEvent } from './encode-event.js';

function issueFromError(error: unknown): FidelityIssue {
  if (error instanceof FidelityError && error.issues[0] !== undefined) return error.issues[0];
  const message = error instanceof Error ? error.message : 'invalid value';
  const path = /^([^:]+):/.exec(message)?.[1] ?? '$';
  return { path, feature: message, fidelity: 'unsupported' };
}

export function analyzeCanonicalResponsesResponse(
  result: ModelInvocationResult,
  context: IngressRequestContext,
): FidelityReport {
  try {
    encodeCanonicalResponsesResponse(result, context);
    const decision = result.fidelity ?? result.invocation?.fidelity;
    return decision === undefined
      ? fidelityReport([])
      : fidelityReport([], decision.policy, decision.degradations);
  } catch (error) {
    if (error instanceof FidelityError) return fidelityReport(error.issues);
    return fidelityReport([issueFromError(error)]);
  }
}

export const canonicalResponsesPublicIngressCodec: PublicIngressCodec<unknown> = {
  dialect: 'openai.responses',
  endpoints: ['/v1/responses'],
  decode: decodeCanonicalResponsesRequest,
  analyze(body, context) {
    let sequence = 0;
    const secrets = createInvocationSecretRegistry(() => `public-analysis-${sequence++}`);
    try {
      decodeCanonicalResponsesRequest(body, { request: context, sensitiveValues: secrets });
      return fidelityReport([]);
    } catch (error) {
      if (error instanceof FidelityError) return fidelityReport(error.issues);
      return fidelityReport([issueFromError(error)]);
    } finally {
      secrets.dispose();
    }
  },
};

export const canonicalResponsesPublicEgressCodec: PublicEgressCodec<ResponsesPublicWireResponse, ResponsesPublicWireEvent> = {
  dialect: 'openai.responses',
  encodeResponse: encodeCanonicalResponsesResponse,
  encodeEvent: encodeCanonicalResponsesEvent,
  analyzeResponse: analyzeCanonicalResponsesResponse,
};
