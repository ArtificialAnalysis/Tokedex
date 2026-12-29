import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import * as z from 'zod';
import {
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type ProviderRequestAnalysis,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { analyzeConverseRequest } from '../bedrock-converse/canonical.js';
import { analyzeCohereRequest } from '../cohere/canonical.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { decodeChatSdkRequest } from '../openai-chat/sdk/decode-request.js';
import { LEGACY_CHAT_SHAPE } from '../openai-chat/chat-scope.js';

const base: CanonicalResponseRequest = { model: 'target', maxOutputTokens: 64, input: 'Hi' };
type Analyze = (request: CanonicalResponseRequest, policy: FidelityPolicy) => ProviderRequestAnalysis;
const messages: Analyze = (request, policy) => analyzeAnthropicRequest(request, undefined, policy);
const gemini: Analyze = (request, policy) => analyzeGeminiRequest(request, undefined, policy);
const cohere: Analyze = (request, policy) => analyzeCohereRequest(request, undefined, policy);
const converse: Analyze = (request, policy) => analyzeConverseRequest(request, undefined, policy);

const notes = (report: ProviderRequestAnalysis) => report.issues.filter((issue) => issue.fidelity === 'native').map((issue) => [issue.code, issue.path]);

describe('strict function tools sent to Gemini', () => {
  const tool = (strict?: boolean) => ({ type: 'function' as const, name: 'run', parameters: { type: 'object' }, ...(strict === undefined ? {} : { strict }) });
  const request: CanonicalResponseRequest = { ...base, tools: [tool(), tool(true)].map((entry, index) => ({ ...entry, name: `run_${index}` })) };

  it('lose the promise, reported under best effort', () => {
    const report = gemini(request, 'best_effort');
    assert.notEqual(report.fidelity, 'unsupported');
    assert.deepEqual(report.degradations.map((entry) => entry.code), ['provider.degradation.google.strict_tool_schema_omitted']);
    const context = providerEgressContext(GEMINI_PROFILE, 'https://provider.test/v1', undefined, fidelityDecision(GEMINI_PROFILE, fidelityReport([], 'best_effort'), 'best_effort'), 1024);
    assert.equal(JSON.stringify(encodeGeminiRequest(request, context)).includes('strict'), false);
  });

  it('are refused under strict, and tools that do not ask for it are not', () => {
    const refused = gemini(request, 'strict');
    assert.equal(refused.fidelity, 'unsupported');
    assert.deepEqual(refused.issues.find((issue) => issue.feature === 'strict tool schema')?.relatedPaths, ['$.tools[1].strict']);
    for (const strict of [undefined, false]) assert.notEqual(gemini({ ...base, tools: [tool(strict)] }, 'strict').fidelity, 'unsupported');
  });

  it('lose nothing where only the `tool()` helper marked them, because their schema fits a strict mode', () => {
    const helper = decodeChatSdkRequest({ model: 'target', messages: [{ role: 'user', content: 'Hi' }], tools: [{ name: 'run', description: 'Run it.', parameters: z.object({}), jsonSchema: { type: 'object' }, strictCompatible: true }] });
    assert.ok(helper.tools?.[0]?.type === 'function' && helper.tools[0].strict === true, 'a provider with a strict mode still gets the flag');
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = gemini(helper, policy);
      assert.deepEqual([report.fidelity === 'unsupported', report.degradations, notes(report)], [false, [], [[LEGACY_CHAT_SHAPE, '$.strictTools']]]);
      assert.deepEqual(gemini({ ...helper, tools: [...helper.tools, tool(true)] }, policy).fidelity === 'unsupported', policy === 'strict');
    }
  });
});

describe('strict function tools sent to Converse', () => {
  const schema = { type: 'object' as const, properties: {} };
  it('lose the promise as on Gemini, reported under best effort, and are noted when only the `tool()` helper marked them', () => {
    const helper = decodeChatSdkRequest({ model: 'target', messages: [{ role: 'user', content: 'Hi' }], tools: [{ name: 'run', description: 'Run it.', parameters: z.object({}), jsonSchema: schema, strictCompatible: true }] });
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = converse(helper, policy);
      assert.deepEqual([report.fidelity === 'unsupported', report.degradations, notes(report)], [false, [], [[LEGACY_CHAT_SHAPE, '$.strictTools']]]);
      const caller = converse({ ...base, tools: [{ type: 'function', name: 'run', parameters: schema, strict: true }] }, policy);
      assert.deepEqual([caller.fidelity === 'unsupported', caller.degradations.map((entry) => entry.code)], policy === 'strict' ? [true, []] : [false, ['provider.degradation.bedrock.strict_tool_schema_omitted']]);
    }
  });
});

describe('a strict JSON format', () => {
  const request = (strict?: boolean): CanonicalResponseRequest => ({
    ...base,
    text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, ...(strict === undefined ? {} : { strict }) } },
  });

  it.each([
    ['anthropic', messages], ['google', gemini], ['cohere', cohere],
  ] as const)('is noted for %s, where sending a schema already asks for it', (provider, analyze) => {
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = analyze(request(true), policy);
      assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
      assert.deepEqual(notes(report), [[`provider.${provider}.json_schema_strict_implied`, '$.text.format.strict']]);
      assert.deepEqual(notes(analyze(request(), policy)), []);
      assert.deepEqual(notes(analyze(request(false), policy)), []);
    }
  });
});

it.each([['anthropic', messages], ['bedrock', converse]] as const)('a request for encrypted reasoning is noted for %s, which signs its reasoning either way', (provider, analyze) => {
  for (const policy of ['strict', 'best_effort'] as const) {
    const report = analyze({ ...base, include: ['reasoning.encrypted_content'] }, policy);
    assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
    assert.deepEqual(notes(report), [[`provider.${provider}.reasoning_state_in_signatures`, '$.include']]);
    assert.deepEqual(notes(analyze(base, policy)), []);
  }
});
