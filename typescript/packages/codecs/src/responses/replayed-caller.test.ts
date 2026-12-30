import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import {
  createInvocationSecretRegistry,
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type IngressRequestContext,
  type InputItem,
  type JsonObject,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { analyzeResponsesRequest } from './provider/analyze-request.js';
import { encodeResponsesRequest, gatewayResponsesRequestCodec } from './provider/encode-request.js';
import { outputItemFromWire } from './provider/output-items.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';
import { decodeCanonicalResponsesRequest } from './public/decode-request.js';
import { analyzeXaiResponsesRequest, encodeXaiResponsesRequest, XAI_RESPONSES_PROFILE } from './xai.js';

const POLICIES: readonly FidelityPolicy[] = ['strict', 'best_effort'];
const PUBLIC: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01',
};
const DIRECT = { type: 'direct' };
const PROGRAM = { type: 'program', caller_id: 'prog_1' };

// A conversation that replays both kinds of call, each made by `caller`.
function history(caller: JsonObject | undefined): readonly InputItem[] {
  const by = caller === undefined ? {} : { caller };
  return [
    { type: 'message', role: 'user', content: 'Hi' },
    { type: 'function_call', assistantMessageId: 'a1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{}', ...by },
    { type: 'function_call_output', callId: 'call_1', output: 'found', ...by },
    { type: 'custom_tool_call', assistantMessageId: 'a2', callId: 'call_2', callIdSource: 'provider', name: 'patch', input: 'one', ...by },
    { type: 'custom_tool_call_output', callId: 'call_2', output: 'done', ...by },
  ];
}

function request(caller: JsonObject | undefined, fields: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest {
  return { model: 'fixture-model', input: history(caller), ...fields };
}

function host(provider: string): ProviderProfile {
  return { ...OPENAI_RESPONSES_PROFILE, id: `${provider}:responses`, provider };
}

function egress(profile: ProviderProfile, policy: FidelityPolicy) {
  return providerEgressContext(profile, 'https://host.example/v1/responses', undefined, fidelityDecision(profile, fidelityReport([], policy)));
}

function sentCallers(body: Readonly<Record<string, unknown>>): readonly unknown[] {
  return (body['input'] as readonly Record<string, unknown>[]).slice(1).map((item) => item['caller']);
}

const CALLER_PATHS = [1, 2, 3, 4].map((index) => `$.input[${index}].caller`);

describe('the caller of a replayed tool call on Responses', () => {
  for (const provider of ['openai', 'azure']) for (const policy of POLICIES) {
    it(`is sent to ${provider} on every call and result, under ${policy}`, () => {
      for (const caller of [DIRECT, PROGRAM]) for (const stream of [false, true]) {
        const asked = request(caller, { stream });
        assert.deepEqual(analyzeResponsesRequest(asked, host(provider), policy).issues, []);
        assert.deepEqual(sentCallers(encodeResponsesRequest(asked, egress(host(provider), policy))), [caller, caller, caller, caller]);
      }
    });
  }

  it('goes back in its own spelling when the item came from a decoded answer', () => {
    const caller = { ...PROGRAM, programLabel: 'nightly' };
    const { caller: decoded } = outputItemFromWire({ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{}', caller }, 'msg_1') as { readonly caller?: JsonObject };
    const body = encodeResponsesRequest(request(decoded), egress(host('openai'), 'strict'));
    assert.deepEqual(sentCallers(body), [caller, caller, caller, caller]);
  });

  it('reaches OpenAI from a public Responses request', () => {
    const by = { caller: PROGRAM };
    const decoded = decodeCanonicalResponsesRequest({
      model: 'fixture-model',
      input: [
        { role: 'user', content: 'Hi' },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}', ...by },
        { type: 'function_call_output', call_id: 'call_1', output: 'found', ...by },
        { type: 'custom_tool_call', call_id: 'call_2', name: 'patch', input: 'one', ...by },
        { type: 'custom_tool_call_output', call_id: 'call_2', output: 'done', ...by },
      ],
    }, { request: PUBLIC, sensitiveValues: createInvocationSecretRegistry() }).value.request;
    assert.deepEqual(sentCallers(encodeResponsesRequest(decoded, egress(host('openai'), 'strict'))), [PROGRAM, PROGRAM, PROGRAM, PROGRAM]);
  });

  it('reaches another Tokedex gateway, which judges it against the provider it selects', () => {
    for (const policy of POLICIES) {
      assert.deepEqual(sentCallers(gatewayResponsesRequestCodec.encode(request(PROGRAM), egress(OPENAI_RESPONSES_PROFILE, policy))), [PROGRAM, PROGRAM, PROGRAM, PROGRAM]);
    }
  });

  // Hosts that serve this API without documenting the field, and one nobody has reviewed.
  for (const provider of ['amazon-bedrock', 'upstage', 'wafer', 'fixture-host']) for (const policy of POLICIES) {
    if (policy === 'best_effort') it(`is left off ${provider} and reported when it names a program, under ${policy}`, () => {
      const report = analyzeResponsesRequest(request(PROGRAM), host(provider), policy);
      assert.deepEqual(report.degradations?.map((entry) => [entry.path, entry.relatedPaths]), [['$.input', ['$.input[*].caller']]]);
      assert.deepEqual(encodeResponsesRequest(request(PROGRAM), egress(host(provider), policy)), encodeResponsesRequest(request(undefined), egress(host(provider), policy)));
    });
    else it(`is refused on ${provider} when it names a program, under ${policy}`, () => {
      const report = analyzeResponsesRequest(request(PROGRAM), host(provider), policy);
      assert.equal(report.fidelity, 'unsupported');
      assert.deepEqual(report.issues.map((issue) => [issue.path, issue.feature]), CALLER_PATHS.map((path) => [path, 'tool caller']));
      assert.throws(() => encodeResponsesRequest(request(PROGRAM), egress(host(provider), policy)), FidelityError);
    });

    it(`is left off ${provider} when the model called the tool itself, under ${policy}`, () => {
      for (const stream of [false, true]) {
        assert.deepEqual(analyzeResponsesRequest(request(DIRECT, { stream }), host(provider), policy).issues, []);
        assert.deepEqual(
          encodeResponsesRequest(request(DIRECT, { stream }), egress(host(provider), policy)),
          encodeResponsesRequest(request(undefined, { stream }), egress(host(provider), policy)),
        );
      }
    });
  }

  it('counts as lost on a host without the field unless it says exactly that the model called the tool', () => {
    for (const caller of [{}, { type: 'agent' }, { type: 'direct', caller_id: 'prog_1' }]) {
      assert.deepEqual(analyzeResponsesRequest(request(caller), host('fixture-host'), 'strict').issues.map((issue) => issue.path), CALLER_PATHS);
      assert.deepEqual(analyzeResponsesRequest(request(caller), host('fixture-host'), 'best_effort').degradations?.map((entry) => entry.path), ['$.input']);
    }
  });

  for (const policy of POLICIES) it(`is judged once for each item on xAI, under ${policy}, at the path the request has it`, () => {
    // xAI is not sent another provider's compaction state, which moves every later item up.
    const [user, ...calls] = history(PROGRAM);
    const state: InputItem = { type: 'compaction', assistantMessageId: 'a0', encryptedContent: 'state' };
    const asked = request(PROGRAM, { input: [user!, state, ...calls] });
    const { issues, degradations = [] } = analyzeXaiResponsesRequest(asked, XAI_RESPONSES_PROFILE, policy);
    if (policy === 'strict') {
      assert.deepEqual(issues.filter((issue) => issue.feature === 'tool caller').map((issue) => [issue.path, issue.code]), [2, 3, 4, 5].map((index) => [`$.input[${index}].caller`, 'provider.fidelity.xai.unsupported']));
      assert.throws(() => encodeXaiResponsesRequest(request(PROGRAM), egress(XAI_RESPONSES_PROFILE, policy)), FidelityError);
    } else {
      assert.deepEqual(degradations.filter((entry) => entry.feature === 'conversation detail').map((entry) => entry.relatedPaths), [['$.input[*].caller']]);
      assert.deepEqual(encodeXaiResponsesRequest(request(PROGRAM), egress(XAI_RESPONSES_PROFILE, policy)), encodeXaiResponsesRequest(request(undefined), egress(XAI_RESPONSES_PROFILE, policy)));
    }

    assert.deepEqual(analyzeXaiResponsesRequest(request(DIRECT), XAI_RESPONSES_PROFILE, policy).issues, analyzeXaiResponsesRequest(request(undefined), XAI_RESPONSES_PROFILE, policy).issues);
    assert.deepEqual(
      encodeXaiResponsesRequest(request(DIRECT), egress(XAI_RESPONSES_PROFILE, policy)),
      encodeXaiResponsesRequest(request(undefined), egress(XAI_RESPONSES_PROFILE, policy)),
    );
  });
});
