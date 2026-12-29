import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { createInvocationSecretRegistry, createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { decodeCanonicalResponsesRequest } from '@tokedex/codecs/responses';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { productionArtifact, productionCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { CompiledGroupEngine } from './compiled-group-engine.js';
import type { CompiledServingReceipt } from './contracts/receipts.js';
import { reviewedValidator } from './compiled-validator.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';

// GPT-6 Astra's Responses Group spans OpenAI's and Azure's deployments, which
// hold separate continuation domains. Both members bind provider-state
// continuation with the shared provider-state domain, so the Group admits a
// stateless turn that carries encrypted reasoning back, as Stirrup's finish
// turn does. A turn that holds the first turn's serving receipt stays on the
// deployment that served it, whatever order the request prefers.
const MODEL = 'openai/gpt-6-astra';
const PROVIDER_STATE = 'behavior.openai.responses.provider-state-continuation.v1';
const SHARED_DOMAIN = 'domain.openai.responses.provider-state.v1';
let shipped: ReturnType<typeof productionCatalogue> | undefined;
const catalogue = () => (shipped ??= productionCatalogue());

const group = () => {
  const found = catalogue().compiled.deploymentGroups.find((entry) => entry.clientDialectId === 'openai.responses' && entry.publicModelId === MODEL);
  assert.ok(found, `no shipped Responses Group for ${MODEL}`);
  return found;
};
const members = () => group().deploymentIds.map((id) => {
  const deployment = catalogue().compiled.deployments.find((entry) => entry.deploymentId === id);
  assert.ok(deployment, id);
  return deployment;
});
const providerStateDomain = (bindings: readonly { behaviorContractId: string; parameterBindings: readonly { parameterId: string; parameterDomainId: string }[] }[]) =>
  bindings.find((binding) => binding.behaviorContractId === PROVIDER_STATE)?.parameterBindings
    .find((parameter) => parameter.parameterId === 'continuation.provider-state-kind')?.parameterDomainId;

const ENCRYPTED = 'Zml4dHVyZS1lbmNyeXB0ZWQtcmVhc29uaW5n';
const TOOL = { type: 'function', name: 'lookup_code', description: 'Look up a code.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } };
const FIRST_TURN = { input: 'Work out the remainder first, then call lookup_code with it.', tools: [TOOL], include: ['reasoning.encrypted_content'] };
// Stirrup's finish turn: the first turn's reasoning item, call and output replayed statelessly.
const FINISH_TURN = { tools: [TOOL], include: ['reasoning.encrypted_content'], input: [
  { type: 'message', role: 'user', content: 'Work out the remainder first, then call lookup_code with it.' },
  { type: 'reasoning', id: 'rs_fixture', summary: [], encrypted_content: ENCRYPTED },
  { type: 'function_call', call_id: 'call_fixture', name: 'lookup_code', arguments: '{"city":"5"}' },
  { type: 'function_call_output', call_id: 'call_fixture', output: 'GENERIC_TOOL_RESULT_9183' },
] };

function harness() {
  const registries = testCatalogueRegistries(catalogue());
  const served: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const engine = new CompiledGroupEngine(reviewedValidator.validate(productionArtifact('compiled.v1.json')), {
    adapters: registries.adapters,
    behaviors: registries.behaviors,
    projections: registries.projections,
    routingStrategies: registries.routingStrategies,
    modelGroupStrategies: registries.modelGroupStrategies,
    modelMetadata: testCatalogueModelMetadata(catalogue()),
    validator: reviewedValidator,
  }, {
    // Each deployment's key is its own id, so a dispatch names the deployment it reached.
    authentication: testStaticAuthentication(({ deployment }) => () => deployment.deploymentId),
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async (_url, init) => {
      const headers = new Headers(init?.headers);
      const key = headers.get('api-key') ?? headers.get('authorization')?.replace(/^Bearer /u, '');
      served.push(String(key));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const output = bodies.length === 1
        ? [{ type: 'reasoning', id: 'rs_fixture', summary: [], encrypted_content: ENCRYPTED },
          { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'lookup_code', arguments: '{"city":"5"}', status: 'completed' }]
        : [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'GENERIC_TOOL_RESULT_9183', annotations: [] }] }];
      return Response.json({ id: `resp_${bodies.length}`, object: 'response', created_at: 1, model: body['model'], status: 'completed', output,
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    },
  });
  const run = async (body: Record<string, unknown>, context: { requiredServingReceipt?: CompiledServingReceipt; providerOrder?: readonly string[]; onServingReceipt?: (receipt: CompiledServingReceipt) => void } = {}) => {
    const secrets = createInvocationSecretRegistry(() => 'gpt-6-astra-provider-state-test');
    try {
      const request = decodeCanonicalResponsesRequest({ model: MODEL, store: false, ...body }, {
        request: { dialect: 'openai.responses', clientProfile: 'codex', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict' },
        sensitiveValues: secrets,
      }).value.request;
      return await engine.respond({ tenantId: catalogue().compiled.tenantId, clientDialectId: 'openai.responses', publicModelId: MODEL }, request,
        { ownerKey: 'test-owner', ...context });
    } finally { secrets.dispose(); }
  };
  return { run, served, bodies };
}

describe('GPT-6 Astra admits provider-state continuation on Responses', () => {
  it('the Group admits provider-state with the shared domain every member binds', () => {
    assert.equal(members().length, 2);
    assert.equal(new Set(members().map((deployment) => deployment.providerId)).size, 2);
    assert.equal(providerStateDomain(singleWireOperation(group()).effectiveBehaviorBindings), SHARED_DOMAIN);
    assert.ok(group().capabilities.includes('continuation.provider-state'));
    for (const deployment of members()) {
      const operation = deployment.operations.find((entry) => entry.operationId === singleWireOperation(group()).operationId);
      assert.ok(operation, deployment.deploymentId);
      assert.equal(providerStateDomain(operation.effectiveBehaviorBindings), SHARED_DOMAIN, deployment.deploymentId);
    }
  });

  it('serves a stateless finish turn that replays encrypted reasoning with its call and output', async () => {
    const h = harness();
    await h.run(FINISH_TURN);
    assert.deepEqual(h.served, [members()[0]!.deploymentId]);
    const input = h.bodies[0]!['input'] as Record<string, unknown>[];
    assert.equal(h.bodies[0]!['store'], false);
    assert.deepEqual(input.map((item) => item['type'] ?? item['role']), ['message', 'reasoning', 'function_call', 'function_call_output']);
    assert.equal(input[1]!['encrypted_content'], ENCRYPTED);
  });

  it('keeps an owned tool continuation on the deployment that served it, whatever the order prefers', async () => {
    const [first, second] = members();
    const h = harness();
    let receipt: CompiledServingReceipt | undefined;
    await h.run(FIRST_TURN, { onServingReceipt: (value) => { receipt = value; } });
    assert.deepEqual(h.served.splice(0), [first!.deploymentId]);
    assert.ok(receipt && receipt.kind !== 'provider-managed');
    await h.run(FINISH_TURN, { requiredServingReceipt: receipt, providerOrder: [second!.providerId] });
    assert.deepEqual(h.served, [first!.deploymentId]);
  });
});
