import { validateCompiledAuthority as validateCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-authority';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admitCompiledAuthorityV2 } from './compiled-authority-v2.js';
import { createConsumedSdkRichExecutionV2 } from './consumed-sdk-rich-v2.js';
import { createFinalEvidenceDestinationV2, persistFinalEvidenceV2 } from './evidence-persistence-v2.js';
import { contentDigest} from '@tokedex/provider-configuration';
import { compileCatalogueAdapterBindings, createCompiledRoute } from '@tokedex/engine';
import { createCallBudget } from '../framework/call-budget.js';
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createPostSdkRunBindingV2, createPostSdkV2Authorization } from './binding-v2.js';
import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
import { createTrustedDirectAdapterRegistry, createTrustedGatewayBehaviorRegistry } from '@tokedex/provider-runtime-assets/trusted-composition';
import { createControlledProviderExecutionPortsV2, type ProviderExecutionV2 } from './controlled-provider-fetch-v2.js';
import { POST_SDK_GATEWAY_CELLS_V2, POST_SDK_RICH_SCENARIOS_V2 } from './cohort-v2.js';
import { createPostSdkCurrentConfigManifestV2 } from './manifest-v2.js';
import { createPostSdkRichScenarioManifestV2 } from './rich-scenarios-v2.js';
import { consumePrerequisitePermitV2, createNativeTransportPortV2, createPreparedExecutorPortV2, createPrerequisitePortV2 } from './ports-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';

// Share only immutable inputs; every fixture still constructs fresh authorization and budget state.
const compiled = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
let richFixturePlan: ReturnType<typeof planScenarios> | undefined;
let runtimeFixturePlan: ReturnType<typeof planScenarios> | undefined;

test('a retained final-fetch callback cannot enter a later invocation or a completed lifetime', async () => {
  const f = await fixture();
  const origin = f.binding.compiled.deployments.find((d) => d.deploymentId === f.first.deploymentId)!.providerApiOrigin;
  const callbacks: (typeof fetch)[] = [];
  let releaseSecond!: () => void;
  let enteredSecond!: () => void;
  const secondEntered = new Promise<void>((resolve) => { enteredSecond = resolve; });
  const secondReleased = new Promise<void>((resolve) => { releaseSecond = resolve; });
  let credentials = 0;
  let nativeCalls = 0;
  const pair = pairFor(f, { mode: 'compiled-engine', executeCompiled: async ({ fetchImpl }) => {
    callbacks.push(fetchImpl);
    if (callbacks.length === 2) { enteredSecond(); await secondReleased; }
    await fetchImpl(origin);
    return 'continue';
  } }, async () => { throw new Error('direct transport is not used by this port-lifetime test'); }, () => undefined);
  // Invoke the prepared port with controller-shaped callbacks to isolate its
  // lifetime guard; the existing controller tests cover permit consumption.
  const execute = (signal: AbortSignal) => pair.executor.execute({ signal, caseBinding: f.first,
    reservation: { caseId: f.first.authority.scenario.caseId } as never,
    resolvePrerequisite: () => { credentials++; return {} as never; },
    nativeTransport: async () => { nativeCalls++; return new Response('{}'); },
  });
  const firstAbort = new AbortController();
  await execute(firstAbort.signal);
  const second = execute(new AbortController().signal);
  await secondEntered;
  await assert.rejects(callbacks[0]!(origin), /no longer active/);
  firstAbort.abort();
  await assert.rejects(callbacks[0]!(origin), /no longer active/);
  assert.deepEqual([credentials, nativeCalls], [1, 1]);
  releaseSecond();
  await second;
  await assert.rejects(callbacks[0]!(origin), /no longer active/);
  await assert.rejects(callbacks[1]!(origin), /no longer active/);
  assert.deepEqual([credentials, nativeCalls], [2, 2]);
});

test('aborting while the native predicate is pending prevents credential acquisition', async () => {
  const f = await fixture();
  const origin = f.binding.compiled.deployments.find((d) => d.deploymentId === f.first.deploymentId)!.providerApiOrigin;
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const abort = new AbortController();
  let credentials = 0;
  const pair = pairFor(f, { mode: 'compiled-engine', executeCompiled: async ({ fetchImpl }) => {
    await fetchImpl(origin); return 'passed';
  } }, async () => { throw new Error('unexpected native fetch'); }, async () => { entered(); await pending; });
  const execution = pair.executor.execute({ signal: abort.signal, caseBinding: f.first,
    reservation: { caseId: f.first.authority.scenario.caseId } as never,
    resolvePrerequisite: () => { credentials++; return {} as never; },
    nativeTransport: async () => { throw new Error('unexpected transport'); },
  });
  const rejected = assert.rejects(execution, /no longer active/);
  await started;
  abort.abort();
  release();
  await rejected;
  assert.equal(credentials, 0);
});

function fixture() {
  const plan = richFixturePlan ??= planScenarios(createPostSdkRichScenarioManifestV2({
    compiled, reviewId: 'review.post-sdk.controller.fixture.v2', implementationClosureDigest: contentDigest('test', { closure: 1 }),
  }), compiled);
  const authorization = authorizationForPlan(plan);
  const budget = createCallBudget({ budgetId: 'budget.controlled-fetch', authorization });
  const cells = new Map(POST_SDK_GATEWAY_CELLS_V2.map((cell) => [cell.id, cell]));
  const groups = new Map<string, string | undefined>(POST_SDK_RICH_SCENARIOS_V2.map((scenario) => [scenario.id, cells.get(scenario.cellId)?.groupId]));
  const groupId = (caseId: string) => {
    const selected = groups.get(caseId);
    if (selected === undefined) throw new Error(`current rich fixture has no Group for ${caseId}`);
    return selected;
  };
  const selections = plan.orderedCases.map((authority) => ({ caseId: authority.scenario.caseId, groupId: groupId(authority.scenario.caseId) }));
  const v2Authorization = createPostSdkV2Authorization({ plan, authorization, compiled, selections });
  const binding = createPostSdkRunBindingV2({ plan, authorization, budget, compiled, v2Authorization, cases: plan.orderedCases.map((authority) => ({ authority, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId, groupId: groupId(authority.scenario.caseId) })) });
  const first = binding.cases[0]!;
  const portBinding = Object.freeze({ implementationId: first.authority.scenario.route.trustedImplementationId, revision: first.authority.executorContractRevision, implementationClosureDigest: first.authority.implementationClosureDigest, compiledConfigurationDigest: binding.plan.source.compiledConfigurationDigest, compiledConfigurationRevision: binding.plan.source.compiledConfigurationRevision, groupId: first.groupId, groupAuthorityDigest: first.groupAuthorityDigest! });
  return { binding, first, portBinding };
}

function runtimeFixture() {
  // The sealed cohort's native Responses Group.
  const groupId = POST_SDK_GATEWAY_CELLS_V2.find((cell) => !('clientDialectId' in cell) && cell.providerDialectId === 'openai.responses')!.groupId;
  const plan = runtimeFixturePlan ??= planScenarios(createPostSdkCurrentConfigManifestV2({ compiled, reviewId: 'review.post-sdk.current-config.test', implementationClosureDigest: contentDigest('test', { closure: 'runtime-adapter' }), caseId: 'post-sdk.current-config.openai-responses.v2', groupId, behaviorContractIds: ['behavior.responses.history.v1'] }), compiled);
  const authorization = authorizationForPlan(plan);
  const budget = createCallBudget({ budgetId: 'budget.post-sdk.current-config', authorization });
  const v2Authorization = createPostSdkV2Authorization({ plan, authorization, compiled, selections: [{ caseId: plan.orderedCases[0]!.scenario.caseId, groupId }] });
  const binding = createPostSdkRunBindingV2({ plan, authorization, budget, compiled, v2Authorization, cases: plan.orderedCases.map((authority) => ({ authority, groupId, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId })) });
  const caseBinding = binding.cases[0]!;
  const deployment = compiled.deployments.find((item) => item.deploymentId === caseBinding.deploymentId)!;
  const portBinding = Object.freeze({ implementationId: caseBinding.authority.scenario.route.trustedImplementationId, revision: caseBinding.authority.executorContractRevision, implementationClosureDigest: caseBinding.authority.implementationClosureDigest, compiledConfigurationDigest: compiled.contentDigest, compiledConfigurationRevision: compiled.revision, groupId: caseBinding.groupId, groupAuthorityDigest: caseBinding.groupAuthorityDigest! });
  return { compiled, deployment, binding, caseBinding, portBinding };
}

function pairFor(f: Awaited<ReturnType<typeof fixture>>, execution: ProviderExecutionV2, rawFetch: typeof fetch, assertNativeRequest: (request: Request) => void | Promise<void>) {
  return createControlledProviderExecutionPortsV2({ compiled: f.binding.compiled, caseBinding: f.first, binding: f.portBinding, execution, rawFetch, assertNativeRequest });
}

test('controlled execution counts only the final SDK fetch and preserves its original Response', async () => {
  const f = runtimeFixture();
  const approved = compileCatalogueAdapterBindings(
    f.compiled,
    createTrustedDirectAdapterRegistry(ADAPTER_REGISTRY_SNAPSHOT),
    { validate: validateCompiledProviderConfiguration },
    createTrustedGatewayBehaviorRegistry(BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT),
  ).find((binding) => binding.deployment.deploymentId === f.deployment.deploymentId);
  assert.ok(approved);
  let calls = 0;
  const pair = createControlledProviderExecutionPortsV2({
    compiled: f.compiled,
    caseBinding: f.caseBinding,
    binding: f.portBinding,
    execution: {
      mode: 'consumed-sdk',
      createProvider: ({ fetchImpl }) => createCompiledRoute(approved, { operationId: f.caseBinding.operationId, authentication: { isReady: () => true, resolve: () => async (request) => ({ ...request.headers, authorization: 'Bearer test-only' }) }, fetchImpl }).provider,
      execute: async ({ provider, signal }) => { await provider.invoke!({ model: f.deployment.upstreamModelId, input: 'Hello' }, { signal, fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } }); return 'passed'; },
    },
    rawFetch: async () => { calls += 1; return new Response(JSON.stringify({ id: 'resp-test', object: 'response', created_at: 1, model: f.deployment.upstreamModelId, status: 'completed', output: [{ type: 'message', id: 'msg-test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })); },
    assertNativeRequest: async (request) => {
    assert.equal(request.method, 'POST');
    assert.equal(new URL(request.url).pathname, '/v1/responses');
      assert.equal((await request.clone().json() as { model: string }).model, f.deployment.upstreamModelId);
    },
  });
  const prerequisite = createPrerequisitePortV2({ binding: f.portBinding, acquire: () => true });
  const controller = createRunControllerV2({ binding: f.binding, prerequisites: [prerequisite], transport: [pair.transport], executors: [pair.executor] });
  await controller.run({ caseId: f.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal, timeoutMs: 10 });
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.equal(calls, 1);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
});

test('missing credential prevents native entry after SDK request construction and remains a controller 1/0/0 outcome', async () => {
  const f = await fixture();
  let invoked = 0;
  let finalFetch: typeof fetch | undefined;
  const providerOrigin = new URL(
    f.binding.compiled.deployments.find(
      (deployment) => deployment.deploymentId === f.first.deploymentId,
    )!.providerApiOrigin,
  ).origin;
  const pair = pairFor(f, {
    mode: 'consumed-sdk',
    createProvider: ({ fetchImpl }) => {
      invoked += 1;
      finalFetch = fetchImpl;
      return {} as never;
    },
    execute: async () => {
      await finalFetch!(new Request(providerOrigin));
      return 'passed';
    },
  }, async () => new Response('unexpected'), () => undefined);
  const portBindings = f.binding.cases.map((item) => Object.freeze({ implementationId: item.authority.scenario.route.trustedImplementationId, revision: item.authority.executorContractRevision, implementationClosureDigest: item.authority.implementationClosureDigest, compiledConfigurationDigest: f.binding.plan.source.compiledConfigurationDigest, compiledConfigurationRevision: f.binding.plan.source.compiledConfigurationRevision, groupId: item.groupId, groupAuthorityDigest: item.groupAuthorityDigest! })).filter((item, index, values) => values.findIndex((other) => JSON.stringify(other) === JSON.stringify(item)) === index);
  const controller = createRunControllerV2({
    binding: f.binding,
    prerequisites: portBindings.map((binding) => createPrerequisitePortV2({ binding, acquire: () => false })),
    transport: portBindings.map((binding) => binding.groupId === f.portBinding.groupId ? pair.transport : createNativeTransportPortV2({ binding, dispatch: async () => new Response('{}') })),
    executors: portBindings.map((binding) => binding.groupId === f.portBinding.groupId ? pair.executor : createPreparedExecutorPortV2({ binding, execute: async () => 'passed' })),
  });
  await assert.rejects(controller.run({ caseId: f.first.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal, timeoutMs: 10 }), /missing-credential/);
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.equal(invoked, 1);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 0, 0]);
});


test('current SDK failure evidence persists one-attempt stop-first outcomes without hostile transport data', async () => {
  for (const mode of ['malformed', 'truncated', 'network', '503', 'cancel'] as const) {
    const f = fixture();
    const abort = new AbortController();
    const marker = `hostile-${mode}-body-marker`;
    const credential = `synthetic-${mode}-credential-marker`;
    const hostileUrl = `https://upstream.invalid/${marker}?credential=${credential}`;
    const events: string[] = [];
    let fetches = 0;
    const pairs = f.binding.cases.map((caseBinding) => {
      const scenario = POST_SDK_RICH_SCENARIOS_V2.find((candidate) => candidate.id === caseBinding.authority.scenario.caseId)!;
      const deployment = f.binding.compiled.deployments.find((candidate) => candidate.deploymentId === caseBinding.deploymentId)!;
      const portBinding = Object.freeze({
        caseId: caseBinding.authority.scenario.caseId,
        implementationId: caseBinding.authority.scenario.route.trustedImplementationId,
        revision: caseBinding.authority.executorContractRevision,
        implementationClosureDigest: caseBinding.authority.implementationClosureDigest,
        compiledConfigurationDigest: f.binding.compiled.contentDigest,
        compiledConfigurationRevision: f.binding.compiled.revision,
        groupId: caseBinding.groupId, groupAuthorityDigest: caseBinding.groupAuthorityDigest!,
      });
      const pair = createControlledProviderExecutionPortsV2({
        compiled: f.binding.compiled, caseBinding, binding: portBinding,
        execution: createConsumedSdkRichExecutionV2({
          compiled: f.binding.compiled, deployment, operationId: caseBinding.operationId, scenario, state: {},
          resolveCredential: () => { events.push('credential'); return credential; },
        }),
        assertNativeRequest: (request) => {
          assert.equal(request.method, 'POST');
          assert.equal(new URL(request.url).pathname, '/v1/responses');
          assert.ok(request.signal instanceof AbortSignal);
        },
        rawFetch: async (input) => {
          fetches += 1; events.push('fetch');
          const request = input instanceof Request ? input : new Request(input);
          assert.equal(request.headers.get('authorization'), `Bearer ${credential}`);
          if (mode === 'truncated' && fetches === 1) return Response.json({
            id: 'resp-retirement-positive', object: 'response', created_at: 1, model: deployment.upstreamModelId, status: 'completed',
            output: [{ type: 'message', id: 'msg-retirement-positive', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'alpha', annotations: [] }] }],
            usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
          });
          if (mode === 'malformed') return new Response(`{${marker}`, { headers: { 'content-type': 'application/json' } });
          if (mode === 'truncated') {
            const response = { id: 'resp-retirement-truncated', object: 'response', created_at: 1, model: deployment.upstreamModelId, status: 'in_progress', output: [] };
            const item = { type: 'message', id: 'msg-retirement-truncated', role: 'assistant', status: 'in_progress', content: [] };
            return new Response([
              { type: 'response.created', sequence_number: 0, response },
              { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item },
              { type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
              { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, item_id: item.id, content_index: 0, delta: marker, logprobs: [] },
            ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
          }
          if (mode === '503') return Response.json({ error: { message: hostileUrl } }, { status: 503 });
          if (mode === 'cancel') { abort.abort(); throw new DOMException(hostileUrl, 'AbortError'); }
          throw new Error(hostileUrl);
        },
      });
      return { ...pair, prerequisite: createPrerequisitePortV2({ binding: portBinding, acquire: () => true }) };
    });
    const controller = createRunControllerV2({ binding: f.binding, prerequisites: pairs.map((pair) => pair.prerequisite), transport: pairs.map((pair) => pair.transport), executors: pairs.map((pair) => pair.executor) });
    const run = (index: number) => controller.run({ caseId: f.binding.cases[index]!.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: abort.signal, timeoutMs: 5_000 });
    const failedIndex = mode === 'truncated' ? 1 : 0;
    if (failedIndex === 1) await run(0);
    await assert.rejects(run(failedIndex));
    const expectedCalls = failedIndex + 1;
    await assert.rejects(run(failedIndex + 1));
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.equal(evidence.status, mode === 'cancel' ? 'cancelled' : 'failed', mode);
    assert.equal(evidence.reason, mode === '503' ? 'http-non2xx' : mode === 'cancel' ? 'cancelled' : mode === 'network' ? 'network' : 'executor-rejected', mode);
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [expectedCalls, expectedCalls, expectedCalls], mode);
    assert.equal(fetches, expectedCalls, mode);
    assert.deepEqual(events, Array.from({ length: expectedCalls }, () => ['credential', 'fetch']).flat(), mode);
    assert.deepEqual(evidence.orderedCases, f.binding.authorization.orderedCases);
    assert.deepEqual(evidence.sourceRevision, f.binding.authorization.sourceRevision);
    assert.equal(evidence.identity.runId, f.binding.authorization.runId);
    assert.equal(evidence.identity.evidenceId, f.binding.authorization.evidenceId);
    assert.equal(evidence.identity.evidenceDestinationId, f.binding.authorization.evidenceDestinationId);
    assert.equal(evidence.identity.budgetId, f.binding.budget.identity.budgetId);
    assert.equal(evidence.globalCallCap, f.binding.budget.identity.globalCallCap);
    assert.deepEqual(evidence.providerCalls.map(({ providerId, callCap }) => ({ providerId, callCap })), f.binding.budget.identity.providerCaps);
    assert.deepEqual(evidence.rows.filter((row) => row.phase === 'reserved').map((row) => row.globalCallNumber), Array.from({ length: expectedCalls }, (_, index) => index + 1));
    const terminals = evidence.rows.filter((row) => row.phase === 'terminal');
    assert.deepEqual(terminals.map((row) => row.caseId), f.binding.cases.map((entry) => entry.authority.scenario.caseId));
    assert.ok(terminals.slice(expectedCalls).every((row) => row.reason === 'not-run-stop-first'));
    const serialized = `${JSON.stringify(evidence)}\n`;
    assert.doesNotMatch(serialized, /https?:\/\//u);
    for (const forbidden of [marker, credential, hostileUrl]) assert.equal(serialized.includes(forbidden), false, mode);
    const directory = await mkdtemp(join(tmpdir(), `current-sdk-failure-${mode}-`));
    try {
      const destination = await createFinalEvidenceDestinationV2({ directory, binding: f.binding });
      const path = await persistFinalEvidenceV2({ destination, evidence });
      assert.equal(await readFile(path, 'utf8'), serialized);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      await assert.rejects(persistFinalEvidenceV2({ destination, evidence }));
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});
