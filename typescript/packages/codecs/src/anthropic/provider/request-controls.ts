import { type CanonicalResponseRequest, type FidelityIssue, type FidelityPolicy, FidelityError, type JsonValue, type ProviderProfile, toolArgumentsKey } from '@tokedex/core/ir';
import { translatesAnthropicWebSearch } from './custom-tools.js';
import type { AnthropicThinking } from './thinking.js';
import { resolveAnthropicMaxOutputTokens } from '../max-output-tokens.js';

export function anthropicToolChoice(request: CanonicalResponseRequest, policy: FidelityPolicy): Record<string, unknown> | undefined {
  let choice: Record<string, unknown> | undefined;
  if (request.toolChoice != null) {
    if (typeof request.toolChoice === 'string') choice = { type: request.toolChoice === 'required' ? 'any' : request.toolChoice };
    else if (request.toolChoice.type === 'web_search' && translatesAnthropicWebSearch(request, policy)) choice = { type: 'tool', name: 'web_search' };
    else if ((request.toolChoice.type === 'function' || request.toolChoice.type === 'custom') && request.toolChoice.name !== undefined) choice = { type: 'tool', name: request.toolChoice.name };
    else throw new FidelityError([{ path: '$.toolChoice', feature: request.toolChoice.type, fidelity: 'unsupported' }]);
  }
  if (request.parallelToolCalls != null && request.tools != null && request.tools.length > 0) {
    choice ??= { type: 'auto' };
    // Structured output forces a single call regardless of parallelToolCalls.
    const structured = request.text?.format?.type === 'json_schema';
    if (choice['type'] !== 'none') choice = { ...choice, disable_parallel_tool_use: structured || !request.parallelToolCalls };
  }
  return choice;
}

export function anthropicMetadata(request: CanonicalResponseRequest): Record<string, string> | undefined {
  const metadata = request.metadata ?? undefined;
  if (metadata !== undefined && Object.keys(metadata).some((key) => key !== 'user_id')) {
    throw new FidelityError([{ path: '$.metadata', feature: 'Anthropic metadata keys other than user_id', fidelity: 'unsupported' }]);
  }
  const metadataUser = metadata?.['user_id'];
  if (metadataUser !== undefined && request.user != null && metadataUser !== request.user) {
    throw new FidelityError([{ path: '$.user', feature: 'conflicting Anthropic metadata.user_id', fidelity: 'unsupported' }]);
  }
  const userId = request.user ?? metadataUser;
  return userId == null ? undefined : { user_id: userId };
}

/** An effort or a format in Claude's own options that is not the one the request asks for. */
export function outputConfigIssues(request: CanonicalResponseRequest): readonly FidelityIssue[] {
  const config = request.providerOptions?.anthropic?.outputConfig;
  const effort = request.reasoning?.effort;
  const format = request.text?.format;
  const asked: Readonly<Record<string, JsonValue | undefined>> = {
    // Claude is sent its lowest effort for `minimal`, and none for `none`.
    effort: effort == null || effort === 'none' ? undefined : effort === 'minimal' ? 'low' : effort,
    format: format?.type === 'json_schema' ? { type: 'json_schema', schema: format.schema } : undefined,
  };
  // The order of an object's members says nothing.
  const same = (left: JsonValue, right: JsonValue): boolean => toolArgumentsKey(JSON.stringify(left)) === toolArgumentsKey(JSON.stringify(right));
  return Object.entries(asked).flatMap(([key, value]): readonly FidelityIssue[] => {
    const own = config?.[key];
    if (value === undefined || own == null || same(own, value)) return [];
    return [{ path: `$.providerOptions.anthropic.outputConfig.${key}`, feature: `conflicting output_config.${key}`, fidelity: 'unsupported', reason: `Messages takes one ${key}, and the request asks for another.` }];
  });
}

export function hasSyntheticStructuredOutput(request: CanonicalResponseRequest, profile: ProviderProfile): boolean {
  return request.text?.format?.type === 'json_schema'
    && profile.capabilities['structured_output'] === 'lossless_transform';
}

export function syntheticStructuredOutputPlan(request: CanonicalResponseRequest): {
  readonly tools: readonly Record<string, unknown>[];
  readonly toolChoice: Record<string, unknown>;
} | undefined {
  const format = request.text?.format;
  if (format?.type !== 'json_schema') return undefined;
  return {
    tools: [{
      name: format.name,
      description: format.description ?? 'Use this tool to emit a response that matches the provided JSON schema.',
      input_schema: format.schema,
      ...(format.strict != null ? { strict: format.strict } : {}),
    }],
    toolChoice: { type: 'tool', name: format.name, disable_parallel_tool_use: true },
  };
}

export function resolveMaxOutputTokens(
  request: CanonicalResponseRequest,
  thinking: AnthropicThinking | undefined,
  ceiling: number | undefined,
): number {
  return resolveAnthropicMaxOutputTokens({
    model: request.model,
    stated: request.maxOutputTokens,
    ...(thinking?.['type'] === 'enabled' && typeof thinking['budget_tokens'] === 'number'
      ? { thinkingBudget: thinking['budget_tokens'] }
      : {}),
    ...(ceiling === undefined ? {} : { ceiling }),
  });
}
