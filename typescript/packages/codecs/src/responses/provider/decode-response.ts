import { object, string, finite } from '../../shared/wire.js';
import {
  type ProviderProfile,
  type Usage,
  normalizeProviderUsage,
  type CanonicalResponse,
  canonicalJson,
  type JsonObject,
  type OutputItem,
  type Termination,
  type ProviderIngressContext,
  createCanonicalIdGenerator,
  type ModelInvocationResult,
} from '@tokedex/core/ir';
import { webSearchUsage } from '../../shared/web-search-usage.js';
import { RESPONSES_PLACES, UnknownMembers } from '../../shared/unknown-members.js';
import { assistantMessageAfter, outputItemFromWire } from './output-items.js';

/** A stream `error` event may carry an explicit null code (the SDKs' `code: string | null`); a response's error may not. */
export function responseErrorFromWire(raw: unknown, path: string, nullCode = false): { readonly code: string; readonly message: string } {
  const value = object(raw, path);
  if (!(nullCode && value['code'] === null)) string(value['code'], `${path}.code`);
  string(value['message'], `${path}.message`);
  if (value['param'] !== undefined && value['param'] !== null && typeof value['param'] !== 'string') {
    throw new TypeError(`${path}.param: expected a string or null`);
  }
  return { code: 'provider_error', message: 'openai: provider response failed' };
}

function usageFromWire(raw: unknown, profile: ProviderProfile): Usage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const inputTokens = finite(value['input_tokens']);
  const outputTokens = finite(value['output_tokens']);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const input = typeof value['input_tokens_details'] === 'object' && value['input_tokens_details'] !== null ? value['input_tokens_details'] as Record<string, unknown> : {};
  const output = typeof value['output_tokens_details'] === 'object' && value['output_tokens_details'] !== null ? value['output_tokens_details'] as Record<string, unknown> : {};
  return normalizeProviderUsage({
    inputTokens,
    outputTokens,
    totalTokens: finite(value['total_tokens']),
    cachedTokens: finite(input['cached_tokens']),
    cacheWriteTokens: finite(input['cache_write_tokens']),
    reasoningTokens: finite(output['reasoning_tokens']),
    acceptedPredictionTokens: finite(output['accepted_prediction_tokens']),
    rejectedPredictionTokens: finite(output['rejected_prediction_tokens']),
  }, profile);
}

function responseStatusFromWire(value: unknown): CanonicalResponse['status'] {
  if (value === undefined) return 'completed';
  if (value === 'queued' || value === 'in_progress' || value === 'completed' || value === 'incomplete' || value === 'failed' || value === 'cancelled') return value;
  throw new TypeError('$.status: expected a canonical response status');
}

function responseTerminationFromWire(
  status: CanonicalResponse['status'],
  incompleteDetails: JsonObject | null | undefined,
  output: readonly OutputItem[],
): Termination | undefined {
  if (status === 'completed') {
    return { reason: output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call') ? 'tool_calls' : 'stop' };
  }
  if (status === 'failed') return { reason: 'error' };
  if (status === 'cancelled') return { reason: 'cancelled' };
  if (status !== 'incomplete') return undefined;
  const nativeReason = incompleteDetails !== null && typeof incompleteDetails?.['reason'] === 'string'
    ? incompleteDetails['reason']
    : null;
  const reason = nativeReason === 'max_output_tokens'
    ? 'length'
    : nativeReason === 'content_filter'
      ? 'content_filter'
      : 'unknown';
  return {
    reason,
    ...(nativeReason !== null ? { nativeReason } : {}),
    ...(incompleteDetails !== undefined && incompleteDetails !== null ? { details: incompleteDetails } : {}),
  };
}

// Azure reports underlying requests separately from output items. xAI's
// successful web calls exclude failed attempts and other server tools.
function responseSearchUsage(response: Record<string, unknown>) {
  const field = (value: unknown, key: string) => typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined;
  const search = field(response['tool_usage'], 'web_search');
  const tools = field(response['usage'], 'server_side_tool_usage_details');
  return webSearchUsage(field(search, 'num_requests')) ?? webSearchUsage(field(tools, 'web_search_calls'));
}

export function decodeResponsesResponseObject(
  raw: unknown,
  context: ProviderIngressContext,
  assistantMessageId = createCanonicalIdGenerator().next('message'),
  requireCompleteItems?: boolean,
): CanonicalResponse {
  const value = object(raw, '$');
  const providerResponseId = string(value['id'], '$.id');
  const responseId = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, providerResponseId);
  const decodedUsage = usageFromWire(value['usage'], context.profile);
  const searchUsage = responseSearchUsage(value);
  const completedAt = finite(value['completed_at']);
  const status = responseStatusFromWire(value['status']);
  const partialSnapshot = requireCompleteItems === false
    || (requireCompleteItems === undefined && ['incomplete', 'failed', 'cancelled'].includes(status));
  const nativeIncompleteDetails = value['incomplete_details'];
  if (nativeIncompleteDetails !== undefined && nativeIncompleteDetails !== null
    && (typeof nativeIncompleteDetails !== 'object' || Array.isArray(nativeIncompleteDetails))) {
    throw new TypeError('$.incomplete_details: expected an object or null');
  }
  const incompleteDetails = nativeIncompleteDetails === null
    ? null
    : nativeIncompleteDetails !== undefined
      ? canonicalJson(nativeIncompleteDetails) as JsonObject
      : undefined;
  let results = 0;
  const output = Array.isArray(value['output']) ? value['output'].map((raw) => {
    const row = object(raw, '$.output[]');
    const inProgress = ['in_progress', 'searching', 'interpreting', 'generating', 'calling'].includes(String(row['status']));
    const item = outputItemFromWire(row, assistantMessageAfter(assistantMessageId, results), partialSnapshot && status !== 'completed' && inProgress);
    if (!('assistantMessageId' in item)) results += 1;
    return item;
  }) : [];
  const termination = responseTerminationFromWire(status, incompleteDetails, output);
  const prompt = typeof value['prompt'] === 'object' && value['prompt'] !== null && !Array.isArray(value['prompt'])
    ? value['prompt'] as Record<string, unknown>
    : undefined;
  return {
    id: responseId, providerResponseId, object: 'response', provider: context.profile.provider,
    model: typeof value['model'] === 'string' ? value['model'] : '', createdAt: finite(value['created_at']) ?? Math.floor(Date.now() / 1000),
    ...(completedAt !== undefined ? { completedAt } : {}), status,
    output,
    ...(searchUsage !== undefined ? { extensions: searchUsage } : {}),
    ...(decodedUsage !== undefined ? { usage: decodedUsage } : {}),
    ...(incompleteDetails !== undefined ? { incompleteDetails } : {}),
    ...(termination !== undefined ? { termination } : {}),
    ...(typeof value['previous_response_id'] === 'string' ? { previousResponseId: value['previous_response_id'] } : {}),
    ...(prompt !== undefined && typeof prompt['id'] === 'string' ? { prompt: {
      id: prompt['id'],
      ...(typeof prompt['version'] === 'string' ? { version: prompt['version'] } : {}),
      ...(typeof prompt['variables'] === 'object' && prompt['variables'] !== null && !Array.isArray(prompt['variables']) ? { variables: canonicalJson(prompt['variables']) as JsonObject } : {}),
    } } : {}),
    ...(typeof value['user'] === 'string' ? { user: value['user'] } : {}),
    ...(value['error'] !== undefined && value['error'] !== null ? { error: responseErrorFromWire(value['error'], '$.error') } : {}),
  };
}

export function decodeResponsesResponse(raw: unknown, context: ProviderIngressContext): ModelInvocationResult {
  const unknown = new UnknownMembers();
  unknown.note(raw, RESPONSES_PLACES);
  return { responses: [unknown.on(decodeResponsesResponseObject(raw, context))], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
}
