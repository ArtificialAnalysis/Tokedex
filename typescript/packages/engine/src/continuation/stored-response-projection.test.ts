import assert from 'node:assert/strict';
import { test } from 'vitest';
import { encodeCanonicalResponsesResponse } from '@tokedex/codecs/responses';
import { FidelityError, type IngressRequestContext, type ModelInvocationResult, type OutputItem } from '@tokedex/core/ir';
import type { StoredResponseContinuation } from './response-store.js';
import { projectStoredCanonicalResponse } from './stored-response-projection.js';

const ingress: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict',
};

function fixture(item: OutputItem) {
  const result: ModelInvocationResult = {
    responses: [{ id: 'response', object: 'response', provider: 'test', model: 'test', createdAt: 1, status: 'completed', output: [item] }],
    coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
  };
  const record: StoredResponseContinuation = {
    schemaVersion: 1, responseId: 'response', ownerKey: 'virtual:owner', publicModelGroup: 'group', originDeploymentId: 'deployment',
    history: [item], createdAt: 1, expiresAt: 100,
    compiledCanonicalHistory: {
      tenantId: 'tenant', configurationRevision: 'revision', configurationContentDigest: 'digest', groupId: 'group', servingGroupId: 'group',
      deploymentId: 'deployment', continuationDomainId: 'domain', continuationPolicyId: 'canonical-history',
    },
  };
  return { result, record };
}

test('stored Responses preserves existing Anthropic and OpenAI reasoning wire carriers and validation', () => {
  const items: OutputItem[] = [
    { type: 'reasoning', id: 'thinking', assistantMessageId: 'assistant', content: [{ type: 'reasoning_text', text: 'Visible thought' }], summary: [], providerState: [{ type: 'anthropic.thinking', signature: 'signature' }] },
    { type: 'reasoning', id: 'redacted', assistantMessageId: 'assistant', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: 'redacted-state' }] },
    { type: 'reasoning', id: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], providerState: [{ type: 'openai.reasoning', itemId: 'reasoning', encryptedContent: 'encrypted-state' }] },
  ];
  for (const item of items) {
    const { result, record } = fixture(item);
    const original = structuredClone(result);
    const expected = encodeCanonicalResponsesResponse(result, ingress);
    const projected = projectStoredCanonicalResponse(result, record);
    assert.deepEqual(encodeCanonicalResponsesResponse(projected, ingress), expected);
    assert.deepEqual(result, original, 'custody projection cannot mutate native source');
    assert.ok(JSON.stringify(expected).includes('encrypted_content'));
  }
  const invalid = fixture({ type: 'reasoning', id: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], providerState: [{ type: 'openai.reasoning', itemId: 'mismatched', encryptedContent: 'state' }] });
  assert.throws(() => encodeCanonicalResponsesResponse(projectStoredCanonicalResponse(invalid.result, invalid.record), ingress), FidelityError);
});

test('stored Responses rejects a record that does not bind the exact response output', () => {
  const { result, record } = fixture({ type: 'message', id: 'message', assistantMessageId: 'assistant', role: 'assistant', content: [{ type: 'output_text', text: 'Hello', annotations: [] }] });
  assert.throws(() => projectStoredCanonicalResponse(result, { ...record, responseId: 'other' }), FidelityError);
  assert.throws(() => projectStoredCanonicalResponse(result, { ...record, history: [] }), FidelityError);
});
