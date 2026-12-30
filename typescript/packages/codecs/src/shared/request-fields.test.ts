// No codec leaves out a field of the request without saying so. Every provider
// API is held to the same rule, so each case runs on all of them.
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError, fidelityDecision, fidelityReport, providerEgressContext,
  type CanonicalResponseRequest, type FidelityPolicy, type ProviderProfile, type ProviderRequestAnalysis,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { encodeAnthropicRequest } from '../anthropic/provider/encode-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { BEDROCK_CONVERSE_PROFILE, analyzeConverseRequest, encodeConverseRequest } from '../bedrock-converse/canonical.js';
import { COHERE_PROFILE, analyzeCohereRequest, encodeCohereRequest } from '../cohere/canonical.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';

interface Target {
  /** The name its raw fields go by in `extensions`. */
  readonly namespace: string;
  readonly analyze: (request: CanonicalResponseRequest, policy?: FidelityPolicy) => ProviderRequestAnalysis;
  readonly encode: (request: CanonicalResponseRequest) => unknown;
}

const egress = (profile: ProviderProfile) => providerEgressContext(
  profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport([], 'best_effort'), 'best_effort'), 1024,
);
const TARGETS: Readonly<Record<string, Target>> = {
  Chat: { namespace: 'openai.chat', analyze: (request, policy = 'best_effort') => analyzeOpenAiChatRequest(request, undefined, policy), encode: (request) => encodeOpenAiChatRequest(request, egress(OPENAI_CHAT_PROFILE)) },
  Responses: { namespace: 'openai.responses', analyze: (request, policy = 'best_effort') => analyzeResponsesRequest(request, undefined, policy), encode: (request) => encodeResponsesRequest(request, egress(OPENAI_RESPONSES_PROFILE)) },
  Messages: { namespace: 'anthropic.messages', analyze: (request, policy = 'best_effort') => analyzeAnthropicRequest(request, undefined, policy), encode: (request) => encodeAnthropicRequest(request, egress(ANTHROPIC_MESSAGES_PROFILE)) },
  Gemini: { namespace: 'google.gemini', analyze: (request, policy = 'best_effort') => analyzeGeminiRequest(request, undefined, policy), encode: (request) => encodeGeminiRequest(request, egress(GEMINI_PROFILE)) },
  Converse: { namespace: 'bedrock.converse', analyze: (request, policy = 'best_effort') => analyzeConverseRequest(request, undefined, policy), encode: (request) => encodeConverseRequest(request, egress(BEDROCK_CONVERSE_PROFILE)) },
  Cohere: { namespace: 'cohere.chat', analyze: (request, policy = 'best_effort') => analyzeCohereRequest(request, undefined, policy), encode: (request) => encodeCohereRequest(request, egress(COHERE_PROFILE)) },
};

type Fields = Readonly<Record<string, unknown>>;
const REQUEST: CanonicalResponseRequest = {
  model: 'target', maxOutputTokens: 64, reasoning: {}, text: { format: { type: 'text' } },
  tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
  input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Go.' }] },
    { type: 'function_call', assistantMessageId: 'a1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', callId: 'call_1', output: 'found' },
  ],
};
/** Each part of the request that has fields of its own: its path, and the keys that lead to it. */
const NODES: Readonly<Record<string, readonly (string | number)[]>> = {
  '$': [], '$.reasoning': ['reasoning'], '$.text': ['text'], '$.tools[0]': ['tools', 0],
  '$.input[0]': ['input', 0], '$.input[0].content[0]': ['input', 0, 'content', 0], '$.input[1]': ['input', 1], '$.input[2]': ['input', 2],
};

/** The request with these fields on one of its parts. */
function withFields(path: string, fields: Fields): CanonicalResponseRequest {
  const request = structuredClone(REQUEST);
  let node: object = request;
  for (const key of NODES[path]!) node = Reflect.get(node, key) as object;
  Object.assign(node, fields);
  return request;
}

/** What the target refuses, whether its analysis says so or its encoder does. */
function refused(target: Target, request: CanonicalResponseRequest): readonly string[] {
  const named = target.analyze(request).issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.path);
  if (named.length > 0) return named;
  try {
    target.encode(request);
    return [];
  } catch (error) {
    if (error instanceof FidelityError) return error.issues.map((issue) => issue.path);
    throw error;
  }
}

describe.each(Object.entries(TARGETS))('a request sent to %s', (name, target) => {
  it('is served as it stands', () => {
    assert.deepEqual(refused(target, REQUEST), []);
  });

  it.each(Object.keys(NODES))('has a field no codec knows yet sent or refused by name at %s', (path) => {
    const request = withFields(path, { fieldAddedLater: 'a value' });
    const paths = refused(target, request);
    // A Responses tool goes as it was written.
    if (name === 'Responses' && paths.length === 0) assert.ok(JSON.stringify(target.encode(request)).includes('a value'), path);
    else assert.ok(paths.includes(`${path}.fieldAddedLater`), JSON.stringify(paths));
  });

  it.each(Object.keys(NODES))('has a raw field of its own API sent, reported or refused by name at %s', (path) => {
    const raw = (value: string | null): CanonicalResponseRequest => withFields(path, { extensions: { [target.namespace]: { fixture_field: value } } });
    const request = raw('raw value');
    const paths = refused(target, request);
    if (paths.length > 0) return assert.ok(!path.startsWith('$.input') && paths.some((entry) => entry.startsWith(`${path}.extensions`)), JSON.stringify(paths));
    const body = target.encode(request);
    if (JSON.stringify(body).includes('raw value')) return;
    // The conversation goes without it, and the report names it. Strict refuses.
    assert.deepEqual(body, target.encode(REQUEST));
    const reported = `${path.replace(/\[\d+\]/gu, '[*]')}.fixture_field`;
    assert.deepEqual(target.analyze(request).degradations.filter((loss) => loss.relatedPaths?.includes(reported)).map((loss) => loss.path), ['$.input'], path);
    const strict = (asked: CanonicalResponseRequest) => target.analyze(asked, 'strict').issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => [issue.path, issue.relatedPaths]);
    assert.deepEqual(strict(request), [...strict(REQUEST), ['$.input', [reported]]]);
    assert.deepEqual(strict(raw(null)), strict(REQUEST));
  });

  it('is served as it stands when it asks for the automatic service tier', () => {
    const request: CanonicalResponseRequest = { ...REQUEST, serviceTier: 'auto' };
    for (const policy of ['strict', 'best_effort'] as const) assert.equal(target.analyze(request, policy).fidelity, target.analyze(REQUEST, policy).fidelity);
    const { service_tier: tier, ...body } = target.encode(request) as Fields;
    assert.ok(tier === undefined || tier === 'auto', String(tier));
    assert.deepEqual(body, target.encode(REQUEST));
  });

  // What an API does without being told, and a setting left to it, are no reason to refuse.
  const NOTHING: Readonly<Record<string, Partial<CanonicalResponseRequest>>> = {
    'a usual value': { background: false, candidateCount: 1, modalities: ['text'], truncation: 'disabled', include: [], logitBias: {}, contextManagement: [], logprobs: { enabled: false } },
    'null for a whole setting': { background: null, candidateCount: null, modalities: null, promptCache: null, text: null },
    'null inside a setting': {
      reasoning: { effort: null, summary: null, context: null, budgetTokens: null, display: null }, promptCache: { key: null, retention: null, mode: null, ttl: null },
      providerOptions: { openai: { moderation: null, prediction: null, safetyIdentifier: null } },
    },
  };
  it.each(Object.entries(NOTHING).flatMap(([what, settings]) => Object.entries(settings).map(([setting, value]) => [setting, what, value] as const)))('serves %s with %s, under strict too', (setting, _what, value) => {
    const request = { ...REQUEST, [setting]: value };
    for (const policy of ['strict', 'best_effort'] as const) {
      const asked = target.analyze(request, policy), plain = target.analyze(REQUEST, policy);
      assert.deepEqual([asked.fidelity, asked.degradations], [plain.fidelity, plain.degradations]);
    }
    assert.doesNotThrow(() => target.encode(request));
  });

  it('refuses no raw field of a prompt cache hint', () => {
    const hint = { retention: 'in_memory' } as const;
    const plain = target.analyze({ ...REQUEST, promptCache: hint });
    const raw = target.analyze({ ...REQUEST, promptCache: { ...hint, extensions: { [target.namespace]: { fixture_field: 1 } } } });
    const unsupported = (analysis: ProviderRequestAnalysis) => analysis.issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.path);
    assert.deepEqual(unsupported(raw), unsupported(plain));
    assert.deepEqual(raw.degradations, plain.degradations);
  });
});

it("sends Claude's search tool the caller's location, and refuses the controls it has no name for", () => {
  const search = (tool: Fields, stream = false): CanonicalResponseRequest => ({ ...withFields('$', { tools: [{ type: 'web_search', ...tool }] }), input: 'Go.', stream });
  const messages = TARGETS['Messages']!;
  const userLocation = { type: 'approximate', country: 'US', city: 'Austin' };
  const sent = (tool: Fields) => (messages.encode(search(tool)) as { readonly tools: unknown }).tools;
  const plain = { type: 'web_search_20250305', name: 'web_search' };
  for (const stream of [false, true]) assert.deepEqual(refused(messages, search({ userLocation }, stream)), []);
  assert.deepEqual(sent({ userLocation }), [{ ...plain, user_location: userLocation }]);
  for (const nothing of [{ userLocation: null }, { extensions: undefined }]) assert.deepEqual(sent(nothing), [plain]);
  const limited = { extensions: { 'anthropic.messages': { max_uses: 2 } } };
  assert.deepEqual(sent({ userLocation, ...limited }), [{ ...plain, max_uses: 2, user_location: userLocation }]);
  assert.deepEqual(refused(messages, search({ filters: { allowed_domains: ['example.com'] } })), ['$.tools[0].filters']);
  assert.deepEqual(refused(messages, search({ searchContextSize: 'low' })), ['$.tools[0].searchContextSize']);
});

describe('a raw field a Chat host is sent', () => {
  const raw = (fields: Fields, more: Fields = {}): CanonicalResponseRequest => withFields('$', { providerOptions: { other: { openai: fields } }, ...more });

  it('goes beside the fields the request sets', () => {
    assert.partialDeepStrictEqual(TARGETS['Chat']!.encode(raw({ fixture_field: { innerName: 1 } })), { model: 'target', fixture_field: { innerName: 1 } });
  });

  it('is refused by name when it would replace one of them', () => {
    for (const field of ['model', 'messages', 'tools']) assert.deepEqual(refused(TARGETS['Chat']!, raw({ [field]: 'other' })), [`$.providerOptions.other.openai.${field}`]);
  });

  it('cannot take the usage from a stream, which every client asks for', () => {
    assert.deepEqual(refused(TARGETS['Chat']!, raw({ stream_options: { include_usage: false } }, { stream: true, streamOptions: { includeUsage: true } })), ['$.providerOptions.other.openai.stream_options']);
  });
});

it.each([
  { api: 'openai', analyze: analyzeOpenAiChatRequest },
  { api: 'anthropic', analyze: analyzeAnthropicRequest },
])('reports a raw $api stream option that contradicts the call, and refuses it under strict', ({ api, analyze }) => {
  const path = `$.providerOptions.other.${api}.stream`;
  for (const streaming of [false, true]) {
    const found = (stream: boolean, policy: 'strict' | 'best_effort') => analyze({ ...withFields('$', { providerOptions: { other: { [api]: { stream } } } }), stream: streaming }, undefined, policy)
      .issues.filter((issue) => issue.feature === 'raw stream field').map((issue) => [issue.code, issue.path, issue.fidelity]);
    assert.deepEqual(found(!streaming, 'best_effort'), [[`provider.${api}.raw_stream_omitted`, path, 'lossless_transform']]);
    assert.deepEqual(found(!streaming, 'strict'), [[undefined, path, 'unsupported']]);
    assert.deepEqual([...found(streaming, 'best_effort'), ...found(streaming, 'strict')], []);
  }
});

it('reports the automatic reasoning summary that Messages has no field for, and refuses it under strict', () => {
  const request: CanonicalResponseRequest = { ...REQUEST, reasoning: { summary: 'auto' } };
  assert.deepEqual(TARGETS['Messages']!.analyze(request).degradations.map((loss) => [loss.code, loss.path]), [['provider.degradation.anthropic.reasoning_summary_omitted', '$.reasoning.summary']]);
  assert.equal(analyzeAnthropicRequest(request).fidelity, 'unsupported');
  // A model with only a manual budget summarizes its thinking by default, so nothing is lost there.
  const wire = { midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'absent', outputEffort: 'absent', disabledThinking: 'accepted' } as const;
  const manual = analyzeAnthropicRequest(request, undefined, 'strict', wire);
  assert.notEqual(manual.fidelity, 'unsupported');
  assert.deepEqual(manual.issues.filter((issue) => issue.path === '$.reasoning.summary'), []);
  // One that takes a budget without honouring it makes no such promise.
  assert.equal(analyzeAnthropicRequest(request, undefined, 'strict', { ...wire, thinkingBudget: 'ignored' }).fidelity, 'unsupported');
});

it('reports a raw prompt cache field on Messages, where the hint becomes a plain cache marker', () => {
  const hinted = (extensions: NonNullable<CanonicalResponseRequest['extensions']>): CanonicalResponseRequest => ({ ...REQUEST, promptCache: { extensions } });
  const raw = hinted({ 'anthropic.messages': { fixture_field: 1, unset: null } });
  assert.deepEqual(refused(TARGETS['Messages']!, raw), []);
  assert.deepEqual(TARGETS['Messages']!.encode(raw), TARGETS['Messages']!.encode(hinted({})));
  const noted = TARGETS['Messages']!.analyze(raw).issues.filter((issue) => issue.feature === 'raw prompt cache field');
  assert.deepEqual(noted.map((issue) => [issue.code, issue.path]), [['provider.anthropic.cache_field_omitted', '$.promptCache.extensions.anthropic.messages.fixture_field']]);
});

it('refuses token ids on Converse, which takes messages', () => {
  const inputs: readonly CanonicalResponseRequest['input'][] = [{ type: 'token_ids', tokenIds: [1, 2] }];
  for (const input of inputs) assert.ok(refused(TARGETS['Converse']!, { ...REQUEST, input }).includes('$.input'), JSON.stringify(input));
});
