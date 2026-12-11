import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore, type ModelInvocationResult } from '@tokedex/core/ir';
import { CompiledGroupEngine } from '@tokedex/engine';
import { admitInstalledRouters, restoreBuildValidatedCompiledGroups, restoreBuildValidatedInstalledRouters, type InstalledRouterAuthority } from '@tokedex/engine/internal/build-validated-groups';
import { sealArtifact, type ModelMetadataArtifact } from '@tokedex/provider-configuration';
import { compileReviewedModelGroupStrategy } from '@tokedex/provider-configuration/compiler';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, selectModelGroup, modelGroupTraits, traits } from '../../provider-configuration/src/catalogue-traits.fixtures.js';
import { testStaticAuthentication } from '../../engine/src/catalogue/compiled-authentication.fixtures.js';
import { buildValidatedWorkerArtifact } from './build-worker-artifact.js';
import { createBuildValidatedRuntimeComposition, createRuntimeComposition } from './runtime-composition.js';
import { restoreWorkerArtifact } from './worker-artifact-data.js';

test('the packed Worker data round-trips the independently authored catalogue and its real engine index', () => {
  const { compiled, registries, modelMetadata } = testCatalogue();
  const runtime = { compiled, registries, ...(modelMetadata === undefined ? {} : { modelMetadata }) };
  const artifact = buildValidatedWorkerArtifact(runtime);
  const restored = restoreWorkerArtifact(JSON.parse(JSON.stringify(artifact)) as typeof artifact);
  assert.deepEqual(restored.runtime, runtime);
  assert.deepEqual(buildValidatedWorkerArtifact(restored.runtime), artifact);
  assert.deepEqual(artifact.modelMetadata, modelMetadata, 'published prices remain a single visible sealed artifact');
  const plan = restoreBuildValidatedCompiledGroups(restored.runtime.compiled, restored.groups, createBuildValidatedRuntimeComposition(restored.runtime));
  const ports = { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore() };
  const ordinary = new CompiledGroupEngine(compiled, createRuntimeComposition(runtime), ports);
  const shipped = new CompiledGroupEngine(plan.input, plan.createComposition(), ports);
  assert.deepEqual(shipped.all(), ordinary.all());
  assert.deepEqual(shipped.modelGroups(), ordinary.modelGroups());
  assert.deepEqual(shipped.listed(), ordinary.listed());
  for (const group of ordinary.listed()) {
    const address = { tenantId: group.tenantId, publicModelId: group.group.publicModelId, clientDialectId: group.group.clientDialectId };
    assert.deepEqual(shipped.admittingDeploymentIds(address, { model: address.publicModelId, input: 'hello' }),
      ordinary.admittingDeploymentIds(address, { model: address.publicModelId, input: 'hello' }));
  }
});

test('restored trusted callbacks preserve direct and ranked ModelGroup inference, routing, and streaming', async () => {
  const runtime = testCatalogue();
  const restored = restoreWorkerArtifact(JSON.parse(JSON.stringify(buildValidatedWorkerArtifact(runtime))) as ReturnType<typeof buildValidatedWorkerArtifact>);
  const plan = restoreBuildValidatedCompiledGroups(restored.runtime.compiled, restored.groups, createBuildValidatedRuntimeComposition(restored.runtime));
  const direct = selectGroup(runtime, traits.onClientDialect('openai.chat-completions'), traits.onProviderApi('openai-chat-completions')).group;
  const ranked = selectModelGroup(runtime, modelGroupTraits.modelGroupStrategy('model-group.cost.v1'),
    modelGroupTraits.someCandidate(traits.onProviderApi('openai-chat-completions'))).modelGroup;
  const retryable = selectModelGroup(runtime, {
    label: 'multiple Chat-backed candidates on the Chat client dialect',
    test: ({ candidates }) => new Set(candidates.filter(({ group, deployments }) => group.clientDialectId === 'openai.chat-completions'
      && deployments.every((deployment) => deployment.providerApiId === 'openai-chat-completions')).map(({ group }) => group.canonicalModelId)).size > 1,
  }).modelGroup;
  assert.ok(retryable.models.length > 1 && retryable.maxRequestNativeAttempts > 1);
  assert.ok(retryable.fallbackEligibleFailureClasses.includes('provider-unavailable'));
  const makeEngine = (shipped: boolean, refusePrimary: boolean) => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const engine = new CompiledGroupEngine(shipped ? plan.input : runtime.compiled,
      shipped ? plan.createComposition() : createRuntimeComposition(runtime), {
        authentication: testStaticAuthentication(undefined, ({ deployment }) => deployment.providerApiId === 'openai-chat-completions'),
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl: async (input, init) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          calls.push({ url: String(input), body });
          if (refusePrimary && calls.length === 1) return Response.json({
            error: { message: 'offline primary unavailable', type: 'server_error', code: 'service_unavailable' },
          }, { status: 503 });
          const completion = { id: 'chatcmpl-offline', object: 'chat.completion', created: 1, model: body['model'],
            choices: [{ index: 0, message: { role: 'assistant', content: 'offline result' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
          return body['stream'] === true ? new Response(`data: ${JSON.stringify({ ...completion, object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'offline result' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } }) : Response.json(completion);
        },
      });
    return { engine, calls };
  };
  for (const [publicModelId, refusePrimary] of [
    [direct.publicModelId!, false], [ranked.publicModelId, false], [retryable.publicModelId, true],
  ] as const) {
    const ordinary = makeEngine(false, refusePrimary);
    const shipped = makeEngine(true, refusePrimary);
    const address = { tenantId: runtime.compiled.tenantId, clientDialectId: 'openai.chat-completions', publicModelId };
    const request = { model: publicModelId, input: 'hello' };
    const context = { ownerKey: 'offline-owner' };
    const expected = await ordinary.engine.respond(address, request, context);
    const actual = await shipped.engine.respond(address, request, context);
    assert.equal(actual.responses[0]?.output[0]?.type, 'message');
    assert.equal(shipped.calls.length, refusePrimary ? 2 : 1);
    if (refusePrimary) {
      assert.notEqual(shipped.calls[0]?.body['model'], shipped.calls[1]?.body['model'], 'retryable refusal advances to another ModelGroup member');
      assert.equal(actual.responses[0]?.model, shipped.calls[1]?.body['model']);
    }
    // Independent invocations mint independent router response/message ids.
    const contents = (result: ModelInvocationResult) => result.responses.map(({ id: _responseId, ...response }) => ({
      ...response, output: response.output.map((item) => {
        if (item.type !== 'message') return item;
        const { id: _messageId, assistantMessageId: _assistantId, ...message } = item;
        return message;
      }),
    }));
    assert.deepEqual(contents(actual), contents(expected));
    assert.deepEqual(shipped.calls, ordinary.calls, 'precomputed ranking selects the same upstream and wire request');
    const kinds = async (engine: CompiledGroupEngine) => {
      const events: string[] = [];
      for await (const event of engine.stream(address, { ...request, stream: true }, context)) events.push(event.event.type);
      return events;
    };
    const expectedEvents = await kinds(ordinary.engine);
    assert.ok(expectedEvents.includes('response.output_text.delta'));
    assert.deepEqual(await kinds(shipped.engine), expectedEvents);
    assert.deepEqual(shipped.calls, ordinary.calls);
  }
});

test('caller-supplied Worker authority keeps full validation rather than the shipped-byte shortcut', () => {
  const runtime = testCatalogue();
  const composition = createRuntimeComposition(runtime);
  assert.doesNotThrow(() => composition.validator.validate(structuredClone(runtime.compiled), composition.behaviors));
  const forged = structuredClone(runtime.compiled);
  forged.deploymentGroups[0]!.canonicalModelId = 'synthetic-uninstalled-model';
  assert.throws(() => composition.validator.validate(forged, composition.behaviors));
  const shipped = createBuildValidatedRuntimeComposition(runtime);
  assert.throws(() => shipped.validator.validate(structuredClone(runtime.compiled), shipped.behaviors), /cannot admit caller input/);
  for (const upstream of runtime.registries.behaviorContract.upstreamCapabilities) {
    assert.deepEqual(shipped.behaviors.getUpstreamCapability(upstream.providerApiId, upstream.upstreamModelId), upstream);
  }
});

test('precomputed installed routers serve exactly as runtime router admission does', async () => {
  const runtime = testCatalogue();
  const composition = createRuntimeComposition(runtime);
  const dialects = ['anthropic.messages', 'openai.chat-completions', 'openai.responses'];
  const failures = ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error'] as const;
  const program = {
    id: 'fixture-router.intelligence.v1', version: '1.0.0', language: 'strategy-tree.v1' as const,
    strategy: { pipeline: [{ sort: [{ intelligence: 'desc' as const }] }] },
    facts: { intelligence: { metric: (runtime.modelMetadata as ModelMetadataArtifact).qualityMetric } },
    maximumNativeAttempts: 3, fallbackEligibleFailureClasses: [...failures],
  };
  const revisionInputs = { catalogueRevision: 'fixture-catalogue-revision', configurationContentDigest: runtime.compiled.contentDigest,
    modelMetadataContentDigest: composition.modelMetadata!.modelMetadataContentDigest };
  const routers = sealArtifact('installed-router-authority.v1', {
    schemaVersion: 'installed-router-authority.v1',
    facts: { revisionInputs, endpoints: [...new Set(runtime.compiled.deployments.map(({ endpointId }) => endpointId))].map((endpointId) => ({ endpointId, keptSourceDeleted: false })) },
    strategies: [{ ...program, strategyDigest: compileReviewedModelGroupStrategy(program).strategyDigest }],
    definitions: [{
      modelGroupId: 'fixture-intelligence', publicModelId: 'aa/fixture-intelligence', enabled: true, discovery: { listed: true },
      maxRequestNativeAttempts: 3, fallbackEligibleFailureClasses: [...failures],
      strategyRef: { modelGroupStrategyId: program.id, modelGroupStrategyVersion: program.version },
      clientDialectIds: dialects, capabilities: Object.fromEntries(dialects.map((dialect) => [dialect, []])),
    }],
    revisionInputs,
  } satisfies InstalledRouterAuthority & { revisionInputs: unknown });
  const restored = restoreWorkerArtifact(JSON.parse(JSON.stringify(buildValidatedWorkerArtifact(runtime, routers))) as ReturnType<typeof buildValidatedWorkerArtifact>);
  const base = () => restoreBuildValidatedCompiledGroups(restored.runtime.compiled, restored.groups, createBuildValidatedRuntimeComposition(restored.runtime));
  const precomputed = restoreBuildValidatedInstalledRouters(base(), restored.routers!, routers.contentDigest);
  const admitted = admitInstalledRouters(base(), revisionInputs.catalogueRevision, routers, routers.contentDigest).plan;
  assert.deepEqual(precomputed.installedRouters, admitted.installedRouters);
  assert.equal(admitted.installedRouters[0]?.unavailableReason, undefined, 'the fixture router resolves');
  assert.ok(restored.routers!.modelGroups.some((entry) => entry.efforts !== undefined), 'the fixture router ranks per effort');
  assert.deepEqual(precomputed.modelGroups, admitted.modelGroups);
  const engine = (plan: typeof admitted) => {
    const calls: unknown[] = [];
    return { calls, engine: new CompiledGroupEngine(plan.input, plan.createComposition(), {
      authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return Response.json({ error: { message: 'offline', type: 'server_error', code: 'service_unavailable' } }, { status: 503 });
      },
    }) };
  };
  const shipped = engine(precomputed), ordinary = engine(admitted);
  assert.deepEqual(shipped.engine.modelGroups(), ordinary.engine.modelGroups());
  assert.deepEqual(shipped.engine.routes(), ordinary.engine.routes());
  for (const clientDialectId of dialects) {
    const address = { tenantId: runtime.compiled.tenantId, clientDialectId, publicModelId: 'aa/fixture-intelligence' };
    for (const request of [{ model: address.publicModelId, input: 'hello' }, { model: address.publicModelId, input: 'hello', reasoning: { effort: 'high' as const } }]) {
      const outcome = async (target: ReturnType<typeof engine>) => target.engine.respond(address, request, { ownerKey: 'router-owner' })
        .then(() => 'served', (error: unknown) => error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      assert.equal(await outcome(shipped), await outcome(ordinary));
    }
  }
  assert.ok(ordinary.calls.length > 0, 'the router reached upstream members');
  assert.deepEqual(shipped.calls, ordinary.calls, 'precomputed rankings try the same members with the same wire requests');
});
