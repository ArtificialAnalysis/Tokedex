import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { productionCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { placeholderSlotResolver, resolveTenantEndpoint } from '@tokedex/provider-configuration/tenant-slots';
import { createHealthTracker } from '../router/tracker.js';
import { admitCompiledGroups, CompiledGroupEngine } from './compiled-groups.js';
import { reviewedValidator } from './compiled-validator.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';

const REASONING = 'behavior.openai.chat-completions.reasoning.v1';
// Read while cases are collected, not at import, so every read of the shipped
// catalogue belongs to a case or to the suite's collection.
let shipped: ReturnType<typeof productionCatalogue> | undefined;
const catalogue = () => (shipped ??= productionCatalogue());
const effortsOf = (bindings: readonly { behaviorContractId: string; parameterBindings: readonly { parameterDomainId: string }[] }[]) => {
  const domains = new Map(catalogue().registries.behaviorContract.parameterDomains.map((definition) => [definition.parameterDomainId, definition.domain]));
  const domain = domains.get(bindings.find((binding) => binding.behaviorContractId === REASONING)?.parameterBindings[0]?.parameterDomainId ?? '');
  return domain?.kind === 'enum' ? domain.values.map(String) : [];
};
const deploymentOf = (deploymentId: string) => catalogue().compiled.deployments.find((deployment) => deployment.deploymentId === deploymentId)!;
type Deployment = ReturnType<typeof deploymentOf>;
type Operation = Deployment['operations'][number];
const reviewedEffortDrop = (operation: Pick<Operation, 'fidelityAdmission'>) => operation.fidelityAdmission.degradationDecisions
  .find((decision) => decision.action === 'provider_default' && decision.clientDialectId === 'openai.chat-completions'
    && decision.when.canonicalPath === '$.reasoning.effort');
// A member on a templated host serves at its origin with each slot's placeholder value.
const placeholders = (deployment: Pick<Deployment, 'slots' | 'slotResolverRefs'>) => placeholderSlotResolver(deployment.slots, deployment.slotResolverRefs);
const originOf = (deployment: Deployment) => resolveTenantEndpoint(deployment.providerApiOrigin, deployment.slots, deployment.slotResolverRefs, placeholders(deployment)).origin;
let admitted: ReturnType<typeof admitCompiledGroups> | undefined;

function admittedCatalogue() {
  if (admitted === undefined) {
    const registries = testCatalogueRegistries(catalogue());
    admitted = admitCompiledGroups(catalogue().compiled, {
      adapters: Object.freeze(registries.adapters),
      behaviors: Object.freeze(registries.behaviors),
      projections: Object.freeze(registries.projections),
      routingStrategies: Object.freeze(registries.routingStrategies),
      modelGroupStrategies: Object.freeze(registries.modelGroupStrategies),
      modelMetadata: Object.freeze(testCatalogueModelMetadata(catalogue())),
      validator: reviewedValidator,
    });
  }
  return admitted;
}

// Public Chat Groups whose members sit on different hosts and do not admit the same efforts.
const twoHostGroups = () => catalogue().compiled.deploymentGroups
  .filter((group) => group.clientDialectId === 'openai.chat-completions' && group.deploymentIds.length > 1)
  .map((group) => {
    const members = group.deploymentIds.map(deploymentOf);
    const efforts = effortsOf(group.operation.effectiveBehaviorBindings);
    return { group, members, efforts, memberEfforts: members.map((member) => effortsOf(member.operations[0]!.effectiveBehaviorBindings)) };
  })
  .filter(({ members, efforts, memberEfforts }) => new Set(members.map((member) => member.providerApiOrigin)).size === members.length
    && memberEfforts.some((admitted) => efforts.some((effort) => !admitted.includes(effort))));

function harness(unready: ReadonlySet<string>) {
  const origins: string[] = [];
  const nativeEfforts: unknown[] = [];
  const plan = admittedCatalogue();
  // Admission is immutable; every observation still owns fresh runtime ports.
  const engine = new CompiledGroupEngine(plan.input, plan.createComposition(), {
    health: createHealthTracker(),
    // A member without a ready credential is passed over, so the members ahead of the one under test are made unready.
    authentication: testStaticAuthentication(() => () => 'test-key', ({ deployment }) => !unready.has(deployment.deploymentId)),
    slotResolver: { resolve: (identity, reference) => placeholders(identity.deployment)(reference) },
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async (url, init) => {
      origins.push(String(url));
      const body = JSON.parse(String(init?.body)) as { model: string; reasoning_effort?: unknown };
      nativeEfforts.push(body.reasoning_effort);
      return Response.json({ id: 'member-effort', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    },
  });
  return { engine, origins, nativeEfforts };
}

async function servedBy(group: ReturnType<typeof twoHostGroups>[number]['group'], unready: ReadonlySet<string>, fidelity: 'strict' | 'best_effort', effort?: string) {
  const { engine, origins, nativeEfforts } = harness(unready);
  const request: CanonicalResponseRequest = { model: group.publicModelId!, input: 'hello', fidelity, ...(effort === undefined ? {} : { reasoning: { effort } as never }) };
  const { compiled } = catalogue();
  const result = await engine.respond({ tenantId: compiled.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId! }, request,
    { ownerKey: 'test-owner' });
  return {
    origins: origins.map((url) => originOf(compiled.deployments.find((deployment) => url.startsWith(`${originOf(deployment)}/`))!)),
    nativeEfforts,
    degradations: result.fidelity?.degradations ?? [],
  };
}

describe('a Group member serves only the efforts its own domain admits', () => {
  const GROUPS = twoHostGroups();
  it('the production catalogue has two-host Groups whose members admit different efforts', () => {
    assert.ok(GROUPS.length > 0);
  });

  for (const { group, members, efforts, memberEfforts } of GROUPS) for (const fidelity of ['strict', 'best_effort'] as const) {
    it(`${group.groupId} (${fidelity}): the authored order never sends a member an effort it does not admit`, async () => {
      // Best effort can serve through an earlier member with an explicit
      // reviewed drop. The wire must omit the effort and report the loss.
      const groupDrop = fidelity === 'best_effort' ? reviewedEffortDrop(group.operation) : undefined;
      const memberDrops = members.map((entry) => groupDrop !== undefined &&
        reviewedEffortDrop(entry.operations[0]!)?.degradationId === groupDrop.degradationId);
      for (const [index, member] of members.entries()) {
        // The members ahead of this one are unready, so it leads the authored order.
        const unready = new Set(members.slice(0, index).map((ahead) => ahead.deploymentId));
        assert.deepEqual((await servedBy(group, unready, fidelity)).origins, [originOf(member)], `${member.deploymentId} serves when it leads`);
        for (const effort of efforts) {
          const position = members.findIndex((_, position) => position >= index && (memberEfforts[position]!.includes(effort)
            || (memberDrops[position] && (effort === 'none' || memberEfforts[position]!.length === 0))));
          if (position === -1) continue;
          const admitting = members[position]!;
          const served = await servedBy(group, unready, fidelity, effort);
          assert.deepEqual(served.origins, [originOf(admitting)],
            admitting === member ? `${member.deploymentId} serves ${effort} when it leads` : `${effort} skips ${member.deploymentId}, which does not admit it, although it leads`);
          if (!memberEfforts[position]!.includes(effort)) {
            assert.deepEqual(served.nativeEfforts, [undefined]);
            assert.ok(served.degradations.some((loss) => loss.code === groupDrop?.resultContract.reportCode && loss.path === '$.reasoning.effort'));
          }
        }
      }
    });
  }
});
