import {
  type CanonicalResponseRequest,
  type ProviderRequestAnalysis,
  type ProviderEgressContext,
  type ProviderProfile,
  type FidelityPolicy,
  FidelityError,
  type InputItem,
} from '@tokedex/core/ir';
import { type ResponsesInlineFiles, inputItem, type CompiledResponsesCacheBreakpointPolicy, carriesNoReasoning } from './request-content.js';
import { inputItemToWire as publicInputItemToWire } from '../public/input-items.js';
import {
  analyzeResponsesRequestWithCachePolicy,
  CONTROL_KEYS,
  UNSUPPORTED_CONTROLS,
  carriesForeignContextManagement,
  carriesRefusedMetadata,
  responsesPlaces,
  takesCaller,
} from './analyze-request.js';
import { compiledCacheControls } from './cache-breakpoints.js';
import { tool } from './request-tools.js';
import { snake } from '../../shared/wire.js';
import { holdsOnlyAName } from '../../shared/message-name.js';
import { withoutCaller } from '../../shared/tool-caller.js';
import { carriedConversation } from '../../shared/conversation-details.js';
import { controlToWire } from './request-controls.js';
import { mergeExtension } from '../wire-common.js';
import { gatewaySignature } from './foreign-signatures.js';
import { withInstructionItemsInInput } from './instruction-items.js';

export type OpenAiResponsesBody = Readonly<Record<string, unknown>>;

export function encodeResponsesRequest(
  request: CanonicalResponseRequest,
  context: ProviderEgressContext,
  inlineFiles?: ResponsesInlineFiles,
): OpenAiResponsesBody {
  return encodeResponsesRequestWithCachePolicy(request, context, undefined, inlineFiles);
}

// The gateway receives public reasoning handles and envelopes, then decides
// which of them the selected provider may receive.
const gatewayInputItem: typeof inputItem = (item, index, context) => {
  // It takes a tool call's signature and a tool result's error flag too.
  const signature = item.type === 'function_call' ? gatewaySignature(item) : undefined;
  if (signature !== undefined) return { ...inputItem(item, index, context) as object, extra_content: { google: { thought_signature: signature } } };
  if (item.type === 'function_call_output' && item.isError != null) return { ...gatewayInputItem({ ...item, isError: null }, index, context) as object, is_error: item.isError };
  if ((item.type === 'message' || item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && item.name !== undefined) return { ...inputItem(item, index, context) as object, name: item.name };
  if (item.type !== 'reasoning' && item.type !== 'item_reference') return inputItem(item, index, context);
  const wire = publicInputItemToWire(item, `$.input[${index}]`) as Record<string, unknown>;
  if (item.type === 'reasoning' && item.idSource === 'router') delete wire['id'];
  return wire;
};

/** Encode a helper request to the public Responses endpoint on a Tokedex gateway. */
export const gatewayResponsesRequestCodec = {
  analyze(request: CanonicalResponseRequest, profile: ProviderProfile, policy: FidelityPolicy = 'strict'): ProviderRequestAnalysis {
    return analyzeResponsesRequestWithCachePolicy(request, profile, policy, undefined, gatewayInputItem);
  },
  encode(request: CanonicalResponseRequest, context: ProviderEgressContext) {
    return encodeResponsesRequestWithCachePolicy(request, context, undefined, undefined, gatewayInputItem);
  },
};

/** Compiled-only encoding; direct Responses encoding remains cache-denying. */
export function encodeCompiledResponsesRequest(
  request: CanonicalResponseRequest,
  context: ProviderEgressContext,
  cachePolicy: CompiledResponsesCacheBreakpointPolicy,
): OpenAiResponsesBody {
  return encodeResponsesRequestWithCachePolicy(compiledCacheControls(request, cachePolicy, context.fidelity.policy).request, context, cachePolicy);
}

function encodeResponsesRequestWithCachePolicy(
  asked: CanonicalResponseRequest,
  context: ProviderEgressContext,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  inlineFiles?: ResponsesInlineFiles,
  encodeItem: typeof inputItem = inputItem,
): OpenAiResponsesBody {
  const report = analyzeResponsesRequestWithCachePolicy(asked, context.profile, context.fidelity.policy, cachePolicy, encodeItem);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues, 'request');
  const request = withInstructionItemsInInput(encodeItem === inputItem ? carriedConversation(asked, context.profile, context.fidelity.policy, responsesPlaces(context.profile)) : asked);
  const result: Record<string, unknown> = {
    model: request.model,
    input: typeof request.input === 'string' ? request.input : (request.input as readonly InputItem[]).filter((item) => (item.type !== 'context_compaction' || item.encryptedContent !== undefined) && !carriesNoReasoning(item) && (encodeItem === gatewayInputItem || !holdsOnlyAName(item))).map((item, index) => encodeItem(takesCaller(context.profile) ? item : withoutCaller(item), index, context, cachePolicy, inlineFiles)),
    ...(typeof request.instructions === 'string' ? { instructions: request.instructions } : {}),
    ...(request.stream === true ? { stream: true } : {}),
    ...(request.streamOptions?.includeObfuscation != null ? { stream_options: { include_obfuscation: request.streamOptions.includeObfuscation } } : {}),
    ...(request.tools != null ? { tools: request.tools.map((entry, index) => tool(entry, index, context)) } : {}),
  };
  for (const key of CONTROL_KEYS) {
    const value = request[key];
    if (value === undefined || value === null || key === 'candidateCount' || key === 'include' || key === 'logprobs' || key === 'promptCache' || UNSUPPORTED_CONTROLS.includes(key)) continue;
    if (key === 'contextManagement' && carriesForeignContextManagement(request)) continue;
    if (key === 'metadata' && carriesRefusedMetadata(request, context.profile)) continue;
    result[snake(key)] = controlToWire(key, value);
  }
  if (request.promptCache !== undefined && request.promptCache !== null) {
    if (request.promptCache.key !== undefined) result['prompt_cache_key'] = request.promptCache.key;
    if (request.promptCache.retention !== undefined) result['prompt_cache_retention'] = request.promptCache.retention;
    const promptCacheOptions: Record<string, unknown> = {};
    if (request.promptCache.mode != null) promptCacheOptions['mode'] = request.promptCache.mode;
    if (request.promptCache.ttl != null) promptCacheOptions['ttl'] = request.promptCache.ttl;
    const options = mergeExtension(promptCacheOptions, request.promptCache, '$.promptCache');
    if (Object.keys(options).length > 0) result['prompt_cache_options'] = options;
  }
  const include = [...(request.include ?? [])];
  if (request.logprobs?.enabled === true && !include.includes('message.output_text.logprobs')) include.push('message.output_text.logprobs');
  if (include.length > 0) result['include'] = include;
  if (request.logprobs?.topLogprobs != null) result['top_logprobs'] = request.logprobs.topLogprobs;
  const openai = request.providerOptions?.openai;
  if (openai?.moderation != null) result['moderation'] = openai.moderation;
  if (openai?.safetyIdentifier != null) result['safety_identifier'] = openai.safetyIdentifier;
  return mergeExtension(result, request, '$');
}
