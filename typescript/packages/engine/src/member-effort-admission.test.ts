import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { decodeChatSdkRequest, decodeRequest as decodeChatRequest, withChatPublicIngress } from '@tokedex/codecs/openai-chat';
import { createInMemoryContinuationLeaseStore, FidelityError, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { productionCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { placeholderSlotResolver, resolveTenantEndpoint } from '@tokedex/provider-configuration/tenant-slots';
import { createHealthTracker } from './credentials/health/tracker.js';
import { CompiledGroupEngine } from './compiled-group-engine.js';
import { admitWithReviewedValidator } from './compiled-validator.fixtures.js';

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
let admitted: ReturnType<typeof admitWithReviewedValidator> | undefined;
const admittedCatalogue = () => (admitted ??= admitWithReviewedValidator(catalogue().compiled, {
  ...testCatalogueRegistries(catalogue()), modelMetadata: testCatalogueModelMetadata(catalogue()),
}));

// Public Chat Groups whose members sit on different hosts and do not admit the same efforts.
const twoHostGroups = () => catalogue().compiled.deploymentGroups
  .filter((group) => group.clientDialectId === 'openai.chat-completions' && group.deploymentIds.length > 1 && group.operations.length === 1)
  .map((group) => {
    const members = group.deploymentIds.map(deploymentOf);
    const efforts = effortsOf(singleWireOperation(group).effectiveBehaviorBindings);
    return { group, members, efforts, memberEfforts: members.map((member) => effortsOf(member.operations[0]!.effectiveBehaviorBindings)) };
  })
  .filter(({ members, efforts, memberEfforts }) => new Set(members.map((member) => member.providerApiOrigin)).size === members.length
    && memberEfforts.some((admitted) => efforts.some((effort) => !admitted.includes(effort))));

function harness(unready: ReadonlySet<string>) {
  const origins: string[] = [];
  const nativeEfforts: unknown[] = [];
  const plan = admittedCatalogue();
  // Exercise the authored order before any retirement window changes it.
  const now = () => Date.UTC(2026, 0, 2);
  // Admission is immutable; every observation still owns fresh runtime ports.
  const engine = new CompiledGroupEngine(plan.input, plan.createComposition(), {
    now,
    health: createHealthTracker({ now }),
    // A member without a ready credential is passed over, so the members ahead of the one under test are made unready.
    authentication: {
      isReady: ({ deployment }) => !unready.has(deployment.deploymentId),
      resolve: () => (request) => Promise.resolve(request.headers),
    },
    slotResolver: { resolve: (identity, reference) => placeholders(identity.deployment)(reference) },
    continuationStore: createInMemoryContinuationLeaseStore({ now }),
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
  const request: CanonicalResponseRequest = { model: group.publicModelId, input: 'hello', fidelity, ...(effort === undefined ? {} : { reasoning: { effort } as never }) };
  const { compiled } = catalogue();
  const result = await engine.respond({ tenantId: compiled.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId }, request,
    { ownerKey: 'test-owner' });
  // A host can expose another provider API under a path prefix such as /openai.
  const endpoints = group.deploymentIds.map(deploymentOf).map(originOf).sort((a, b) => b.length - a.length);
  return {
    origins: origins.map((url) => endpoints.find((endpoint) => url.startsWith(`${endpoint}/`))),
    nativeEfforts,
    degradations: result.fidelity?.degradations ?? [],
  };
}

describe('a Group member serves only the efforts its own domain admits', () => {
  const GROUPS = twoHostGroups();
  it('refuses a strict Chat reasoning echo on the ready Messages member even with an admitted effort', async () => {
    const { compiled, registries } = catalogue();
    const highDomains = new Set(registries.behaviorContract.parameterDomains
      .filter(({ domain }) => domain.kind === 'enum' && domain.values.includes('high'))
      .map(({ parameterDomainId }) => parameterDomainId));
    const scenarios = compiled.deploymentGroups.flatMap((group) => {
      if (group.clientDialectId !== 'openai.chat-completions' || !group.enabled || group.addressable === false
        || !group.projectionContract.requestInputOmissions?.includes('chat.unsigned-reasoning-echo')) return [];
      const members = group.deploymentIds.map(deploymentOf).filter((member) => member.enabled
        && member.operations[0]!.effectiveBehaviorBindings.some(({ parameterBindings }) =>
          parameterBindings.some(({ parameterId, parameterDomainId }) => parameterId === 'reasoning.effort' && highDomains.has(parameterDomainId))));
      if (!members.some((member) => member.operations[0]!.providerDialectId === 'openai.chat-completions')) return [];
      return members.filter((member) => member.operations[0]!.providerDialectId === 'anthropic.messages')
        .map((member) => ({ group, member }));
    });
    assert.ok(scenarios.length);
    for (const { group, member } of scenarios) {
      const { engine, origins } = harness(new Set(group.deploymentIds.filter((id) => id !== member.deploymentId)));
      const address = { tenantId: compiled.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
      const context = { ownerKey: 'test-owner' };
      for (const effort of [undefined, 'high'] as const) {
        const body = {
          model: group.publicModelId, ...(effort ? { reasoning_effort: effort } : {}),
          messages: [
            { role: 'user', content: 'Look it up.' },
            { role: 'assistant', content: null, reasoning_content: 'I need a lookup.',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'call_1', content: 'Found.' },
          ],
        };
        const request = { ...withChatPublicIngress(decodeChatSdkRequest(decodeChatRequest(body).request), body), fidelity: 'strict' as const };
        const refused = (error: unknown) => {
          assert.ok(error instanceof FidelityError, `${member.deploymentId} ${effort}: ${String(error)}`);
          assert.deepEqual(error.issues.map(({ path, code, feature }) => [path, code, feature]),
            [['$.messages', 'provider.degradation.chat.reasoning_echo_omitted', 'unsigned assistant reasoning echo']]);
          return true;
        };
        await assert.rejects(() => engine.respond(address, request, context), refused);
        await assert.rejects(async () => {
          for await (const _event of engine.stream(address, { ...request, stream: true }, context)) { /* drain */ }
        }, refused);
        assert.deepEqual(origins, []);
      }
    }
  });

  it('keeps each deployment’s effort domain when a sibling can omit the hint', async () => {
    const { compiled } = catalogue();
    const scenarios = compiled.deploymentGroups.flatMap((group) => {
      if (group.clientDialectId !== 'openai.responses' || !group.operations.every((slice) => slice.providerDialectId === 'openai.chat-completions') || group.deploymentIds.length < 2) return [];
      const members = group.deploymentIds.map(deploymentOf);
      const unbound = members.find((other) => effortsOf(other.operations[0]!.effectiveBehaviorBindings).length === 0
        && other.operations[0]!.fidelityAdmission.degradationDecisions.some((loss) => loss.action === 'provider_default'
          && loss.clientDialectId === group.clientDialectId && loss.when.canonicalPath === '$.reasoning.effort'));
      if (!unbound) return [];
      return members.flatMap((member) => {
        const bindings = member.operations[0]!.effectiveBehaviorBindings;
        const bound = effortsOf(bindings);
        if (bound.length === 0 || bound.includes('medium')
          || bindings.some(({ behaviorContractId }) =>
            behaviorContractId === 'behavior.chat.disable-thinking-switch.v1' || behaviorContractId === 'behavior.chat.reasoning-off-by-default.v1')) return [];
        return [{ group, member, unbound }];
      });
    });
    assert.ok(scenarios.length);
    for (const { group, member, unbound } of scenarios) {
      const unavailable = new Set(group.deploymentIds.filter((id) => id !== unbound.deploymentId));
      const approved = await servedBy(group, unavailable, 'best_effort', 'medium');
      assert.deepEqual(approved.origins, [originOf(unbound)]);
      assert.deepEqual(approved.nativeEfforts, [undefined]);
      assert.ok(approved.degradations.some((loss) => loss.path === '$.reasoning.effort' && loss.action === 'provider_default'));

      for (const fidelity of [undefined, 'strict', 'best_effort'] as const) {
        const { engine, origins } = harness(new Set(group.deploymentIds.filter((id) => id !== member.deploymentId)));
        const address = { tenantId: compiled.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
        const request: CanonicalResponseRequest = { model: group.publicModelId, input: 'hello', ...(fidelity ? { fidelity } : {}), reasoning: { effort: 'medium' } };
        const context = { ownerKey: 'test-owner' };
        await assert.rejects(() => engine.respond(address, request, context), /effort|reasoning/i);
        await assert.rejects(async () => {
          for await (const _event of engine.stream(address, { ...request, stream: true }, context)) { /* drain */ }
        }, /effort|reasoning/i);
        assert.deepEqual(origins, []);
      }
    }
  });

  it('the production catalogue has two-host Groups whose members admit different efforts', () => {
    assert.ok(GROUPS.length > 0);
  });

  for (const { group, members, efforts, memberEfforts } of GROUPS) for (const fidelity of ['strict', 'best_effort'] as const) {
    it(`${group.groupId} (${fidelity}): the authored order never sends a member an effort it does not admit`, async () => {
      // Best effort can serve through an earlier member with an explicit
      // reviewed drop. The wire must omit the effort and report the loss.
      const groupDrop = fidelity === 'best_effort' ? reviewedEffortDrop(singleWireOperation(group)) : undefined;
      const memberDrops = members.map((entry) => groupDrop !== undefined &&
        reviewedEffortDrop(entry.operations[0]!)?.degradationId === groupDrop.degradationId);
      for (const [index, member] of members.entries()) {
        // The members ahead of this one are unready, so it leads the authored order.
        const unready = new Set(members.slice(0, index).map((ahead) => ahead.deploymentId));
        assert.deepEqual((await servedBy(group, unready, fidelity)).origins, [originOf(member)], `${member.deploymentId} serves when it leads`);
        for (const effort of efforts) {
          const position = members.findIndex((_, position) => position >= index && (memberEfforts[position]!.includes(effort)
            || (memberDrops[position] && effort !== 'none' && memberEfforts[position]!.length === 0)));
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
