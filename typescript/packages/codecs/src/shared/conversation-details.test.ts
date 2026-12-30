import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import {
  FidelityError, fidelityDecision, fidelityReport, providerEgressContext,
  type CanonicalResponseRequest, type FidelityPolicy, type InputItem, type ProviderEgressContext, type ProviderProfile, type ProviderRequestAnalysis,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { encodeAnthropicRequest } from '../anthropic/provider/encode-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { analyzeConverseRequest, BEDROCK_CONVERSE_PROFILE, encodeConverseRequest } from '../bedrock-converse/canonical.js';
import { analyzeCohereRequest, COHERE_PROFILE, encodeCohereRequest } from '../cohere/canonical.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { analyzeXaiResponsesRequest, encodeXaiResponsesRequest, XAI_RESPONSES_PROFILE } from '../responses/xai.js';
import { withoutCacheBreakpoints, conversationAsText } from './conversation-details.js';

type Analyze = (request: CanonicalResponseRequest, profile: ProviderProfile, policy: FidelityPolicy) => ProviderRequestAnalysis;
type Encode = (request: CanonicalResponseRequest, context: ProviderEgressContext) => unknown;
const TARGETS: Readonly<Record<string, readonly [ProviderProfile, Analyze, Encode]>> = {
  chat: [OPENAI_CHAT_PROFILE, analyzeOpenAiChatRequest, encodeOpenAiChatRequest],
  messages: [ANTHROPIC_MESSAGES_PROFILE, analyzeAnthropicRequest, encodeAnthropicRequest],
  gemini: [GEMINI_PROFILE, analyzeGeminiRequest, encodeGeminiRequest],
  converse: [BEDROCK_CONVERSE_PROFILE, analyzeConverseRequest, encodeConverseRequest],
  cohere: [COHERE_PROFILE, analyzeCohereRequest, encodeCohereRequest],
  responses: [OPENAI_RESPONSES_PROFILE, analyzeResponsesRequest, encodeResponsesRequest],
  xai: [XAI_RESPONSES_PROFILE, analyzeXaiResponsesRequest, encodeXaiResponsesRequest],
};

const said = (...content: Extract<InputItem, { type: 'message'; role: 'assistant' }>['content'] & readonly unknown[]): InputItem => ({ type: 'message', role: 'assistant', assistantMessageId: 'a1', content });
const conversation = (item: InputItem, fields: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest => ({
  model: 'fixture-model', maxOutputTokens: 100, input: [{ type: 'message', role: 'user', content: 'First.' }, item, { type: 'message', role: 'user', content: 'Next.' }], ...fields,
});
const cited = { type: 'output_text', text: 'It rained.', annotations: [{ type: 'url_citation', url: 'https://example.test/rain', title: 'Rain', startIndex: 0, endIndex: 10 }] } as const;
const search: InputItem = { type: 'web_search_call', id: 'ws_1', assistantMessageId: 'a1', status: 'completed', action: { type: 'search', query: 'rain', sources: [{ type: 'url', url: 'https://example.test/rain' }, { type: 'url', url: 'https://user:secret@example.test/' }] } };

/** A part of an earlier turn, the targets with no place for it, where it was, and the text of it they are sent. */
const DETAILS: Readonly<Record<string, readonly [item: InputItem, targets: readonly string[], place: string, sent?: string]>> = {
  "an assistant's refusal": [said({ type: 'refusal', refusal: 'I would rather not.' }), ['messages', 'gemini', 'converse', 'cohere'], '$.input[*].content[*]', 'I would rather not.'],
  'a cited page': [said(cited), ['chat', 'messages', 'gemini', 'converse', 'cohere'], '$.input[*].content[*]', 'https://example.test/rain'],
  "another provider's search": [search, ['chat', 'messages', 'gemini', 'converse', 'cohere', 'xai'], '$.input[*]', 'https://example.test/rain'],
  'reasoning in a message': [said({ type: 'reasoning_text', text: 'A thought.' }, { type: 'output_text', text: 'Done.', annotations: [] }), Object.keys(TARGETS).filter((target) => target !== 'gemini'), '$.input[*].content[*]', 'Done.'],
  "another API's own block": [{ type: 'opaque', id: 'item_1', dialect: 'fixture.api', nativeType: 'fixture', data: { type: 'fixture', secret: 'state' } }, Object.keys(TARGETS), '$.input[*]'],
};

describe.each(Object.entries(DETAILS))('%s in an earlier turn', (_name, [item, lacking, place, text]) => {
  test.each(lacking)('is left out for %s under best effort, which says where, and refused under strict', (target) => {
    const [profile, analyze, encode] = TARGETS[target]!;
    const context = (policy: FidelityPolicy) => providerEgressContext(profile, 'https://host.example/v1', undefined, fidelityDecision(profile, fidelityReport([], policy)));
    const report = analyze(conversation(item), profile, 'best_effort');
    assert.deepEqual(report.degradations?.filter((entry) => entry.feature === 'conversation detail').map((entry) => [entry.path, entry.relatedPaths]), [['$.input', [place]]]);
    const body = JSON.stringify(encode(conversation(item), context('best_effort')));
    if (text !== undefined) assert.ok(body.includes(text), body);
    assert.doesNotMatch(body, /secret/u);
    assert.equal(analyze(conversation(item), profile, 'strict').fidelity, 'unsupported');
    assert.throws(() => encode(conversation(item), context('strict')), FidelityError);
  });

  test.each(Object.keys(TARGETS).filter((target) => !lacking.includes(target)))('goes back whole to %s', (target) => {
    const [profile, analyze] = TARGETS[target]!;
    for (const policy of ['strict', 'best_effort'] as const) assert.deepEqual(analyze(conversation(item), profile, policy).degradations ?? [], []);
  });
});

test('a profile without the reviewed rule refuses under best effort too', () => {
  const profile: ProviderProfile = { ...COHERE_PROFILE, degradations: (COHERE_PROFILE.degradations ?? []).filter((rule) => !rule.code.endsWith('conversation_detail_omitted')) };
  assert.equal(analyzeCohereRequest(conversation(said({ type: 'refusal', refusal: 'No.' })), profile, 'best_effort').fidelity, 'unsupported');
});

test('a search or a tool call becomes text with its result, failure, order and cache mark', () => {
  const mark = { type: 'prompt_cache_breakpoint' as const, ttl: '1h' };
  const marked = { ...search, extensions: { 'anthropic.messages': { cache_control: { type: 'ephemeral', ttl: '1h' } } } } as InputItem;
  const input: InputItem[] = [
    marked,
    { type: 'function_call', assistantMessageId: 'a1', callId: 'c1', callIdSource: 'provider', name: 'lookup', arguments: '{"key":"a"}' },
    { type: 'function_call_output', callId: 'c1', output: [{ type: 'input_text', text: 'not found' }], isError: true },
  ];
  const { request, relatedPaths } = conversationAsText({ model: 'fixture-model', input }, () => true);
  assert.deepEqual(relatedPaths, ['$.input[*]']);
  assert.deepEqual(request.input, [
    { type: 'message', role: 'assistant', assistantMessageId: 'a1', content: [{ type: 'output_text', annotations: [], promptCacheBreakpoint: mark, text: 'Web search (completed): {"type":"search","query":"rain","urls":["https://example.test/rain"]}' }] },
    { type: 'message', role: 'assistant', assistantMessageId: 'a1', content: 'Tool call c1 (lookup): {"key":"a"}' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Tool result c1 (failed): ' }, { type: 'input_text', text: 'not found' }] },
  ]);
  const { status: _status, ...unsaid } = search;
  const ended = [unsaid, { ...input[1], promptCacheBreakpoint: mark } as InputItem, { ...input[2], promptCacheBreakpoint: mark } as InputItem];
  assert.deepEqual((conversationAsText({ model: 'fixture-model', input: ended }, () => true).request.input as readonly InputItem[]).map((item) => item.type === 'message' ? item.content : item.type), [
    'Web search (completed): {"type":"search","query":"rain","urls":["https://example.test/rain"]}',
    [{ type: 'output_text', text: 'Tool call c1 (lookup): {"key":"a"}', annotations: [], promptCacheBreakpoint: mark }],
    [{ type: 'input_text', text: 'Tool result c1 (failed): ' }, { type: 'input_text', text: 'not found', promptCacheBreakpoint: mark }],
  ]);
  const untouched = { model: 'fixture-model', input };
  assert.equal(conversationAsText(untouched, () => false).request, untouched);
  assert.doesNotMatch(JSON.stringify(withoutCacheBreakpoints(request)), /prompt_cache_breakpoint/u);
});

test('taking the cache marks out leaves a schema with a property of that name alone', () => {
  const mark = { type: 'prompt_cache_breakpoint' as const };
  const schema = { type: 'object', properties: { promptCacheBreakpoint: { type: 'string' } }, required: ['promptCacheBreakpoint'], additionalProperties: false };
  const tool = { type: 'function' as const, name: 'mark', parameters: schema };
  const part = { type: 'input_text' as const, text: 'Mark it.' };
  const plain: CanonicalResponseRequest = {
    model: 'fixture-model', input: [{ type: 'message', role: 'user', content: [part] }], tools: [tool, { type: 'namespace', config: { name: 'marks', tools: [tool] } }],
    text: { format: { type: 'json_schema', name: 'marks', schema } },
  };
  const marked: CanonicalResponseRequest = {
    ...plain, input: [{ type: 'message', role: 'user', content: [{ ...part, promptCacheBreakpoint: mark }] }],
    tools: [{ ...tool, promptCacheBreakpoint: mark }, { type: 'namespace', config: { name: 'marks', tools: [{ ...tool, promptCacheBreakpoint: mark }] } }],
  };
  assert.deepEqual(withoutCacheBreakpoints(marked), plain);
});
