import { ConfigurationError } from '@tokedex/core';
import type {
  CanonicalResponse,
  CanonicalResponseRequest,
  CandidateModelStreamEvent,
  ModelInvocationResult,
  ModelStreamEvent,
} from '@tokedex/core/ir';
import { isCandidateModelStreamEvent } from '@tokedex/core/ir';

// The SDK Router's resources serve one response per call. These checks hold an
// invocation result or stream to that single coordinate.

function configurationError(message: string): ConfigurationError {
  return new ConfigurationError({ kind: 'Configuration', subkind: 'Other', message });
}

export function assertSingleCandidateRequest(request: Pick<CanonicalResponseRequest, 'candidateCount'>): void {
  if (request.candidateCount === undefined || request.candidateCount === 1) return;
  throw configurationError('Router responses resources require candidateCount to be 1');
}

export function singleResponse(result: ModelInvocationResult): CanonicalResponse {
  const response = result.responses[0];
  const coordinate = result.coordinates[0];
  if (
    result.responses.length !== 1 ||
    result.coordinates.length !== 1 ||
    response === undefined ||
    coordinate?.responseIndex !== 0 ||
    coordinate.inputIndex !== 0 ||
    coordinate.candidateIndex !== 0
  ) {
    throw configurationError('router.responses.create() requires exactly one response at coordinate (0, 0)');
  }
  return response;
}

export function assertSingleStreamCoordinate(event: ModelStreamEvent): asserts event is CandidateModelStreamEvent {
  if (!isCandidateModelStreamEvent(event)) throw configurationError('router.responses.stream() does not support an invocation-only terminal');
  if (event.responseIndex !== 0 || event.inputIndex !== 0 || event.candidateIndex !== 0) {
    throw configurationError('router.responses.stream() requires exactly one response at coordinate (0, 0)');
  }
}
