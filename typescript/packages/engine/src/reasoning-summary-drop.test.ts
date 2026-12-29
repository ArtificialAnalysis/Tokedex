import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { productionCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { createHealthTracker } from './credentials/health/tracker.js';
import { CompiledGroupEngine } from './compiled-group-engine.js';
import { CompiledGroupError } from './groups/compiled-group-errors.js';
import { admitWithReviewedValidator } from './compiled-validator.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';

// Codex sends reasoning.summary "auto" on every model it has no metadata for.
// These shipped Responses Groups bind no summary, and each member carries the
// reviewed drop-reasoning-summary decision. So a defaulted or best-effort request
// is served without the summary and reports the drop, and only a strict one is
// refused, by the reason that names Codex's setting. These are the Groups of
// the Codex agent coordinates; a Group that binds no reasoning control at all
// refuses a strict summary as an unadmitted reasoning control instead.
const GROUPS = [
  'deepseek/deepseek-v4-pro-0813',
  'z-ai/glm-5.3-flash',
  'mistralai/mistral-large-4-0',
  'mistralai/mistral-small-2603',
  'google/gemma-4-26b-a4b-it',
] as const;
const SUMMARY_PATH = '$.reasoning.summary';
let shipped: ReturnType<typeof productionCatalogue> | undefined;
const catalogue = () => (shipped ??= productionCatalogue());

type Deployment = ReturnType<typeof catalogue>['compiled']['deployments'][number];
const responsesGroup = (publicModelId: string) => {
  const group = catalogue().compiled.deploymentGroups.find((candidate) => candidate.clientDialectId === 'openai.responses' && candidate.publicModelId === publicModelId);
  assert.ok(group, `no shipped Responses Group for ${publicModelId}`);
  return group;
};
const memberOperation = (deployment: Deployment, operationId: string) => deployment.operations.find((operation) => operation.operationId === operationId)!;
// A member that defaults to best effort, so a request without a fidelity can use its decisions.
const bestEffortMember = (publicModelId: string) => {
  const group = responsesGroup(publicModelId);
  const deployment = catalogue().compiled.deployments.find((candidate) => group.deploymentIds.includes(candidate.deploymentId)
    && memberOperation(candidate, singleWireOperation(group).operationId).fidelityAdmission.defaultMode === 'best_effort');
  assert.ok(deployment, `no best-effort member in ${publicModelId}`);
  return { group, deployment };
};

function upstream(providerDialectId: string, model: unknown): Response {
  if (providerDialectId === 'google.generate-content') {
    return Response.json({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: model });
  }
  return Response.json({ id: 'summary-drop', object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
}

let admitted: ReturnType<typeof admitWithReviewedValidator> | undefined;
const admittedCatalogue = () => (admitted ??= admitWithReviewedValidator(catalogue().compiled, {
  ...testCatalogueRegistries(catalogue()), modelMetadata: testCatalogueModelMetadata(catalogue()),
}));

/** Only `ready` holds a credential, so the Group can serve through it alone. */
async function send(publicModelId: string, ready: Deployment, fidelity: 'strict' | 'best_effort' | undefined, bodies: string[] = []) {
  const plan = admittedCatalogue();
  const providerDialectId = memberOperation(ready, singleWireOperation(responsesGroup(publicModelId)).operationId).providerDialectId;
  // Admission is immutable; every observation still owns fresh runtime ports.
  const engine = new CompiledGroupEngine(plan.input, plan.createComposition(), {
    health: createHealthTracker(),
    authentication: testStaticAuthentication(undefined, ({ deployment }) => deployment.deploymentId === ready.deploymentId),
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async (_url, init) => {
      bodies.push(String(init?.body));
      return upstream(providerDialectId, ready.upstreamModelId);
    },
  });
  const request = { model: publicModelId, input: 'Say hello.', reasoning: { summary: 'auto' },
    ...(fidelity === undefined ? {} : { fidelity }) } as unknown as CanonicalResponseRequest;
  const result = await engine.respond({ tenantId: catalogue().compiled.tenantId, clientDialectId: 'openai.responses', publicModelId }, request,
    { ownerKey: 'test-owner' });
  return { bodies, result };
}

describe('a Responses Group that binds no summary drops Codex\'s summary at best effort and refuses it under strict', () => {
  it('each listed Group binds no summary, defaults to best effort and carries the drop decision', () => {
    for (const publicModelId of GROUPS) {
      const group = responsesGroup(publicModelId);
      assert.equal(singleWireOperation(group).fidelityAdmission.defaultMode, 'best_effort', publicModelId);
      assert.ok(singleWireOperation(group).fidelityAdmission.degradationDecisions.some((decision) => decision.when.canonicalPath === SUMMARY_PATH && decision.action === 'omit'), publicModelId);
      for (const deployment of catalogue().compiled.deployments.filter((candidate) => group.deploymentIds.includes(candidate.deploymentId))) {
        const bindings = memberOperation(deployment, singleWireOperation(group).operationId).effectiveBehaviorBindings;
        assert.ok(!bindings.some((binding) => binding.parameterBindings.some((parameter) => parameter.parameterId === 'reasoning.summary')), deployment.deploymentId);
      }
    }
  });

  for (const publicModelId of GROUPS) {
    for (const fidelity of [undefined, 'best_effort'] as const) {
      it(`${publicModelId} ${fidelity ?? 'defaulted'}: serves without the summary and reports the drop`, async () => {
        const { deployment } = bestEffortMember(publicModelId);
        const { bodies, result } = await send(publicModelId, deployment, fidelity);
        assert.equal(bodies.length, 1);
        assert.ok(!bodies[0]!.includes('summary'), 'the summary reached the provider');
        const dropped = result.fidelity?.degradations.filter((entry) => entry.path === SUMMARY_PATH) ?? [];
        assert.equal(dropped.length, 1);
        assert.match(String(dropped[0]!.code), /^provider\.degradation\.[a-z]+\.reasoning_summary_omitted$/);
      });
    }

    it(`${publicModelId} strict: refuses before dispatch, naming Codex's setting and the best-effort opt-out`, async () => {
      const { deployment } = bestEffortMember(publicModelId);
      const bodies: string[] = [];
      await assert.rejects(
        () => send(publicModelId, deployment, 'strict', bodies),
        (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'reasoning-summary-unadmitted'
          && error.message.includes('reasoning.summary'),
      );
      assert.equal(bodies.length, 0);
    });
  }
});
