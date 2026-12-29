import {
  type CanonicalResponseRequest,
  type PublicIngressContext,
  type CanonicalInvocationRequest,
  type FidelityIssue,
  assertCanonicalInvocationRequest,
} from '@tokedex/core/ir';
import { assertWireRequestBounds, WireParseError } from '../../shared/errors.js';
import { withoutInertFields, type InertFields } from '../../shared/inert-fields.js';
import { object, string, exactJson } from './wire-values.js';
import { decodeItems, textFromWire, reasoningFromWire } from './input-items.js';
import { extensionFor } from './content-parts.js';
import { decodeTool, toolChoiceFromWire } from './tools.js';

const DIRECT_CONTROLS = new Map<string, keyof CanonicalResponseRequest>([
  ['background', 'background'], ['store', 'store'], ['previous_response_id', 'previousResponseId'],
  ['conversation', 'conversation'], ['prompt', 'prompt'], ['truncation', 'truncation'],
  ['context_management', 'contextManagement'], ['user', 'user'],
  ['parallel_tool_calls', 'parallelToolCalls'], ['max_tool_calls', 'maxToolCalls'], ['temperature', 'temperature'],
  ['top_p', 'topP'], ['max_output_tokens', 'maxOutputTokens'],
  ['include', 'include'], ['metadata', 'metadata'], ['service_tier', 'serviceTier'], ['modalities', 'modalities'],
  ['audio', 'audio'], ['seed', 'seed'],
]);

const PUBLIC_REQUEST_KEYS = new Set([
  'model', 'input', 'instructions', 'stream', 'stream_options', 'tools', ...DIRECT_CONTROLS.keys(),
  'text', 'reasoning', 'tool_choice',
  'top_logprobs', 'prompt_cache_key', 'prompt_cache_retention', 'prompt_cache_options',
  'moderation', 'safety_identifier',
]);

// `store: false` is not here: OpenAI stores a response unless told not to.
const INERT_FIELDS: InertFields = {
  background: [null, false], context_management: [null, []], include: [null, []], metadata: [null, {}], modalities: [null, ['text']],
  moderation: [null], prompt_cache_key: [null], prompt_cache_retention: [null], reasoning: [null, {}], safety_identifier: [null],
  service_tier: [null, 'auto'],
};

/** A null member of `reasoning` asks for nothing, and so does `reasoning` with no other member. */
function askedOf(body: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const reasoning = body['reasoning'];
  return withoutInertFields(typeof reasoning !== 'object' || reasoning === null || Array.isArray(reasoning) ? body
    : { ...body, reasoning: Object.fromEntries(Object.entries(reasoning).filter(([, member]) => member !== null)) }, INERT_FIELDS);
}

export function decodeCanonicalResponsesRequest(
  body: unknown,
  context: PublicIngressContext,
): { readonly value: CanonicalInvocationRequest; readonly warnings: readonly FidelityIssue[] } {
  assertWireRequestBounds(body);
  if (context.request.dialect !== 'openai.responses') throw new WireParseError('Responses public ingress requires openai.responses context');
  const value = askedOf(object(body, '$'));
  const model = string(value['model'], '$.model');
  if (model === '') throw new WireParseError('$.model: expected a non-empty string');
  const input = typeof value['input'] === 'string'
    ? value['input']
    : value['input'] === undefined
      ? []
      : decodeItems(value['input'], context.sensitiveValues, '$.input');
  const request: Record<string, unknown> = { model, input, fidelity: context.request.fidelityPolicy };
  if (value['instructions'] === null || typeof value['instructions'] === 'string') request['instructions'] = value['instructions'];
  else if (Array.isArray(value['instructions'])) request['instructions'] = decodeItems(value['instructions'], context.sensitiveValues, '$.instructions');
  if (value['stream'] === null || typeof value['stream'] === 'boolean') request['stream'] = value['stream'];
  if (value['stream_options'] === null) request['streamOptions'] = null;
  else if (value['stream_options'] !== undefined) {
    const options = object(value['stream_options'], '$.stream_options');
    const residual = extensionFor(options, new Set(['include_obfuscation', 'include_usage']));
    if (residual !== undefined) throw new WireParseError(`$.stream_options: unsupported fields ${Object.keys(residual).join(', ')}`);
    request['streamOptions'] = {
      ...(Object.prototype.hasOwnProperty.call(options, 'include_obfuscation') ? { includeObfuscation: exactJson(options['include_obfuscation'], '$.stream_options.include_obfuscation') } : {}),
      ...(Object.prototype.hasOwnProperty.call(options, 'include_usage') ? { includeUsage: exactJson(options['include_usage'], '$.stream_options.include_usage') } : {}),
    };
  }
  if (value['tools'] === null) request['tools'] = null;
  else if (Array.isArray(value['tools'])) request['tools'] = value['tools'].map((entry, index) => decodeTool(entry, context.sensitiveValues, `$.tools[${index}]`));
  for (const [wireKey, canonicalKey] of DIRECT_CONTROLS) {
    if (Object.prototype.hasOwnProperty.call(value, wireKey)) request[canonicalKey] = exactJson(value[wireKey], `$.${wireKey}`);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'text')) request['text'] = textFromWire(value['text'], '$.text');
  if (Object.prototype.hasOwnProperty.call(value, 'reasoning')) request['reasoning'] = reasoningFromWire(value['reasoning'], '$.reasoning');
  if (Object.prototype.hasOwnProperty.call(value, 'tool_choice')) request['toolChoice'] = toolChoiceFromWire(value['tool_choice'], '$.tool_choice');
  // A null top_logprobs is OpenAI's unset default: it asks for no logprobs.
  const topLogprobs = value['top_logprobs'] ?? undefined;
  const include = request['include'];
  if (topLogprobs !== undefined && (typeof topLogprobs !== 'number' || !Number.isFinite(topLogprobs))) {
    throw new WireParseError('$.top_logprobs: expected a finite number or null');
  }
  if (topLogprobs !== undefined || (Array.isArray(include) && include.includes('message.output_text.logprobs'))) {
    request['logprobs'] = { enabled: true, ...(topLogprobs === undefined ? {} : { topLogprobs }) };
  }
  const promptCache: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(value, 'prompt_cache_key')) promptCache['key'] = value['prompt_cache_key'];
  if (Object.prototype.hasOwnProperty.call(value, 'prompt_cache_retention')) promptCache['retention'] = value['prompt_cache_retention'];
  if (value['prompt_cache_options'] !== undefined && value['prompt_cache_options'] !== null) {
    const options = object(value['prompt_cache_options'], '$.prompt_cache_options');
    if (Object.prototype.hasOwnProperty.call(options, 'mode')) promptCache['mode'] = options['mode'];
    if (Object.prototype.hasOwnProperty.call(options, 'ttl')) promptCache['ttl'] = options['ttl'];
    const residual = extensionFor(options, new Set(['mode', 'ttl']));
    if (residual !== undefined) promptCache['extensions'] = { 'openai.responses': residual };
  } else if (value['prompt_cache_options'] === null) {
    throw new WireParseError('$.prompt_cache_options: expected an object when present');
  }
  if (Object.keys(promptCache).length > 0) request['promptCache'] = promptCache;
  const openai: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(value, 'moderation')) openai['moderation'] = exactJson(value['moderation'], '$.moderation');
  if (Object.prototype.hasOwnProperty.call(value, 'safety_identifier')) openai['safetyIdentifier'] = value['safety_identifier'];
  if (Object.keys(openai).length > 0) request['providerOptions'] = { openai };
  const extension = extensionFor(value, PUBLIC_REQUEST_KEYS);
  if (extension !== undefined) request['extensions'] = { 'openai.responses': extension };
  const invocation: CanonicalInvocationRequest = {
    request: request as unknown as CanonicalResponseRequest,
    ingress: context.request,
  };
  assertCanonicalInvocationRequest(invocation);
  return { value: invocation, warnings: [] };
}
