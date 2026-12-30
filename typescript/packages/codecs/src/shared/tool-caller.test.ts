import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type InputItem,
  type JsonObject,
  type ProviderEgressContext,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { encodeAnthropicRequest } from '../anthropic/provider/encode-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { BEDROCK_CONVERSE_PROFILE, encodeConverseRequest } from '../bedrock-converse/canonical.js';
import { COHERE_PROFILE, encodeCohereRequest } from '../cohere/canonical.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';

type FunctionCall = Extract<InputItem, { readonly type: 'function_call' }>;
type Encode = (request: CanonicalResponseRequest, context: ProviderEgressContext) => unknown;

// The provider APIs with no field for what made a tool call. Responses is judged by host.
const TARGETS: readonly (readonly [api: string, profile: ProviderProfile, encode: Encode, state?: Pick<FunctionCall, 'providerState'>])[] = [
  ['Chat Completions', OPENAI_CHAT_PROFILE, encodeOpenAiChatRequest],
  ['Messages', ANTHROPIC_MESSAGES_PROFILE, encodeAnthropicRequest],
  // Gemini takes a call back under strict only with the signature it gave it.
  ['Gemini', GEMINI_PROFILE, encodeGeminiRequest, { providerState: [{ type: 'google.thought_signature', signature: 'c2ln', encoding: 'base64' }] }],
  ['Converse', BEDROCK_CONVERSE_PROFILE, encodeConverseRequest],
  ['Cohere', COHERE_PROFILE, encodeCohereRequest],
];

function request(call: JsonObject | undefined, output: JsonObject | undefined, state: Pick<FunctionCall, 'providerState'> = {}): CanonicalResponseRequest {
  const input: InputItem[] = [
    { type: 'message', role: 'user', content: 'Hi' },
    { type: 'function_call', assistantMessageId: 'a1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{}', ...state, ...(call && { caller: call }) },
    { type: 'function_call_output', callId: 'call_1', output: 'found', ...(output && { caller: output }) },
  ];
  return { model: 'fixture-model', maxOutputTokens: 100, input, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] };
}

for (const [api, profile, encode, state] of TARGETS) for (const policy of ['strict', 'best_effort'] satisfies readonly FidelityPolicy[]) {
  const context = providerEgressContext(profile, 'https://host.example/v1', undefined, fidelityDecision(profile, fidelityReport([], policy)));

  test(`${api} serves a call the model made itself without saying so, under ${policy}`, () => {
    const direct = { type: 'direct' };
    assert.deepEqual(encode(request(direct, direct, state), context), encode(request(undefined, undefined, state), context));
  });

  const program = { type: 'program', callerId: 'prog_1' };
  if (policy === 'best_effort') test(`${api} is sent a program's call without its caller, under ${policy}`, () => {
    assert.deepEqual(encode(request(program, program, state), context), encode(request(undefined, undefined, state), context));
  });
  else test(`${api} refuses a call or result that names a program, under ${policy}`, () => {
    assert.throws(() => encode(request(program, undefined, state), context), FidelityError);
    assert.throws(() => encode(request(undefined, program, state), context), FidelityError);
  });
}
