import {
  canonicalStringify,
  FidelityError,
  type ModelInvocationResult,
  type OutputItem,
} from '@tokedex/core/ir';
import { failedItsSchema } from './schema-failure.js';
import type { StoredResponseContinuation } from './response-store.js';

/**
 * Responses exposes the canonical response ID as its replay handle. Call only
 * after the matching canonical-history reservation has committed. The full
 * native history stays in custody; this view omits only replay metadata that
 * has no Responses wire carrier, keeping all visible content and other fields.
 */
export function projectStoredCanonicalResponse(
  result: ModelInvocationResult,
  committedRecord: StoredResponseContinuation,
): ModelInvocationResult {
  const response = result.responses[0];
  const output = response === undefined || failedItsSchema(response) ? [] : response.output;
  if (
    result.responses.length !== 1 || response === undefined
    || committedRecord.compiledCanonicalHistory === undefined
    || committedRecord.responseId !== response.id
    || committedRecord.history.length < output.length
    || canonicalStringify(committedRecord.history.slice(committedRecord.history.length - output.length)) !== canonicalStringify(output)
  ) {
    throw new FidelityError([{ path: '$.response', feature: 'unbound canonical response custody', fidelity: 'unsupported' }]);
  }
  return withoutOpaqueContentReplayState(result);
}

/**
 * Responses has no wire carrier for an opaque content-part thought signature.
 * A committed record keeps the native state in custody; a stateless turn has
 * nowhere to keep it, and both project the same visible response.
 */
export function withoutOpaqueContentReplayState(result: ModelInvocationResult): ModelInvocationResult {
  const response = result.responses[0];
  if (result.responses.length !== 1 || response === undefined) return result;
  const output = response.output.map((item): OutputItem => {
    if (item.type === 'message' && Array.isArray(item.content)) {
      return {
        ...item,
        content: item.content.map((part) => {
          if (part.type !== 'output_text' && part.type !== 'reasoning_text') return part;
          if (part.providerState?.length !== 1 || part.providerState[0].type !== 'google.thought_signature') return part;
          const { providerState: _providerState, ...visible } = part;
          return visible;
        }),
      };
    }
    if (item.type === 'reasoning') {
      return {
        ...item,
        content: item.content.map((part) => {
          if (part.providerState?.length !== 1 || part.providerState[0].type !== 'google.thought_signature') return part;
          const { providerState: _partState, ...content } = part;
          return content;
        }),
      };
    }
    return item;
  });
  return { ...result, responses: [{ ...response, output }] };
}
