import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { createInvocationSecretRegistry, fidelityDecision, fidelityReport, providerEgressContext, type FidelityPolicy, type IngressRequestContext, type JsonObject } from '@tokedex/core/ir';
import { encodeAnthropicRequest } from '../anthropic/provider/encode-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { encodeResponsesRequest } from './provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';
import { decodeCanonicalResponsesRequest } from './public/decode-request.js';

const PUBLIC: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01',
};

// Names no API defines, in every spelling a caller may have chosen.
const OWN: JsonObject = { userName: 1, user_name: 2, HOME: '/', 'X-Header': [{ innerName: { deepName: true } }] };

const ITEMS: readonly JsonObject[] = [
  { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'q', ...OWN } },
  { type: 'file_search_call', id: 'fs_1', status: 'completed', queries: ['q'], results: [{ file_id: 'file_1', attributes: OWN }] },
  { type: 'computer_call', id: 'cu_1', status: 'completed', call_id: 'call_1', action: OWN, pending_safety_checks: [OWN] },
  { type: 'code_interpreter_call', id: 'ci_1', status: 'completed', container_id: 'cntr_1', code: '1', outputs: [OWN] },
  { type: 'mcp_list_tools', id: 'mcpl_1', server_label: 'db', tools: [{ name: 'find', input_schema: { type: 'object', properties: OWN } }] },
  { type: 'mcp_approval_response', id: 'mcpr_1', approval_request_id: 'mcpa_1', approve: true },
  { type: 'local_shell_call', id: 'ls_1', call_id: 'call_2', status: 'completed', action: { type: 'exec', command: ['ls'], env: OWN } },
  { type: 'shell_call', id: 'sh_1', call_id: 'call_3', status: 'completed', action: OWN, environment: OWN, caller: OWN, created_by: 'user_1' },
  { type: 'shell_call_output', id: 'sho_1', call_id: 'call_3', status: 'completed', output: [OWN], max_output_length: 5, caller: OWN },
  { type: 'apply_patch_call', id: 'ap_1', call_id: 'call_4', status: 'completed', operation: OWN },
  { type: 'tool_search_call', id: 'ts_1', call_id: 'call_5', status: 'completed', execution: 'client', arguments: OWN },
  { type: 'tool_search_output', id: 'tso_1', call_id: 'call_5', status: 'completed', execution: 'client', tools: [{ type: 'function', name: 'find', parameters: { type: 'object', properties: OWN } }] },
  { type: 'web_search_call', id: 'ws_2', status: 'completed', action: { type: 'search', query: 'q' }, fixture_extra: OWN },
  { type: 'compaction_trigger', ...OWN },
];

const TOOLS: readonly JsonObject[] = [
  { type: 'web_search', search_context_size: 'low', user_location: OWN, filters: OWN },
  { type: 'file_search', vector_store_ids: ['vs_1'], max_num_results: 3, ranking_options: OWN, filters: OWN },
  { type: 'mcp', server_label: 'db', server_url: 'https://mcp.example', allowed_tools: OWN, require_approval: { never: OWN } },
  { type: 'code_interpreter', container: { type: 'auto', file_ids: ['file_1'] } },
  { type: 'custom', name: 'patch', format: OWN },
];

/** The body a Responses provider gets for what a Responses client sent. */
function sent(fields: JsonObject, policy: FidelityPolicy): Readonly<Record<string, unknown>> {
  const sensitiveValues = createInvocationSecretRegistry();
  const { request } = decodeCanonicalResponsesRequest({ model: 'fixture-model', input: 'Hi', ...fields }, { request: PUBLIC, sensitiveValues }).value;
  const decision = fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], policy));
  return encodeResponsesRequest(request, providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://host.example/v1/responses', sensitiveValues, decision));
}

describe('a hosted item or tool a Responses client sends a Responses provider', () => {
  for (const policy of ['strict', 'best_effort'] as const) {
    it(`keeps the names inside a replayed item under ${policy}`, () => {
      const input = [{ type: 'message', role: 'user', content: 'Hi' }, ...ITEMS];
      assert.deepEqual(sent({ input }, policy)['input'], input);
    });

    it(`keeps the names inside a tool under ${policy}`, () => {
      assert.deepEqual(sent({ tools: TOOLS }, policy)['tools'], TOOLS);
    });
  }

  it('goes without the ID Tokedex gave it for another provider', () => {
    const item = { type: 'web_search_call', assistantMessageId: 'a1', id: 'ws_router', idSource: 'router', status: 'completed', action: { type: 'search', query: 'q' } } as const;
    const decision = fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], 'strict'));
    const body = encodeResponsesRequest({ model: 'fixture-model', input: [item] }, providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://host.example/v1/responses', undefined, decision));
    assert.deepEqual(body['input'], [{ type: 'web_search_call', status: 'completed', action: item.action }]);
  });
});

it("keeps the names inside a caller's own Messages settings", () => {
  const schema = { type: 'object', properties: OWN };
  const decision = fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, fidelityReport([], 'best_effort'));
  const body = encodeAnthropicRequest({
    model: 'fixture-model', input: 'Hi', maxOutputTokens: 16, contextManagement: [{ type: 'fixture_edit', clearAtLeast: OWN, fixture_fieldName: 1 }],
    providerOptions: { anthropic: { outputConfig: { format: { type: 'json_schema', schema } } }, other: { anthropic: { fixtureOption: OWN } } },
  }, providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://host.example/v1/messages', undefined, decision));
  assert.deepEqual(body['output_config'], { format: { type: 'json_schema', schema } });
  assert.deepEqual(body['fixture_option'], OWN);
  assert.deepEqual(body['context_management'], { edits: [{ type: 'fixture_edit', clear_at_least: OWN, fixture_fieldName: 1 }] });
});
