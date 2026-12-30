import { type CanonicalResponseRequest, type ProviderEgressContext, FidelityError } from '@tokedex/core/ir';
import { type OpenAiChatHostConventions, closedSchemaReason, OMITTED_STREAM_OPTIONS } from './host-conventions.js';
import { analyzeOpenAiChatRequest, encodeTextFormat, openAiRequestOptionsBody } from './analyze-request.js';
import { openAiChatPassthroughBags, passthroughPath } from '../../shared/passthrough.js';
import { namedChoiceAsRequired, encodeTool, encodeToolChoice } from './tools.js';
import { chatPlaces, encodeMessages } from './messages.js';
import { carriedConversation } from '../../shared/conversation-details.js';

export type OpenAiChatCanonicalBody = Readonly<Record<string, unknown>>;

export function encodeOpenAiChatRequest(request: CanonicalResponseRequest, context: ProviderEgressContext, conventions: OpenAiChatHostConventions = {}): OpenAiChatCanonicalBody {
  const { maxTokensField = 'max_completion_tokens' } = conventions;
  const profile = context.profile;
  const report = analyzeOpenAiChatRequest(request, profile, context.fidelity.policy, conventions);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues);
  request = carriedConversation(request, profile, context.fidelity.policy, chatPlaces(conventions));
  const forced = namedChoiceAsRequired(request, conventions);
  const body: Record<string, unknown> = {
    model: request.model,
    messages: encodeMessages(request, conventions),
    ...(request.temperature != null ? { temperature: request.temperature } : {}),
    ...(request.topP != null ? { top_p: request.topP } : {}),
    ...(request.maxOutputTokens != null ? { [maxTokensField]: request.maxOutputTokens } : {}),
    ...(request.stop != null ? { stop: request.stop } : {}),
    ...(request.stream === true ? { stream: true } : {}),
    ...(request.stream === true && request.streamOptions?.includeUsage != null && conventions.omitStreamOptions !== true
      ? { stream_options: { include_usage: request.streamOptions.includeUsage } }
      : {}),
    ...(request.tools != null ? { tools: request.tools.flatMap((tool, index) => forced === undefined || ((tool.type === 'function' || tool.type === 'custom') && tool.name === forced) ? [encodeTool(tool, index, conventions, context.fidelity.policy)] : []) } : {}),
    ...(request.toolChoice != null ? { tool_choice: forced === undefined ? encodeToolChoice(request.toolChoice, conventions) : 'required' } : {}),
    ...(request.text?.format != null ? { response_format: encodeTextFormat(request.text.format) } : {}),
    ...(conventions.separateReasoningField === undefined ? {} : { [conventions.separateReasoningField]: true }),
    ...(request.reasoning?.effort === 'none' && conventions.disableThinkingSwitch ? { enable_thinking: false }
      : request.reasoning?.effort === 'none' && conventions.reasoningOffByDefault ? {}
      : request.reasoning?.effort != null ? { reasoning_effort: request.reasoning.effort } : {}),
    ...(request.seed != null ? { [conventions.seedField ?? 'seed']: request.seed } : {}),
    ...(request.logprobs != null ? { logprobs: request.logprobs.enabled, ...(request.logprobs.topLogprobs != null ? { top_logprobs: request.logprobs.topLogprobs } : {}) } : {}),
    ...(request.parallelToolCalls != null && request.tools != null ? { parallel_tool_calls: request.parallelToolCalls } : {}),
    ...(request.candidateCount != null ? { n: request.candidateCount } : {}),
    ...(request.frequencyPenalty != null ? { frequency_penalty: request.frequencyPenalty } : {}),
    ...(request.presencePenalty != null ? { presence_penalty: request.presencePenalty } : {}),
    ...(request.logitBias != null ? { logit_bias: request.logitBias } : {}),
    ...(request.user != null ? { user: request.user } : {}),
    ...openAiRequestOptionsBody(request, conventions),
  };
  for (const bag of openAiChatPassthroughBags(request, profile?.provider ?? 'openai')) {
    for (const key of Object.keys(bag.values)) if (key in body && conventions.passthroughWins !== true) throw new FidelityError([{ path: passthroughPath(bag, key), feature: 'canonical field override', fidelity: 'unsupported' }]);
    Object.assign(body, bag.values);
  }
  // The request analysis refuses what it can name; this holds the rest of the body to the schema too.
  const schema = conventions.requestFields;
  if (schema !== undefined) {
    const stray = Object.keys(body).filter((key) => !schema.fields.includes(key));
    if (stray.length > 0) throw new FidelityError(stray.map((key) => ({ path: '$', feature: `request field ${key}`, fidelity: 'unsupported' as const, reason: closedSchemaReason(schema) })));
  }
  if (conventions.omitStreamOptions === true && 'stream_options' in body) throw new FidelityError([{ path: '$', feature: 'request field stream_options', fidelity: 'unsupported', reason: OMITTED_STREAM_OPTIONS }]);
  return body;
}
