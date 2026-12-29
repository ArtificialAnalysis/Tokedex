import {
  type FidelityDecision,
  type CanonicalResponseRequest,
  type ToolDefinition,
  type Usage,
  FidelityError,
  type ModelInvocationResult,
  type FidelityIssue,
  type CanonicalResponse,
  type JsonObject,
  type IngressRequestContext,
  assertModelInvocationResult,
} from '@tokedex/core/ir';
import { reportsAnswer } from '../../shared/answer-report.js';
import { FIDELITY_METADATA_FIELD } from './encrypted-content.js';
import { mergeExtension, textToWire, toolChoiceToWire } from '../wire-common.js';
import { toolToWire } from './tools.js';
import { type ResponsesEgressOptions, outputItemToWire } from './output-items.js';
import type { ResponsesPublicWireResponse } from './wire-values.js';
import { inputItemToWire } from './input-items.js';

export function publicFidelityMetadata(decision: FidelityDecision | undefined): Record<string, unknown> {
  if (decision === undefined || (decision.policy !== 'best_effort' && !reportsAnswer(decision))) return {};
  return { [FIDELITY_METADATA_FIELD]: decision };
}

function reasoningToWire(value: NonNullable<CanonicalResponseRequest['reasoning']>, path: string): unknown {
  return mergeExtension({
    ...(value.mode !== undefined ? { mode: value.mode } : {}),
    ...(value.effort !== undefined ? { effort: value.effort } : {}),
    ...(value.summary !== undefined ? { summary: value.summary } : {}),
    ...(value.context !== undefined ? { context: value.context } : {}),
    ...(value.budgetTokens !== undefined ? { budget_tokens: value.budgetTokens } : {}),
  }, value, path);
}

function controlToWire(key: keyof CanonicalResponseRequest, value: unknown, path: string): unknown {
  if (key === 'text') return value === null ? null : textToWire(value as NonNullable<CanonicalResponseRequest['text']>, path);
  if (key === 'reasoning') return value === null ? null : reasoningToWire(value as NonNullable<CanonicalResponseRequest['reasoning']>, path);
  if (key === 'toolChoice') return value === null ? null : toolChoiceToWire(value as NonNullable<CanonicalResponseRequest['toolChoice']>);
  if (key === 'tools') return value === null ? null : (value as readonly ToolDefinition[]).map((tool, index) => toolToWire(tool, `${path}[${index}]`));
  if (key === 'promptCache') {
    if (value === null) return null;
    const cache = value as NonNullable<CanonicalResponseRequest['promptCache']>;
    return mergeExtension({
      ...(cache.key !== undefined ? { key: cache.key } : {}),
      ...(cache.retention !== undefined ? { retention: cache.retention } : {}),
      ...(cache.mode !== undefined ? { mode: cache.mode } : {}),
      ...(cache.ttl !== undefined ? { ttl: cache.ttl } : {}),
    }, cache, path);
  }
  return value;
}

function unsupportedUsageDetail(
  details: NonNullable<Usage['inputTokensDetails']> | NonNullable<Usage['outputTokensDetails']>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  const record = details as Readonly<Record<string, unknown>>;
  const key = Object.keys(details).find((candidate) => candidate !== 'extensions'
    && record[candidate] !== undefined
    && record[candidate] !== 0
    && !allowed.has(candidate));
  if (key !== undefined || details.extensions !== undefined) {
    throw new FidelityError([{
      path: `${path}.${key ?? 'extensions'}`,
      feature: 'usage detail without a Responses wire carrier',
      fidelity: 'unsupported',
    }]);
  }
}

function inputUsageDetailsToWire(details: NonNullable<Usage['inputTokensDetails']>, path: string): Record<string, unknown> {
  unsupportedUsageDetail(details, new Set(['cachedTokens', 'cacheWriteTokens']), path);
  return {
    cached_tokens: details.cachedTokens ?? 0,
    cache_write_tokens: details.cacheWriteTokens ?? 0,
  };
}

function outputUsageDetailsToWire(
  details: NonNullable<Usage['outputTokensDetails']>,
  outputTokens: number,
  path: string,
): Record<string, unknown> {
  unsupportedUsageDetail(details, new Set(['reasoningTokens', 'answerTokens']), path);
  const reasoningTokens = details.reasoningTokens ?? 0;
  if (details.answerTokens !== undefined && details.answerTokens !== outputTokens - reasoningTokens) {
    throw new FidelityError([{
      path: `${path}.answerTokens`,
      feature: 'answer token detail not recoverable from Responses output and reasoning totals',
      fidelity: 'unsupported',
      reason: `expected ${outputTokens - reasoningTokens} from outputTokens - reasoningTokens`,
    }]);
  }
  return { reasoning_tokens: reasoningTokens };
}

// Both details objects are always emitted, with 0 for a count the upstream did
// not report: OpenAI's SDKs type them as required on `ResponseUsage`.
function usageToWire(usage: Usage): Record<string, unknown> {
  return mergeExtension({
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    input_tokens_details: inputUsageDetailsToWire(usage.inputTokensDetails ?? {}, '$.usage.inputTokensDetails'),
    output_tokens_details: outputUsageDetailsToWire(usage.outputTokensDetails ?? {}, usage.outputTokens, '$.usage.outputTokensDetails'),
  }, usage, '$.usage');
}

function responseIssues(result: ModelInvocationResult): FidelityIssue[] {
  const coordinate = result.coordinates[0];
  if (result.responses.length !== 1 || result.coordinates.length !== 1 || coordinate?.responseIndex !== 0 || coordinate.inputIndex !== 0 || coordinate.candidateIndex !== 0) {
    return [{ path: '$.responses', feature: 'multiple response coordinates', fidelity: 'unsupported', reason: 'Responses public egress requires exactly one (0,0) response' }];
  }
  return [];
}

function incompleteDetails(response: CanonicalResponse): JsonObject | null | undefined {
  if (response.incompleteDetails !== undefined) return response.incompleteDetails;
  if (response.status !== 'incomplete') return undefined;
  const reason = response.termination?.nativeReason
    ?? (response.termination?.reason === 'length' ? 'max_output_tokens' : response.termination?.reason === 'content_filter' ? 'content_filter' : undefined);
  return reason === undefined ? undefined : { reason };
}

export function encodeCanonicalResponsesResponse(
  result: ModelInvocationResult,
  context: IngressRequestContext,
  options: ResponsesEgressOptions = {},
): ResponsesPublicWireResponse {
  if (context.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.ingress.dialect', feature: context.dialect, fidelity: 'unsupported' }]);
  assertModelInvocationResult(result);
  const issues = responseIssues(result);
  if (issues.length > 0) throw new FidelityError(issues);
  const response = result.responses[0] as CanonicalResponse;
  const details = incompleteDetails(response);
  const controls: Record<string, unknown> = {};
  const responseControlKeys = [
    ['tools', 'tools'], ['temperature', 'temperature'], ['topP', 'top_p'], ['maxOutputTokens', 'max_output_tokens'],
    ['toolChoice', 'tool_choice'], ['parallelToolCalls', 'parallel_tool_calls'], ['maxToolCalls', 'max_tool_calls'],
    ['text', 'text'], ['reasoning', 'reasoning'], ['metadata', 'metadata'], ['serviceTier', 'service_tier'],
    ['truncation', 'truncation'], ['conversation', 'conversation'], ['store', 'store'], ['background', 'background'],
    ['prompt', 'prompt'], ['user', 'user'], ['include', 'include'], ['modalities', 'modalities'], ['audio', 'audio'],
  ] as const satisfies readonly (readonly [keyof CanonicalResponseRequest, string])[];
  for (const [key, wireKey] of responseControlKeys) {
    const value = response[key];
    if (value !== undefined) controls[wireKey] = controlToWire(key, value, `$.responses[0].${key}`);
  }
  if (response.logprobs !== undefined && response.logprobs !== null && response.logprobs.topLogprobs !== undefined) {
    controls['top_logprobs'] = response.logprobs.topLogprobs;
  }
  const wire = {
    id: response.id,
    object: 'response',
    created_at: response.createdAt,
    ...(response.completedAt !== undefined ? { completed_at: response.completedAt } : {}),
    model: response.model,
    status: response.status,
    output: response.output.map((item, index) => outputItemToWire(item, `$.responses[0].output[${index}]`, options)),
    ...(response.usage !== undefined ? { usage: response.usage === null ? null : usageToWire(response.usage) } : {}),
    ...(response.error !== undefined ? { error: response.error === null ? null : mergeExtension({
      code: response.error.code,
      message: response.error.message,
      ...(response.error.param !== undefined ? { param: response.error.param } : {}),
    }, response.error, '$.responses[0].error') } : {}),
    ...(details !== undefined ? { incomplete_details: details } : {}),
    ...(response.instructions !== undefined ? { instructions: typeof response.instructions === 'string' || response.instructions === null ? response.instructions : response.instructions.map((item, index) => inputItemToWire(item, `$.instructions[${index}]`)) } : {}),
    ...(response.previousResponseId !== undefined ? { previous_response_id: response.previousResponseId } : {}),
    ...controls,
    ...publicFidelityMetadata(result.fidelity ?? result.invocation?.fidelity),
  };
  return mergeExtension(wire, response, '$.responses[0]');
}
