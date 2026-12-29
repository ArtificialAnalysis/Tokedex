import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  createInvocationSecretRegistry, fidelityDecision, fidelityReport, providerEgressContext,
  type CanonicalResponseRequest, type FidelityPolicy, type IngressRequestContext, type InputItem, type ProviderProfile, type ProviderRequestAnalysis,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { analyzeConverseRequest } from '../bedrock-converse/canonical.js';
import { analyzeCohereRequest } from '../cohere/canonical.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { decodeCanonicalResponsesRequest } from '../responses/public/decode-request.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { analyzeXaiResponsesRequest } from '../responses/xai.js';

type Analyze = (request: CanonicalResponseRequest, policy: FidelityPolicy) => ProviderRequestAnalysis;
/** The provider APIs that have no field for what only Responses takes. */
const OTHERS: Readonly<Record<string, Analyze>> = {
  openai: (request, policy) => analyzeOpenAiChatRequest(request, undefined, policy),
  anthropic: (request, policy) => analyzeAnthropicRequest(request, undefined, policy),
  google: (request, policy) => analyzeGeminiRequest(request, undefined, policy),
  bedrock: (request, policy) => analyzeConverseRequest(request, undefined, policy),
};
const POLICIES = ['strict', 'best_effort'] as const;

const asked = { role: 'user', content: 'Hi' };
const call = { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' };
const result = { type: 'function_call_output', call_id: 'call_1', output: 'found' };
const tool = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
const PUBLIC: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01',
};
const decode = (fields: Readonly<Record<string, unknown>>): CanonicalResponseRequest => decodeCanonicalResponsesRequest(
  { model: 'fixture', max_output_tokens: 64, input: [asked], tools: [tool], ...fields }, { request: PUBLIC, sensitiveValues: createInvocationSecretRegistry() },
).value.request;
const bodyFor = (profile: ProviderProfile, request: CanonicalResponseRequest) => encodeResponsesRequest(request, providerEgressContext(
  profile, 'https://provider.test/v1/responses', undefined, fidelityDecision(profile, fidelityReport([], 'strict')),
));

const extra = { fixture_field: 'kept' };
type Places = readonly (readonly [path: string, fields: Readonly<Record<string, unknown>>])[];
/** The same unknown field at each level of a request, and where the refusal says it is. */
const SETTINGS: Places = [
  ['$', extra],
  ['$.text', { text: extra }],
  ['$.reasoning', { reasoning: extra }],
  ['$.tools[0]', { tools: [{ ...tool, ...extra }] }],
];
const CONVERSATION: Places = [
  ['$.instructions[0]', { instructions: [{ ...asked, ...extra }] }],
  ['$.input[0]', { input: [{ ...asked, ...extra }] }],
  ['$.input[0].content[0]', { input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi', ...extra }] }] }],
  ['$.input[1]', { input: [asked, { ...call, ...extra }, result] }],
  ['$.input[2]', { input: [asked, call, { ...result, ...extra }] }],
  ['$.input[2].output[0]', { input: [asked, call, { ...result, output: [{ type: 'input_text', text: 'found', ...extra }] }] }],
];

describe('a field only the Responses API may know', () => {
  it.each(CONVERSATION)('is reported by name at %s under best effort on every other provider API, and refused under strict', (path, fields) => {
    const request = decode(fields);
    const named = [`${path.replace(/\[\d+\]/gu, '[*]')}.fixture_field`];
    for (const [name, analyze] of [...Object.entries(OTHERS), ['cohere', (each: CanonicalResponseRequest, policy: FidelityPolicy) => analyzeCohereRequest(each, undefined, policy)] as const]) {
      const served = analyze(request, 'best_effort');
      assert.notEqual(served.fidelity, 'unsupported', `${name}: ${JSON.stringify(served.issues)}`);
      assert.deepEqual(served.degradations.filter((entry) => entry.feature === 'unknown field').map((entry) => [entry.code, entry.path, entry.relatedPaths]), [[`provider.degradation.${name}.unknown_field_omitted`, '$.input', named]]);
      const refused = analyze(request, 'strict').issues.filter((issue) => issue.feature === 'unknown field' && issue.fidelity === 'unsupported');
      assert.deepEqual(refused.map((issue) => [issue.path, issue.relatedPaths]), [['$.input', named]], name);
    }
  });

  it('is reported once however many messages carry it, and a long list or an odd name stays short', () => {
    const report = (items: readonly unknown[]) => OTHERS['google']!(decode({ input: items }), 'best_effort').degradations;
    assert.deepEqual(report(Array(500).fill({ ...asked, ...extra })).map((entry) => entry.relatedPaths), [['$.input[*].fixture_field']]);
    const many = report([{ ...asked, ...Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`field_${index}`, 1])) }]);
    assert.deepEqual(many.map((entry) => entry.relatedPaths?.length), [16]);
    assert.deepEqual(report([{ ...asked, 'naïve\nname': 1 }]).map((entry) => entry.relatedPaths), [['$.input[*].?']]);
  });

  it.each(SETTINGS)('is refused by name at %s on every other provider API', (path, fields) => {
    const request = decode(fields);
    for (const [name, analyze] of Object.entries(OTHERS)) for (const policy of POLICIES) {
      const report = analyze(request, policy);
      assert.equal(report.fidelity, 'unsupported', `${name} under ${policy}`);
      assert.ok(report.issues.some((issue) => issue.path === `${path}.extensions.openai.responses.fixture_field` && issue.fidelity === 'unsupported'), `${name} under ${policy}: ${JSON.stringify(report.issues)}`);
    }
  });

  it.each(SETTINGS)('is refused once at %s on Cohere, which reads the request through the Chat codec', (path, fields) => {
    const report = analyzeCohereRequest(decode(fields), undefined, 'best_effort');
    assert.deepEqual(report.issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.path), [`${path}.extensions.openai.responses.fixture_field`]);
  });

  it('is refused on a custom tool that xAI is sent as a function', () => {
    const report = analyzeXaiResponsesRequest(decode({ tools: [{ type: 'custom', name: 'patch', ...extra }] }), undefined, 'best_effort');
    assert.deepEqual(report.issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.path), ['$.tools[0].extensions.openai.responses.fixture_field']);
  });

  it('in the prompt cache options is refused on Claude, and goes with the options that others are not sent', () => {
    const request = decode({ prompt_cache_options: extra });
    for (const policy of POLICIES) {
      assert.deepEqual(OTHERS['anthropic']!(request, policy).issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.path), ['$.promptCache.extensions.openai.responses.fixture_field']);
    }
    const omits: Readonly<Record<string, Analyze>> = {
      google: OTHERS['google']!, bedrock: OTHERS['bedrock']!,
      cohere: (each, policy) => analyzeCohereRequest(each, undefined, policy), xai: (each, policy) => analyzeXaiResponsesRequest(each, undefined, policy),
    };
    for (const [name, analyze] of Object.entries(omits)) {
      assert.deepEqual(analyze(request, 'best_effort').degradations.map(({ path }) => path), ['$.promptCache'], name);
      assert.equal(analyze(request, 'strict').fidelity, 'unsupported', name);
    }
  });

  it.each([...SETTINGS, ['$.promptCache', { prompt_cache_options: extra }] as const, ...CONVERSATION, ['$.input[0]', { input: [{ type: 'item_reference', id: 'msg_1', ...extra }, asked] }] as const])('reaches a Responses host at %s', (path, fields) => {
    const request = decode(fields);
    assert.notEqual(analyzeResponsesRequest(request).fidelity, 'unsupported');
    assert.equal(JSON.stringify(bodyFor(OPENAI_RESPONSES_PROFILE, request)).split('"fixture_field":"kept"').length, 2, path);
  });

  it('asks for nothing when it is null, and Codex\'s label asks for nothing either', () => {
    for (const fields of [{ fixture_field: null }, { client_metadata: { session: 'fixture' } }]) for (const [name, analyze] of Object.entries(OTHERS)) {
      assert.notEqual(analyze(decode(fields), 'strict').fidelity, 'unsupported', name);
    }
  });

  it('cannot choose how the answer is delivered', () => {
    const request: CanonicalResponseRequest = { ...decode({}), extensions: { 'openai.responses': { stream: true } } };
    for (const analyze of [...Object.values(OTHERS), (each: CanonicalResponseRequest, policy: FidelityPolicy) => analyzeResponsesRequest(each, undefined, policy)]) for (const policy of POLICIES) {
      assert.ok(analyze(request, policy).issues.some((issue) => issue.path === '$.extensions.openai.responses.stream' && issue.fidelity === 'unsupported'));
    }
  });
});

describe('a raw field where nothing reads it', () => {
  const TARGETS: Readonly<Record<string, Analyze>> = {
    ...OTHERS,
    responses: (request, policy) => analyzeResponsesRequest(request, undefined, policy),
    xai: (request, policy) => analyzeXaiResponsesRequest(request, undefined, policy),
    cohere: (request, policy) => analyzeCohereRequest(request, undefined, policy),
  };
  const refused = (analyze: Analyze, fields: Partial<CanonicalResponseRequest>, policy: FidelityPolicy) =>
    analyze({ ...decode({}), ...fields }, policy).issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.path);
  const raw = { extensions: { 'openai.responses': { fixture_field: 1 } } };

  it('is refused in the settings that are sent field by field', () => {
    for (const [name, analyze] of Object.entries(TARGETS)) for (const policy of POLICIES) {
      // An option bag of another provider, and a setting the API has none of, are refused whole.
      const has = (paths: readonly string[], path: string) => paths.some((each) => path === each || path.startsWith(`${each}.`));
      for (const bag of ['openai', 'anthropic', 'google'] as const) {
        assert.ok(has(refused(analyze, { providerOptions: { [bag]: raw } }, policy), `$.providerOptions.${bag}.extensions`), `${name} ${bag}`);
      }
      assert.ok(has(refused(analyze, { providerOptions: raw }, policy), '$.providerOptions.extensions'), name);
    }
  });

  it('is let through when it asks for nothing', () => {
    for (const nothing of [{ extensions: {} }, { extensions: { 'openai.responses': { fixture_field: null } } }]) for (const [bag, name] of [['openai', 'responses'], ['openai', 'xai'], ['anthropic', 'anthropic'], ['google', 'google']] as const) {
      assert.deepEqual(refused(TARGETS[name]!, { providerOptions: { [bag]: nothing } }, 'strict'), [], name);
    }
  });

  it('is refused in the raw Chat fields, which no Chat Completions host is sent', () => {
    for (const policy of POLICIES) {
      assert.deepEqual(refused(TARGETS['openai']!, { extensions: { 'openai.chat': { seed: 7, user: null } } }, policy), ['$.extensions.openai.chat.seed']);
    }
  });

  it('cannot turn a Messages answer into a stream', () => {
    for (const stream of [false, true]) for (const policy of POLICIES) {
      assert.deepEqual(refused(TARGETS['anthropic']!, { stream, extensions: { 'anthropic.messages': { stream: true } } }, policy), ['$.extensions.anthropic.messages.stream']);
    }
  });
});

describe('the status of an item sent back', () => {
  const history = (status: string) => decode({ input: [asked, { ...call, status }, { ...result, status }, { type: 'message', id: 'msg_1', role: 'assistant', status, content: [{ type: 'output_text', text: 'Hi', annotations: [] }] }, asked] });
  const paths = ['$.input[1].status', '$.input[2].status', '$.input[3].status'];

  it('is noted where the provider has no field for it, when it says the item is unfinished', () => {
    for (const [name, analyze] of Object.entries(OTHERS)) for (const policy of POLICIES) {
      const noted = (status: string) => analyze(history(status), policy).issues.filter((issue) => issue.fidelity === 'native' && issue.code?.endsWith('.item_status_omitted') === true).map((issue) => [issue.code, issue.path]);
      for (const status of ['incomplete', 'in_progress']) assert.deepEqual(noted(status), paths.map((path) => [`provider.${name}.item_status_omitted`, path]), name);
      assert.deepEqual(noted('completed'), [], name);
    }
  });

  it('reaches the Responses hosts that take it, and is noted on the others', () => {
    const statuses = (profile: ProviderProfile, status: string) => (bodyFor(profile, history(status))['input'] as readonly Readonly<Record<string, unknown>>[]).map((item) => item['status']);
    const elsewhere: ProviderProfile = { ...OPENAI_RESPONSES_PROFILE, provider: 'fixture' };
    assert.deepEqual(statuses(OPENAI_RESPONSES_PROFILE, 'incomplete'), [undefined, 'incomplete', 'incomplete', 'incomplete', undefined]);
    assert.deepEqual(statuses(elsewhere, 'incomplete'), [undefined, undefined, undefined, 'incomplete', undefined]);
    // A call and its result are taken as completed without one.
    assert.deepEqual(statuses(OPENAI_RESPONSES_PROFILE, 'completed'), [undefined, undefined, undefined, 'completed', undefined]);
    const noted = (profile: ProviderProfile) => analyzeResponsesRequest(history('incomplete'), profile).issues.map((issue) => issue.path);
    assert.deepEqual([noted(OPENAI_RESPONSES_PROFILE), noted(elsewhere)], [[], paths.slice(0, 2)]);
  });
});

describe('conversation items in `instructions`', () => {
  const items: readonly InputItem[] = [
    { type: 'message', role: 'system', content: 'Be brief.' },
    { type: 'function_call', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', callId: 'call_1', output: 'found' },
  ];
  const input: readonly InputItem[] = [{ type: 'message', role: 'user', content: 'Go on.' }];
  const base: CanonicalResponseRequest = { model: 'fixture', input };

  it('open the input of a Responses host, whose own `instructions` takes only text', () => {
    assert.deepEqual(bodyFor(OPENAI_RESPONSES_PROFILE, { ...base, instructions: items }), bodyFor(OPENAI_RESPONSES_PROFILE, { ...base, input: [...items, ...input] }));
    assert.deepEqual((bodyFor(OPENAI_RESPONSES_PROFILE, { ...base, input: 'Go on.', instructions: items })['input'] as readonly unknown[]).length, 4);
    assert.equal(bodyFor(OPENAI_RESPONSES_PROFILE, { ...base, instructions: 'Be brief.' })['instructions'], 'Be brief.');
  });

  it('are refused beside a stored conversation, which would come between them and the input', () => {
    for (const stored of [{ previousResponseId: 'resp_1' }, { conversation: 'conv_1' }, { prompt: { id: 'pmpt_1' } }] satisfies readonly Partial<CanonicalResponseRequest>[]) {
      assert.equal(analyzeResponsesRequest({ ...base, ...stored, instructions: items }, undefined, 'best_effort').fidelity, 'unsupported', JSON.stringify(stored));
    }
  });

  it('hold no instruction that moves without a word', () => {
    const [instruction] = items;
    const said: InputItem = { type: 'message', role: 'user', content: 'Hi' };
    for (const request of [{ ...base, instructions: [said, instruction!] }, { ...base, instructions: [said], input: [instruction!, ...input] }, { ...base, input: [said, instruction!, ...input] }]) {
      for (const name of ['anthropic', 'google', 'bedrock'] as const) {
        const analyze = OTHERS[name]!;
        assert.deepEqual(analyze(request, 'best_effort').degradations.map((loss) => loss.code), [`provider.degradation.${name}.non_leading_instruction_hoisted`]);
        assert.equal(analyze(request, 'strict').fidelity, 'unsupported', name);
      }
    }
  });

  it('are reported where the caller wrote them', () => {
    const elsewhere: ProviderProfile = { ...OPENAI_RESPONSES_PROFILE, provider: 'fixture' };
    const unfinished = (list: readonly InputItem[]) => list.map((item) => item.type === 'function_call' ? { ...item, status: 'incomplete' as const } : item);
    const noted = (request: CanonicalResponseRequest) => analyzeResponsesRequest(request, elsewhere).issues.map((issue) => issue.path);
    assert.deepEqual(noted({ ...base, instructions: unfinished(items) }), ['$.instructions[1].status']);
    assert.deepEqual(noted({ ...base, instructions: items, input: [...input, ...unfinished(items)] }), ['$.input[2].status']);
  });
});
