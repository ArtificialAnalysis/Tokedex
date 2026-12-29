import type { RefinementCtx } from 'zod';
import type { CanonicalResponse, ModelInvocationResult, Usage } from './response.js';
import type { CanonicalResponseRequest } from './request.js';
import type { CanonicalStreamEvent, ModelStreamEvent } from './stream-events.js';
import type { InputItem, OutputItem } from './items.js';
import type { ToolChoiceTarget } from './tools.js';

function declaredToolMatches(request: CanonicalResponseRequest, target: ToolChoiceTarget): boolean {
  return request.tools?.some((tool) => {
    if (target.type === 'function' || target.type === 'custom') {
      return tool.type === target.type && tool.name === target.name;
    }
    if (target.type === 'mcp') {
      return tool.type === 'mcp' && tool.serverLabel === target.serverLabel;
    }
    return tool.type === target.type;
  }) ?? false;
}

function issue(ctx: RefinementCtx, path: readonly (string | number)[], message: string): void {
  ctx.addIssue({ code: 'custom', path: [...path], message });
}

function rejectExplicitUndefined(value: unknown, ctx: RefinementCtx, path: readonly (string | number)[] = []): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => rejectExplicitUndefined(entry, ctx, [...path, index]));
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) issue(ctx, [...path, key], 'must be omitted instead of set to undefined');
    else rejectExplicitUndefined(entry, ctx, [...path, key]);
  }
}

function refineAssistantMessageGroups(
  items: readonly (InputItem | OutputItem)[],
  ctx: RefinementCtx,
  path: readonly (string | number)[],
): void {
  const closed = new Set<string>();
  let current: string | undefined;
  items.forEach((item, index) => {
    const assistantMessageId = 'assistantMessageId' in item ? item.assistantMessageId : undefined;
    if (item.type === 'tool_search_output' && item.execution !== 'server' && assistantMessageId !== undefined) {
      issue(ctx, [...path, index, 'assistantMessageId'], 'only a provider-executed tool search output belongs to an assistant message');
    }
    if (assistantMessageId === current) return;
    if (current !== undefined) closed.add(current);
    current = assistantMessageId;
    if (assistantMessageId !== undefined && closed.has(assistantMessageId)) {
      issue(ctx, [...path, index, 'assistantMessageId'], 'assistant message group members must be contiguous');
    }
  });
}

/** Semantic constraints that cannot be expressed by the request's structural object schema. */
export function refineCanonicalResponseRequest(value: CanonicalResponseRequest, ctx: RefinementCtx): void {
  rejectExplicitUndefined(value, ctx);
  if (Array.isArray(value.input)) refineAssistantMessageGroups(value.input, ctx, ['input']);
  if (value.previousResponseId !== undefined && value.previousResponseId !== null &&
      value.conversation !== undefined && value.conversation !== null) {
    issue(ctx, [], 'previousResponseId and conversation are mutually exclusive');
  }
  if (value.candidateCount !== undefined && value.candidateCount !== null &&
      (!Number.isInteger(value.candidateCount) || value.candidateCount < 1)) {
    issue(ctx, ['candidateCount'], 'must be a positive integer');
  }
  if (value.logprobs?.topLogprobs !== undefined && value.logprobs.topLogprobs !== null && !value.logprobs.enabled) {
    issue(ctx, ['logprobs', 'topLogprobs'], 'requires logprobs.enabled');
  }
  if (value.audio !== undefined && value.audio !== null && !value.modalities?.includes('audio')) {
    issue(ctx, ['audio'], 'requires the audio modality');
  }
  const choice = value.toolChoice;
  if (choice !== undefined && choice !== null && typeof choice !== 'string') {
    const targets = choice.type === 'allowed_tools' ? choice.tools : [choice];
    targets.forEach((target, index) => {
      if (!declaredToolMatches(value, target)) {
        issue(ctx, choice.type === 'allowed_tools' ? ['toolChoice', 'tools', index] : ['toolChoice'],
          'must name a declared tool');
      }
    });
  }
}

/** Zod refinement that adds issues when usage totals or token detail counts are inconsistent. */
export function refineUsage(value: Usage, ctx: RefinementCtx): void {
  if (value.totalTokens !== value.inputTokens + value.outputTokens) {
    issue(ctx, ['totalTokens'], 'must equal inputTokens + outputTokens');
  }
  const cachedTokens = value.inputTokensDetails?.cachedTokens ?? 0;
  const cacheWriteTokens = value.inputTokensDetails?.cacheWriteTokens ?? 0;
  if (Object.values(value.inputTokensDetails ?? {}).some((detail) => typeof detail === 'number' && detail > value.inputTokens)) {
    issue(ctx, ['inputTokensDetails'], 'each input detail must be a subset of inputTokens');
  }
  if (cachedTokens + cacheWriteTokens > value.inputTokens) {
    issue(ctx, ['inputTokensDetails'], 'cache token details must be subsets of inputTokens');
  }
  const reasoningTokens = value.outputTokensDetails?.reasoningTokens ?? 0;
  const answerTokens = value.outputTokensDetails?.answerTokens ?? 0;
  const acceptedPredictionTokens = value.outputTokensDetails?.acceptedPredictionTokens ?? 0;
  const rejectedPredictionTokens = value.outputTokensDetails?.rejectedPredictionTokens ?? 0;
  if (Object.values(value.outputTokensDetails ?? {}).some((detail) => typeof detail === 'number' && detail > value.outputTokens)) {
    issue(ctx, ['outputTokensDetails'], 'each output detail must be a subset of outputTokens');
  }
  if (reasoningTokens + answerTokens > value.outputTokens) {
    issue(ctx, ['outputTokensDetails'], 'reasoning and answer token details must be subsets of outputTokens');
  }
  if (acceptedPredictionTokens + rejectedPredictionTokens > value.outputTokens) {
    issue(ctx, ['outputTokensDetails'], 'accepted and rejected prediction token details must be subsets of outputTokens');
  }
}

/** Router-owned response identity constraints layered on the structural response schema. */
export function refineCanonicalResponse(value: CanonicalResponse, ctx: RefinementCtx): void {
  rejectExplicitUndefined(value, ctx);
  refineAssistantMessageGroups(value.output, ctx, ['output']);
  const ids = new Set<string>();
  value.output.forEach((item, index) => {
    if (ids.has(item.id)) issue(ctx, ['output', index, 'id'], 'must be unique');
    ids.add(item.id);
  });
}

/** Event-local identity constraints; sequence-wide ordering remains the accumulator's responsibility. */
export function refineCanonicalStreamEvent(value: CanonicalStreamEvent, ctx: RefinementCtx): void {
  rejectExplicitUndefined(value, ctx);
  if (value.type.startsWith('response.') && 'response' in value && value.response.id !== value.responseId) {
    issue(ctx, ['responseId'], 'must equal response.id');
  }
  const deltaTypes = new Set<CanonicalStreamEvent['type']>([
    'response.output_text.delta',
    'response.refusal.delta',
    'response.reasoning_text.delta',
    'response.reasoning_summary_text.delta',
    'response.audio.delta',
    'response.audio.transcript.delta',
    'response.function_call_arguments.delta',
    'response.custom_tool_call_input.delta',
    'response.mcp_call_arguments.delta',
    'response.code_interpreter_call_code.delta',
  ]);
  if (deltaTypes.has(value.type) && (!('delta' in value) || value.delta === undefined)) {
    issue(ctx, ['delta'], 'is required for delta events');
  }
  if ((value.type === 'response.output_text.done'
      || value.type === 'response.reasoning_text.done'
      || value.type === 'response.reasoning_summary_text.done')
    && value.text === undefined) {
    issue(ctx, ['text'], 'is required for text done events');
  }
  if (value.type === 'response.refusal.done' && value.refusal === undefined) {
    issue(ctx, ['refusal'], 'is required for refusal done events');
  }
  if ((value.type === 'response.function_call_arguments.done'
      || value.type === 'response.custom_tool_call_input.done'
      || value.type === 'response.mcp_call_arguments.done'
      || value.type === 'response.code_interpreter_call_code.done')
    && value.value === undefined) {
    issue(ctx, ['value'], 'is required for tool payload done events');
  }
  if (value.type === 'response.function_call_arguments.done') {
    if (value.name === undefined) issue(ctx, ['name'], 'is required for function-call arguments done');
  } else if ('name' in value && value.name !== undefined) {
    issue(ctx, ['name'], 'is only valid for function-call arguments done');
  }
}

/** Batch coordinate constraints layered on the structural invocation envelope. */
export function refineModelInvocationResult(value: ModelInvocationResult, ctx: RefinementCtx): void {
  rejectExplicitUndefined(value, ctx);
  if (value.responses.length !== value.coordinates.length) {
    issue(ctx, ['coordinates'], 'must contain one coordinate per response');
  }
  if (value.responses.length > 1 && value.invocation === undefined) {
    issue(ctx, ['invocation'], 'is required for a multi-response invocation');
  }
  if (value.responses.length > 1) {
    value.responses.forEach((response, index) => {
      if (response.usage !== undefined && response.usage !== null) {
        issue(ctx, ['responses', index, 'usage'], 'aggregate usage belongs to invocation');
      }
    });
  }
  const coordinates = new Set<string>();
  value.coordinates.forEach((coordinate, index) => {
    if (coordinate.responseIndex !== index) {
      issue(ctx, ['coordinates', index, 'responseIndex'], 'must equal its response index');
    }
    const key = `${coordinate.inputIndex}:${coordinate.candidateIndex}`;
    if (coordinates.has(key)) issue(ctx, ['coordinates', index], 'must be unique');
    coordinates.add(key);
  });
}

/** Zod refinement for a model stream event: rejects explicit undefined members and checks invocation terminals. */
export function refineModelStreamEvent(value: ModelStreamEvent, ctx: RefinementCtx): void {
  rejectExplicitUndefined(value, ctx);
  if (value.event.type === 'invocation.completed') {
    if (value.event.sequenceNumber !== 0) issue(ctx, ['event', 'sequenceNumber'], 'must be 0 for an invocation terminal');
    if (value.event.result.invocation === undefined) issue(ctx, ['event', 'result', 'invocation'], 'is required for an invocation terminal');
    if (value.event.result.responses.length !== 0 || value.event.result.coordinates.length !== 0) {
      issue(ctx, ['event', 'result'], 'invocation terminal must not carry candidate responses or coordinates');
    }
    if (value.event.result.extensions === undefined || Object.keys(value.event.result.extensions).length === 0) {
      issue(ctx, ['event', 'result', 'extensions'], 'must contain codec-owned terminal metadata');
    }
  }
}
