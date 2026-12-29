import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { productionCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { placeholderSlotResolver, resolveTenantEndpoint } from '@tokedex/provider-configuration/tenant-slots';
import { createHealthTracker } from './credentials/health/tracker.js';
import { CompiledGroupEngine } from './compiled-group-engine.js';
import { admitWithReviewedValidator } from './compiled-validator.fixtures.js';

const UNHONOURED = 'provider.degradation.reasoning.thinking_budget_unhonoured';
let shipped: ReturnType<typeof productionCatalogue> | undefined;
const catalogue = () => (shipped ??= productionCatalogue());
const deploymentOf = (deploymentId: string) => catalogue().compiled.deployments.find((deployment) => deployment.deploymentId === deploymentId)!;
type Deployment = ReturnType<typeof deploymentOf>;
const wireOf = (deploymentId: string) => (deploymentOf(deploymentId).native as { messagesWire?: { thinkingBlock?: string; thinkingBudget?: string } } | undefined)?.messagesWire;
const unhonoured = (deploymentId: string) => wireOf(deploymentId)?.thinkingBudget !== undefined;
const honoured = (deploymentId: string) => wireOf(deploymentId)?.thinkingBlock === 'accepted' && !unhonoured(deploymentId);
const placeholders = (deployment: Pick<Deployment, 'slots' | 'slotResolverRefs'>) => placeholderSlotResolver(deployment.slots, deployment.slotResolverRefs);
const originOf = (deployment: Deployment) => resolveTenantEndpoint(deployment.providerApiOrigin, deployment.slots, deployment.slotResolverRefs, placeholders(deployment)).origin;
let admitted: ReturnType<typeof admitWithReviewedValidator> | undefined;
const admittedCatalogue = () => (admitted ??= admitWithReviewedValidator(catalogue().compiled, {
  ...testCatalogueRegistries(catalogue()), modelMetadata: testCatalogueModelMetadata(catalogue()),
}));
const messagesGroups = () => catalogue().compiled.deploymentGroups.filter((group) => group.publicModelId !== undefined
  && group.clientDialectId === 'anthropic.messages' && group.operations.every((slice) => slice.providerDialectId === 'anthropic.messages'));
type Group = ReturnType<typeof messagesGroups>[number];

const manualBudget = { reasoning: { mode: 'manual', budgetTokens: 1024 } } as const;

async function served(
  group: Group,
  unready: ReadonlySet<string>,
  fidelity: 'strict' | 'best_effort',
  controls: Pick<CanonicalResponseRequest, 'reasoning' | 'text'> = manualBudget,
  providerOrder?: readonly string[],
) {
  const calls: { origin: string; budget: unknown }[] = [];
  const plan = admittedCatalogue();
  const now = () => Date.UTC(2026, 0, 2);
  const engine = new CompiledGroupEngine(plan.input, plan.createComposition(), {
    now,
    health: createHealthTracker({ now }),
    authentication: { isReady: ({ deployment }) => !unready.has(deployment.deploymentId), resolve: () => (request) => Promise.resolve(request.headers) },
    slotResolver: { resolve: (identity, reference) => placeholders(identity.deployment)(reference) },
    continuationStore: createInMemoryContinuationLeaseStore({ now }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string; thinking?: { budget_tokens?: unknown } };
      const deployment = group.deploymentIds.map(deploymentOf).find((candidate) => String(url).startsWith(`${originOf(candidate)}/`))!;
      calls.push({ origin: originOf(deployment), budget: body.thinking?.budget_tokens });
      return Response.json({ id: 'msg_budget', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: controls.text ? '{"score":1}' : 'ok' }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
  const request: CanonicalResponseRequest = { model: group.publicModelId, input: 'hello', maxOutputTokens: 2048, ...controls, fidelity };
  try {
    const result = await engine.respond({ tenantId: catalogue().compiled.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId }, request,
      { ownerKey: 'test-owner', ...(providerOrder && { providerOrder }) });
    return { calls, degradations: result.fidelity?.degradations ?? [] };
  } catch (error) {
    return { calls, refusal: error };
  }
}

it('DeepSeek V4.1 Flash 1214 FAST keeps model order after a Databricks preference and skips incompatible hosts', async () => {
  const group = messagesGroups().find((candidate) => candidate.publicModelId === 'deepseek/deepseek-v4.1-flash-1214-fast');
  assert.ok(group);
  const schema = { type: 'object', properties: { score: { type: 'integer' } }, required: ['score'], additionalProperties: false };
  const cases = [
    [{}, 'databricks'],
    [{ reasoning: { effort: 'none' } }, 'togetherai'],
    [{ text: { format: { type: 'json_schema', name: 'score', schema, strict: true } } }, 'togetherai'],
    [manualBudget, 'baseten'],
  ] as const;
  for (const fidelity of ['strict', 'best_effort'] as const) {
    for (const [controls, expected] of cases) {
      const result = await served(group, new Set(), fidelity, controls, ['databricks']);
      assert.equal(result.refusal, undefined);
      const member: Deployment | undefined = group.deploymentIds.map(deploymentOf).find((deployment) => deployment.providerId === expected);
      assert.ok(member);
      assert.deepEqual(result.calls.map((call) => call.origin), [originOf(member)]);
    }
  }
});

describe('a stated thinking budget is held to each member\'s reviewed wire fact', () => {
  it('strict refuses a budget no member honours before any call, and best effort sends it unchanged with the loss reported', async () => {
    const groups = messagesGroups().filter((candidate) => candidate.deploymentIds.every(unhonoured));
    assert.ok(groups.length > 0, 'a shipped Messages Group none of whose members honours a manual thinking budget');
    for (const group of groups) {
      const strict = await served(group, new Set(), 'strict');
      assert.ok(strict.refusal !== undefined, 'strict refuses');
      assert.deepEqual(strict.calls, []);
      const bestEffort = await served(group, new Set(), 'best_effort');
      assert.equal(bestEffort.refusal, undefined);
      assert.deepEqual(bestEffort.calls, [{ origin: originOf(deploymentOf(group.deploymentIds[0]!)), budget: 1024 }]);
      assert.ok(bestEffort.degradations?.some((loss) => loss.code === UNHONOURED && loss.path === '$.reasoning.budgetTokens'));
    }
  });

  it('a member that honours the budget serves before one ordered ahead of it that does not, under either policy', async () => {
    const group = messagesGroups().find((candidate) => unhonoured(candidate.deploymentIds[0]!) && candidate.deploymentIds.some(honoured));
    assert.ok(group, 'a shipped Messages Group that orders a member without an honoured budget ahead of one with it');
    const honouring = group.deploymentIds.filter(honoured);
    for (const fidelity of ['strict', 'best_effort'] as const) {
      const result = await served(group, new Set(), fidelity);
      assert.equal(result.calls[0]?.origin, originOf(deploymentOf(honouring[0]!)), fidelity);
      assert.ok(!(result.degradations ?? []).some((loss) => loss.code === UNHONOURED), fidelity);
    }
    const strict = await served(group, new Set(honouring), 'strict');
    assert.ok(strict.refusal !== undefined, 'strict refuses once no honouring member is ready');
    assert.deepEqual(strict.calls, []);
    const bestEffort = await served(group, new Set(honouring), 'best_effort');
    assert.ok(bestEffort.calls.length > 0 && bestEffort.calls.every((call) => call.budget === 1024));
    assert.ok(bestEffort.degradations?.some((loss) => loss.code === UNHONOURED));
  });
});
