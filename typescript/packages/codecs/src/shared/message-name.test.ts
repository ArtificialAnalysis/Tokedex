import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type InputItem,
  type ProviderRequestAnalysis,
} from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { encodeAnthropicRequest } from '../anthropic/provider/encode-request.js';
import { BEDROCK_CONVERSE_PROFILE, analyzeConverseRequest, encodeConverseRequest } from '../bedrock-converse/canonical.js';
import { COHERE_PROFILE, analyzeCohereRequest, encodeCohereRequest } from '../cohere/canonical.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { type OpenAiChatHostConventions } from '../openai-chat/provider/host-conventions.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';

const REQUEST: CanonicalResponseRequest = { model: 'target', maxOutputTokens: 64, input: [
  { type: 'message', role: 'system', name: 'fixture-lead', content: 'Be brief.' },
  { type: 'message', role: 'user', name: 'fixture-ana', content: 'Hi' },
  { type: 'message', role: 'assistant', assistantMessageId: 'a1', name: 'fixture-helper', content: [{ type: 'output_text', text: 'Hello', annotations: [] }] },
  { type: 'message', role: 'user', name: 'fixture-bo', content: 'Bye' },
] };
const EVERY_NAME = [0, 1, 2, 3].map((index) => `$.input[${index}].name`);

function egress(profile: Parameters<typeof providerEgressContext>[0]) {
  return providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport([], 'best_effort'), 'best_effort'), 1024);
}

const LEADING_ONLY: OpenAiChatHostConventions = { systemMessages: 'leading-only' };
const CLOSED: OpenAiChatHostConventions = { requestFields: { hostName: 'Closed Host', fields: ['model', 'messages', 'max_completion_tokens', 'tools'] } };

interface Target {
  readonly name: string;
  readonly provider: string;
  readonly paths: readonly string[];
  readonly analyze: (request: CanonicalResponseRequest, policy: FidelityPolicy) => ProviderRequestAnalysis;
  readonly encode: (request: CanonicalResponseRequest) => unknown;
}

const chat = (name: string, conventions: OpenAiChatHostConventions, paths: readonly string[]): Target => ({
  name, provider: 'openai', paths,
  analyze: (request, policy) => analyzeOpenAiChatRequest(request, undefined, policy, conventions),
  encode: (request) => encodeOpenAiChatRequest(request, egress(OPENAI_CHAT_PROFILE), conventions),
});

const TARGETS: readonly Target[] = [
  { name: 'Messages', provider: 'anthropic', paths: EVERY_NAME, analyze: (request, policy) => analyzeAnthropicRequest(request, undefined, policy), encode: (request) => encodeAnthropicRequest(request, egress(ANTHROPIC_MESSAGES_PROFILE)) },
  { name: 'Gemini', provider: 'google', paths: EVERY_NAME, analyze: (request, policy) => analyzeGeminiRequest(request, undefined, policy), encode: (request) => encodeGeminiRequest(request, egress(GEMINI_PROFILE)) },
  { name: 'Converse', provider: 'bedrock', paths: EVERY_NAME, analyze: (request, policy) => analyzeConverseRequest(request, undefined, policy), encode: (request) => encodeConverseRequest(request, egress(BEDROCK_CONVERSE_PROFILE)) },
  { name: 'Cohere', provider: 'cohere', paths: EVERY_NAME, analyze: (request, policy) => analyzeCohereRequest(request, undefined, policy), encode: (request) => encodeCohereRequest(request, egress(COHERE_PROFILE)) },
  { name: 'Responses', provider: 'openai', paths: EVERY_NAME, analyze: (request, policy) => analyzeResponsesRequest(request, undefined, policy), encode: (request) => encodeResponsesRequest(request, egress(OPENAI_RESPONSES_PROFILE)) },
  chat('a Chat host with a closed schema', CLOSED, EVERY_NAME),
  chat('a Chat host that takes one leading instruction', LEADING_ONLY, EVERY_NAME.slice(0, 1)),
];

describe.each(TARGETS)('message names sent to $name', ({ provider, paths, analyze, encode }) => {
  it('are left out and reported under best effort', () => {
    const report = analyze(REQUEST, 'best_effort');
    assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
    assert.deepEqual(report.degradations.map((entry) => [entry.code, entry.path]), [[`provider.degradation.${provider}.message_name_omitted`, '$.input']]);
    const sent = JSON.stringify(encode(REQUEST));
    for (const [index, item] of (REQUEST.input as readonly InputItem[]).entries()) {
      const name = item.type === 'message' ? item.name! : '';
      assert.equal(sent.includes(name), !paths.includes(`$.input[${index}].name`), `${name}: ${sent}`);
    }
  });

  it('refuse the target under strict, and only while a message has one', () => {
    const refused = analyze(REQUEST, 'strict');
    assert.equal(refused.fidelity, 'unsupported');
    assert.deepEqual(refused.issues.find((issue) => issue.feature === 'message name')?.relatedPaths, paths);
    const unnamed = (REQUEST.input as readonly InputItem[]).map((item): InputItem => {
      if (item.type !== 'message') return item;
      const { name: _name, ...rest } = item;
      return rest;
    });
    assert.notEqual(analyze({ ...REQUEST, input: unnamed }, 'strict').fidelity, 'unsupported');
  });
});

const REFUSAL: InputItem = { type: 'message', role: 'assistant', assistantMessageId: 'a2', content: [{ type: 'refusal', refusal: 'No.' }] };
const ORIGINAL: InputItem = { type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.test/a.png' }, detail: 'original' }] };
const STRICT_TOOL = { tools: [{ type: 'function', name: 'lookup', strict: true, parameters: { type: 'object', properties: {} } }] } as const;
const BETAS = { providerOptions: { anthropic: { betas: ['fixture-2025-01-01'] } } } as const;
const EDITS = { contextManagement: [{ type: 'compaction', compactThreshold: 1000 }] } as const;

it.each<[string, Partial<CanonicalResponseRequest>, readonly InputItem[], readonly string[]]>([
  ['Messages', {}, [REFUSAL], ['refusal', 'message name']],
  ['Messages', {}, [ORIGINAL], ['original image detail', 'message name']],
  ['Gemini', STRICT_TOOL, [REFUSAL], ['refusal', 'message name', 'strict tool schema']],
  ['Gemini', STRICT_TOOL, [ORIGINAL], ['message name', 'strict tool schema', 'original image detail']],
  ['Converse', { ...BETAS, ...EDITS }, [], ['Anthropic beta header', 'message name', 'contextManagement']],
  ['Cohere', { ...BETAS, ...EDITS }, [], ['Anthropic beta header', 'message name', 'contextManagement']],
  ['Responses', BETAS, [], ['Anthropic beta header', 'message name']],
  ['a Chat host with a closed schema', BETAS, [], ['Anthropic beta header', 'message name']],
])('a strict refusal from %s lists the message name in its place, case %#', (name, fields, items, features) => {
  const target = TARGETS.find((entry) => entry.name === name);
  assert.ok(target);
  const report = target.analyze({ ...REQUEST, ...fields, input: [...REQUEST.input as readonly InputItem[], ...items] }, 'strict');
  assert.deepEqual(report.issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.feature), features);
});

it.each(TARGETS.filter((target) => target.paths === EVERY_NAME))('$name is not sent the empty message that only names a turn of tool calls', ({ provider, analyze, encode }) => {
  const turn = (named: boolean): CanonicalResponseRequest => ({ model: 'target', maxOutputTokens: 64, input: [
    { type: 'message', role: 'user', content: 'Look it up.' },
    ...(named ? [{ type: 'message', role: 'assistant', assistantMessageId: 'a1', name: 'fixture-helper', content: [] } as const] : []),
    { type: 'function_call', assistantMessageId: 'a1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{"key":"a"}' },
    { type: 'function_call_output', callId: 'call_1', output: 'found' },
  ], tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } } } }] });
  const lost = (named: boolean) => analyze(turn(named), 'best_effort').degradations.map((entry) => entry.code as string).sort();
  assert.deepEqual(lost(true), [...lost(false), `provider.degradation.${provider}.message_name_omitted`].sort());
  assert.deepEqual(encode(turn(true)), encode(turn(false)));
});

it('message names reach a Chat host with an open schema and are not reported', () => {
  const report = analyzeOpenAiChatRequest(REQUEST, undefined, 'strict');
  assert.deepEqual(report.issues.filter((issue) => issue.feature === 'message name'), []);
  const { messages } = encodeOpenAiChatRequest(REQUEST, egress(OPENAI_CHAT_PROFILE)) as { readonly messages: readonly { readonly name?: string }[] };
  assert.deepEqual(messages.map((message) => message.name), ['fixture-lead', 'fixture-ana', 'fixture-helper', 'fixture-bo']);
});

describe.each(TARGETS)('tool result names sent to $name', ({ provider, analyze, encode }) => {
  const answered = (name?: string): CanonicalResponseRequest => ({ model: 'target', maxOutputTokens: 64, input: [
    { type: 'message', role: 'user', content: 'Look it up.' },
    { type: 'function_call', assistantMessageId: 'a1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{"key":"a"}' },
    { type: 'function_call_output', callId: 'call_1', output: 'found', ...(name === undefined ? {} : { name }) },
  ], tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } } } }] });
  const issues = (name: string | undefined, policy: FidelityPolicy, feature: string) => analyze(answered(name), policy).issues
    .filter((issue) => issue.feature === feature).map((issue) => [issue.code, issue.fidelity, issue.relatedPaths]);

  it('are noted when they repeat the name of the call, which carries it', () => {
    for (const policy of ['best_effort', 'strict'] as const) {
      assert.deepEqual(issues('lookup', policy, 'tool result name'), [[`provider.${provider}.tool_result_name_implied`, 'native', ['$.input[2].name']]]);
      assert.deepEqual(issues('lookup', policy, 'message name'), []);
      assert.deepEqual(issues(undefined, policy, 'tool result name'), []);
    }
    assert.deepEqual(encode(answered('lookup')), encode(answered()));
  });

  it('are left out and reported, or refused under strict, when they name anything else', () => {
    const report = analyze(answered('catalogue'), 'best_effort');
    assert.ok(report.degradations.some((entry) => entry.code === `provider.degradation.${provider}.message_name_omitted`));
    assert.deepEqual(encode(answered('catalogue')), encode(answered()));
    assert.equal(analyze(answered('catalogue'), 'strict').fidelity, 'unsupported');
    assert.deepEqual(issues('catalogue', 'strict', 'message name').map(([, , paths]) => paths), [['$.input[2].name']]);
  });
});

it('Gemini is sent the name of a result whose call the request leaves out', () => {
  const request: CanonicalResponseRequest = { model: 'target', input: [{ type: 'function_call_output', callId: 'call_1', name: 'lookup', output: 'found' }] };
  assert.deepEqual(analyzeGeminiRequest(request, undefined, 'strict').issues.filter((issue) => /name/u.test(issue.feature)), []);
  assert.ok(JSON.stringify(encodeGeminiRequest(request, egress(GEMINI_PROFILE))).includes('"name":"lookup"'));
});
