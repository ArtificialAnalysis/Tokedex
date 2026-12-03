import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { productionArtifact, productionCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { placeholderSlotResolver } from '@tokedex/provider-configuration/tenant-slots';
import { createHealthTracker } from '../router/tracker.js';
import { CompiledFidelityRefusal, CompiledGroupEngine, CompiledGroupError, TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from './compiled-groups.js';
import { reviewedValidator } from './compiled-validator.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';

const REASONING = 'behavior.openai.chat-completions.reasoning.v1';
const PIN = TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID;
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const TOOLS = [{ type: 'function', name: 'lookup', description: 'Look up a value.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }];
let shipped: ReturnType<typeof productionCatalogue> | undefined;
const catalogue = () => (shipped ??= productionCatalogue());

type Deployment = ReturnType<typeof catalogue>['compiled']['deployments'][number];
const chatOperation = (deployment: Deployment) => deployment.operations.find((operation) => operation.operationId === 'chat.completions');
const claims = (deployment: Deployment) => (chatOperation(deployment)?.fidelityAdmission.degradationDecisions ?? []).some((decision) => decision.degradationId === PIN);
const efforts = (deployment: Deployment) => {
  const domains = new Map(catalogue().registries.behaviorContract.parameterDomains.map((definition) => [definition.parameterDomainId, definition.domain]));
  const domain = domains.get(chatOperation(deployment)?.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === REASONING)?.parameterBindings[0]?.parameterDomainId ?? '');
  return domain?.kind === 'enum' ? domain.values.map(String) : [];
};
// Each shipped Chat member with its Chat Group, so a member is addressed through its own public Group.
const chatMembers = () => catalogue().compiled.deployments.flatMap((deployment) => {
  const group = catalogue().compiled.deploymentGroups.find((candidate) => candidate.clientDialectId === 'openai.chat-completions' && candidate.deploymentIds.includes(deployment.deploymentId));
  return group === undefined ? [] : [{ deployment, group }];
});

/** Only `ready` holds a credential, so the Group can serve through it alone. */
async function send(publicModelId: string, ready: string, fidelity: 'strict' | 'best_effort', { tools = true, effort }: { tools?: boolean; effort?: string } = {}) {
  const bodies: Record<string, unknown>[] = [];
  const registries = testCatalogueRegistries(catalogue());
  const engine = new CompiledGroupEngine(reviewedValidator.validate(productionArtifact('compiled.v1.json')), {
    adapters: registries.adapters,
    behaviors: registries.behaviors,
    projections: registries.projections,
    routingStrategies: registries.routingStrategies,
    modelGroupStrategies: registries.modelGroupStrategies,
    modelMetadata: testCatalogueModelMetadata(catalogue()),
    validator: reviewedValidator,
  }, {
    health: createHealthTracker(),
    authentication: testStaticAuthentication(undefined, ({ deployment }) => deployment.deploymentId === ready),
    // A member on a templated host serves at its origin with each slot's placeholder value.
    slotResolver: { resolve: (identity, reference) => placeholderSlotResolver(identity.deployment.slots, identity.deployment.slotResolverRefs)(reference) },
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return Response.json({ id: 'tools-effort', object: 'chat.completion', created: 1, model: body['model'],
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    },
  });
  const request = { model: publicModelId, input: 'Look up the key.', fidelity,
    ...(tools ? { tools: TOOLS, toolChoice: 'auto' } : {}),
    ...(effort === undefined ? {} : { reasoning: { effort } }) } as unknown as CanonicalResponseRequest;
  await engine.respond({ tenantId: catalogue().compiled.tenantId, clientDialectId: 'openai.chat-completions', publicModelId }, request,
    { ownerKey: 'test-owner' });
  return bodies;
}

describe('a Chat member needs reasoning effort none for tools only where its own review says so', () => {

  for (const { deployment, group } of chatMembers().filter(({ deployment }) => claims(deployment))) {
    it(`${deployment.deploymentId} refuses a tool request without effort none under strict, and states none at best effort`, async () => {
      await assert.rejects(() => send(group.publicModelId!, deployment.deploymentId, 'strict'),
        (error: unknown) => error instanceof CompiledFidelityRefusal && error.publicReason === 'chat-tools-require-effort-none-or-best-effort');
      const bodies = await send(group.publicModelId!, deployment.deploymentId, 'best_effort');
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0]!['reasoning_effort'], 'none');
    });
  }

  for (const { deployment, group } of chatMembers().filter(({ deployment }) => claims(deployment))) {
    const stated = efforts(deployment).filter((effort) => effort !== 'none');
    const outside = EFFORTS.filter((effort) => !efforts(deployment).includes(effort));
    for (const effort of stated) {
    }
    for (const effort of outside) {
      it(`${deployment.deploymentId} (${effort}): an effort outside its domain is refused before any provider call`, async () => {
        await assert.rejects(() => send(group.publicModelId!, deployment.deploymentId, 'strict', { tools: false, effort }),
          (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'reasoning-effort-value-unadmitted');
      });
    }
  }

  for (const { deployment, group } of chatMembers().filter(({ deployment }) => !claims(deployment) && efforts(deployment).join() === 'none')) {
    for (const fidelity of ['strict', 'best_effort'] as const) {
      it(`${deployment.deploymentId} (${fidelity}): a none-only effort domain without the claim serves tools with no effort stated`, async () => {
        const bodies = await send(group.publicModelId!, deployment.deploymentId, fidelity);
        assert.equal(bodies.length, 1);
        assert.equal(bodies[0]!['reasoning_effort'], undefined);
        assert.ok(Array.isArray(bodies[0]!['tools']));
      });
    }
  }
});
