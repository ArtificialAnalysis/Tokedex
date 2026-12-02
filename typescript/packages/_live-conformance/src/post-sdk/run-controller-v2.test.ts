import { admitCompiledAuthorityV2 } from './compiled-authority-v2.js';
import assert from 'node:assert/strict';
import { adaptiveCoverageCaseV2 } from './adaptive-conformance-v2.js';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { contentDigest} from '@tokedex/provider-configuration';
import { createCallBudget } from '../framework/call-budget.js';
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createPostSdkRunBindingV2, createPostSdkV2Authorization } from './binding-v2.js';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { POST_SDK_GATEWAY_CELLS_V2, POST_SDK_RICH_SCENARIOS_V2 } from './cohort-v2.js';
import { createPostSdkRichScenarioManifestV2 } from './rich-scenarios-v2.js';
import { consumePrerequisitePermitV2, createNativeTransportPortV2, createPreparedExecutorPortV2, createPrerequisitePortV2, ResponseMalformedV2 } from './ports-v2.js';
import { createFinalEvidenceV2, createRunControllerV2, validateFinalEvidenceV2 } from './run-controller-v2.js';
import { createFinalEvidenceDestinationV2, persistFinalEvidenceV2 } from './evidence-persistence-v2.js';

// Share only immutable inputs; every fixture still constructs fresh authorization and budget state.
const compiled = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
let fixturePlan: ReturnType<typeof planScenarios> | undefined;

function fixture() {
  const plan = fixturePlan ??= planScenarios(createPostSdkRichScenarioManifestV2({
    compiled, reviewId: 'review.post-sdk.controller.fixture.v2', implementationClosureDigest: contentDigest('test', { closure: 1 }),
  }), compiled);
  const authorization = authorizationForPlan(plan); const budget = createCallBudget({ budgetId: 'budget.post-sdk-v2.test', authorization });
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
  const portBinding = { compiledConfigurationDigest: binding.plan.source.compiledConfigurationDigest, compiledConfigurationRevision: binding.plan.source.compiledConfigurationRevision };
  return { binding, portBinding };
}
function controllerFor(input: { binding: Awaited<ReturnType<typeof fixture>>['binding']; portBinding: Awaited<ReturnType<typeof fixture>>['portBinding']; duplicate?: boolean; automaticCoverage?: boolean; toolSelectionCall?: number; available?: boolean; acquire?: () => boolean; release?: () => void; dispatch?: (signal: AbortSignal) => Promise<Response>; execute?: (input: { readonly caseId: string; readonly callNumber: number; readonly observeAdaptiveCoverage?: (observation: unknown) => void; readonly resolvePrerequisite: () => unknown; readonly nativeTransport: () => Promise<Response> }) => Promise<'continue' | 'passed'> }) {
  const bindings = input.binding.cases.map((item) => ({ ...input.portBinding, implementationId: item.authority.scenario.route.trustedImplementationId, revision: item.authority.executorContractRevision, implementationClosureDigest: item.authority.implementationClosureDigest, groupId: item.groupId, groupAuthorityDigest: item.groupAuthorityDigest! })).filter((binding, index, values) => values.findIndex((other) => other.implementationId === binding.implementationId && other.revision === binding.revision && other.implementationClosureDigest === binding.implementationClosureDigest && other.groupId === binding.groupId && other.groupAuthorityDigest === binding.groupAuthorityDigest) === index);
  return createRunControllerV2({ binding: input.binding,
    prerequisites: (input.duplicate ? [...bindings, bindings[0]!] : bindings).map((binding) => createPrerequisitePortV2({ binding, acquire: () => input.acquire === undefined ? input.available ?? true : input.acquire(), ...(input.release === undefined ? {} : { release: input.release }) })),
    transport: (input.duplicate ? [...bindings, bindings[0]!] : bindings).map((binding) => createNativeTransportPortV2({ binding, dispatch: async ({ signal }) => input.dispatch === undefined ? new Response('{"ok":true}', { status: 200 }) : input.dispatch(signal) })),
    executors: (input.duplicate ? [...bindings, bindings[0]!] : bindings).map((binding) => createPreparedExecutorPortV2({ binding, execute: async ({ resolvePrerequisite, nativeTransport, reservation, caseBinding, observeAdaptiveCoverage }) => {
      const outcome = input.execute === undefined ? (resolvePrerequisite(), JSON.parse(await (await nativeTransport()).text()), reservation.callNumber < caseBinding.authority.scenario.minCalls ? 'continue' : 'passed') : await input.execute({ caseId: caseBinding.authority.scenario.caseId, callNumber: reservation.callNumber, resolvePrerequisite, nativeTransport, ...(observeAdaptiveCoverage === undefined ? {} : { observeAdaptiveCoverage }) });
      if (input.automaticCoverage !== false) {
        const kind = adaptiveCoverageCaseV2(caseBinding.authority, caseBinding.groupId);
        if (kind !== undefined) observeAdaptiveCoverage?.({ phase: kind === 'buffered' ? 'buffered' : outcome === 'continue' ? 'selection' : 'replay', toolSelected: kind !== 'buffered' && (outcome === 'passed' || reservation.callNumber === (input.toolSelectionCall ?? caseBinding.authority.scenario.minCalls - 1)), reasoningPresent: false, signedState: 'not-observed', signedReplay: 'not-observed' });
      }
      return outcome;
    } })),
  });
}
function runInput(binding: Awaited<ReturnType<typeof fixture>>['binding'], signal = new AbortController().signal) { return { caseId: binding.cases[0]!.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal }; }

test('v2 closes missing credentials without native entry and finalizes safe evidence', async () => {
  const f = await fixture(); let opened = 0;
  const controller = controllerFor({ ...f, available: false, dispatch: async () => { opened += 1; return new Response('', { status: 200 }); } });
  await assert.rejects(controller.run(runInput(f.binding)), /missing-credential/);
  controller.finalize(); const evidence = createFinalEvidenceV2(controller);
  assert.equal(opened, 0); assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 0, 0]);
  assert.ok(evidence.rows.some((item) => item.reason === 'missing-credential'));
  assert.throws(() => Object.assign(evidence, { reservedCalls: 2 }), TypeError);
  assert.throws(() => Object.assign(evidence.rows[0]!, { reason: 'network' }), TypeError);
});

test('v2 pre-abort has no credential resolution or native entry', async () => {
  const f = await fixture();
  let credentials = 0;
  let opened = 0;
  const controller = controllerFor({
    ...f,
    acquire: () => {
      credentials += 1;
      return true;
    },
    dispatch: async () => {
      opened += 1;
      return new Response('unexpected', { status: 200 });
    },
  });
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    controller.run(runInput(f.binding, abort.signal)),
    /pre-transport cancellation/,
  );
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual([credentials, opened], [0, 0]);
  assert.deepEqual(
    [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
    [1, 0, 0],
  );
});

test('v2 idle stop preserves settled calls and rejects active invocation', async () => {
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); const f = await fixture();
  const controller = controllerFor({ ...f, execute: async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); await nativeTransport(); await gate; return 'continue'; } });
  vi.useFakeTimers();
  try {
    const active = controller.run(runInput(f.binding));
    const rejected = assert.rejects(active, /max-calls-without-pass/);
    await vi.advanceTimersByTimeAsync(60_000);
    assert.throws(() => controller.stop(), /active or unsettled/);
    release();
    await rejected;
  } finally {
    release();
    vi.useRealTimers();
  }
  controller.stop(); controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
  assert.ok(evidence.rows.some((row) => row.reason === 'max-calls-without-pass'));
});

test('v2 makes a caught unavailable prerequisite irreversible for its reservation', async () => {
  const f = await fixture(); let reads = 0; let opened = 0;
  const controller = controllerFor({ ...f, acquire: () => { reads += 1; return false; }, dispatch: async () => { opened += 1; return new Response('', { status: 200 }); }, execute: async ({ resolvePrerequisite }) => { assert.throws(() => resolvePrerequisite()); assert.throws(() => resolvePrerequisite()); return 'passed'; } });
  await assert.rejects(controller.run(runInput(f.binding)), /missing-credential/);
  assert.equal(reads, 1); assert.equal(opened, 0);
});

test('v2 rejects foreign and double-spent prerequisite capabilities', async () => {
  const f = await fixture(); const first = f.binding.cases[0]!; const second = f.binding.cases[1]!;
  const binding = { ...f.portBinding, implementationId: first.authority.scenario.route.trustedImplementationId, revision: first.authority.executorContractRevision, implementationClosureDigest: first.authority.implementationClosureDigest, groupId: first.groupId, groupAuthorityDigest: first.groupAuthorityDigest! };
  const port = createPrerequisitePortV2({ binding, acquire: () => true });
  const reserved = f.binding.budget.reserve({ authorizationDigest: f.binding.authorization.contentDigest, planDigest: f.binding.plan.planDigest, runId: f.binding.authorization.runId, evidenceId: f.binding.authorization.evidenceId, evidenceDestinationId: f.binding.authorization.evidenceDestinationId, caseId: first.authority.scenario.caseId, providerId: first.authority.scenario.route.providerId, callNumber: 1 });
  assert.equal(reserved.status, 'reserved'); if (reserved.status !== 'reserved') return;
  const permit = port.acquire(first, reserved.reservation)!;
  assert.throws(() => consumePrerequisitePermitV2(permit, { caseBinding: second, reservation: reserved.reservation }), /does not bind/);
  assert.throws(() => consumePrerequisitePermitV2(permit, { caseBinding: first, reservation: { ...reserved.reservation, callId: 'call.stale' } }), /does not bind/);
  consumePrerequisitePermitV2(permit, { caseBinding: first, reservation: reserved.reservation });
  assert.throws(() => consumePrerequisitePermitV2(permit, { caseBinding: first, reservation: reserved.reservation }), /unspent/);
});

test('v2 refuses a symlinked evidence destination before publication', async () => {
  const f = await fixture(); const directory = await mkdtemp(join(tmpdir(), 'aa-v2-evidence-')); const linkPath = `${directory}-link`;
  try { await symlink(directory, linkPath); await assert.rejects(createFinalEvidenceDestinationV2({ directory: linkPath, binding: f.binding }), /must not be a symlink/); }
  finally { await rm(linkPath, { force: true }); await rm(directory, { recursive: true, force: true }); }
});

test('v2 refuses a destination replaced after its capability was issued', async () => {
  const f = await fixture(); const controller = controllerFor({ ...f, available: false });
  await assert.rejects(controller.run(runInput(f.binding))); controller.finalize(); const evidence = createFinalEvidenceV2(controller);
  const directory = await mkdtemp(join(tmpdir(), 'aa-v2-evidence-')); const replacement = await mkdtemp(join(tmpdir(), 'aa-v2-replacement-'));
  try { const destination = await createFinalEvidenceDestinationV2({ directory, binding: f.binding }); await rm(directory, { recursive: true }); await symlink(replacement, directory); await assert.rejects(persistFinalEvidenceV2({ destination, evidence }), /identity changed/); }
  finally { await rm(directory, { force: true }); await rm(replacement, { recursive: true, force: true }); }
});

test('v2 rejects re-sealed authority substitution and forged unreserved transport outcomes', async () => {
  const f = await fixture(); const controller = controllerFor({ ...f, available: false });
  await assert.rejects(controller.run(runInput(f.binding))); controller.finalize();
  const evidence = validateFinalEvidenceV2(createFinalEvidenceV2(controller));
  const expectation = { identity: evidence.identity, sourceRevision: evidence.sourceRevision, globalCallCap: evidence.globalCallCap, providerCalls: evidence.providerCalls.map(({ providerId, callCap }) => ({ providerId, callCap })), orderedCases: evidence.orderedCases, caseGroups: f.binding.cases.map((item) => ({ caseId: item.authority.scenario.caseId, groupId: item.groupId })) };
  const withDigest = (input: Record<string, unknown>) => { const { contentDigest: _ignored, ...body } = input; return { ...body, contentDigest: contentDigest('live-conformance-evidence.v3', body as never) }; };
  const substituted = withDigest({ ...evidence, identity: { ...evidence.identity, planDigest: contentDigest('forged-plan', {}) } });
  assert.throws(() => validateFinalEvidenceV2(substituted, expectation), /independently supplied/);
  const relabelledStatus = withDigest({ ...evidence, status: 'cancelled' });
  assert.throws(() => validateFinalEvidenceV2(relabelledStatus), /status and lifecycle origin/);
  const swappedGroup = withDigest({ ...evidence, rows: evidence.rows.map((row) => ({ ...row, groupId: 'forged.group' })) });
  assert.throws(() => validateFinalEvidenceV2(swappedGroup, expectation), /authorized case ownership/);
  const forgedSuccess = withDigest({ ...evidence, rows: evidence.rows.map((row) => row.phase === 'terminal' ? { ...row, reason: 'case-passed', transport: 'http-2xx', executor: 'completed' } : row) });
  assert.throws(() => validateFinalEvidenceV2(forgedSuccess), /successful native attempt|pre-transport terminal/);
  const first = evidence.orderedCases[0]!.scenario;
  const forgedTerminal = withDigest({ ...evidence, rows: [...evidence.rows, { caseId: first.caseId, providerId: first.route.providerId, deploymentId: first.route.deploymentId, groupId: 'forged.group', phase: 'terminal', reason: 'network', executor: 'not-run' }] });
  assert.throws(() => validateFinalEvidenceV2(forgedTerminal), /pre-transport/);
});

test('v2 makes in-flight cancellation win over a late successful response', async () => {
  const f = await fixture(); const caller = new AbortController(); let resolveResponse!: (value: Response) => void;
  const controller = controllerFor({ ...f,
    dispatch: async () => new Promise<Response>((resolve) => { resolveResponse = resolve; }),
    execute: async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); JSON.parse(await (await nativeTransport()).text()); return 'passed'; },
  });
  const running = controller.run(runInput(f.binding, caller.signal));
  await new Promise((resolve) => setImmediate(resolve)); caller.abort(); resolveResponse(new Response('{"ok":true}', { status: 200 }));
  await assert.rejects(running, /cancelled/); controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.ok(evidence.rows.some((item) => item.reason === 'cancelled' && item.phase === 'terminal'));
  assert.equal(evidence.settledCalls, 1);
});

test('v2 forbids a different case while a native invocation remains pending', async () => {
  const f = await fixture(); let resolveResponse!: (value: Response) => void;
  const controller = controllerFor({ ...f, dispatch: async () => new Promise<Response>((resolve) => { resolveResponse = resolve; }) });
  const running = controller.run(runInput(f.binding)); await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(controller.run({ ...runInput(f.binding), caseId: f.binding.cases[1]!.authority.scenario.caseId }), /another call is active/);
  resolveResponse(new Response('{"ok":true}', { status: 200 })); await running;
});

test('v2 refuses idle out-of-order cases and skipped call numbers before reservation', async () => {
  const f = await fixture(); const controller = controllerFor(f);
  await assert.rejects(controller.run({ ...runInput(f.binding), caseId: f.binding.cases[1]!.authority.scenario.caseId }), /next authorized case/);
  await assert.rejects(controller.run({ ...runInput(f.binding), callNumber: 2 }), /next authorized case/);
  await controller.run(runInput(f.binding));
  await assert.rejects(controller.run({ ...runInput(f.binding), callNumber: 3 }), /next authorized case/);
});

test('v2 retains an unawaited native invocation when the executor rejects', async () => {
  const f = await fixture(); let resolveResponse!: (value: Response) => void;
  const controller = controllerFor({ ...f, dispatch: async () => new Promise<Response>((resolve) => { resolveResponse = resolve; }), execute: async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); void nativeTransport(); throw new Error('executor abandoned native promise'); } });
  const running = controller.run(runInput(f.binding)); await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => controller.finalize(), /attempt remains unsettled/);
  resolveResponse(new Response('{"ok":true}', { status: 200 }));
  await assert.rejects(running, /executor-rejected/); controller.finalize();
});

test('v2 records closed transport classes and terminal reasons from actual transport', async () => {
  for (const [name, dispatch, expected, expectedStatusClass] of [
    ['http-3xx', async () => new Response('', { status: 302 }), 'http-non2xx', '3xx'],
    ['http-4xx', async () => new Response('', { status: 429 }), 'http-non2xx', '4xx'],
    ['http-5xx', async () => new Response('', { status: 503 }), 'http-non2xx', '5xx'],
    ['network', async () => { throw new Error('opaque network failure'); }, 'network', undefined],
    ['malformed', async () => new Response('{', { status: 200 }), 'response-malformed', '2xx'],
    ['timeout', async (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('late abort')), { once: true })), 'timeout', undefined],
  ] as const) {
    const f = await fixture();
    const controller = controllerFor({ ...f, dispatch: async (signal) => dispatch(signal), execute: async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); const response = await nativeTransport(); if (!response.ok) return 'passed'; const body = await response.text(); try { JSON.parse(body); } catch { throw new ResponseMalformedV2(); } return 'passed'; } });
    await assert.rejects(controller.run({ ...runInput(f.binding), ...(name === 'timeout' ? { timeoutMs: 1 } : {}) }), new RegExp(expected), name);
    controller.finalize(); const evidence = createFinalEvidenceV2(controller);
    assert.ok(evidence.rows.some((item) => item.reason === expected), name);
    assert.ok(evidence.rows.some((item) => item.phase === 'settled' && item.statusClass === expectedStatusClass), name);
  }
});

test('v2 rejects re-sealed case-group swaps and premature stop-first rows', async () => {
  const f = await fixture(); const controller = controllerFor(f);
  for (const item of f.binding.cases) for (let callNumber = 1; callNumber <= item.authority.scenario.minCalls; callNumber += 1) await controller.run({ ...runInput(f.binding), caseId: item.authority.scenario.caseId, callNumber });
  controller.finalize(); const evidence = createFinalEvidenceV2(controller);
  const firstCase = f.binding.cases[0]!.authority.scenario.caseId; const secondCase = f.binding.cases[1]!.authority.scenario.caseId;
  const firstRows = evidence.rows.filter((row) => row.caseId === firstCase); const secondRows = evidence.rows.filter((row) => row.caseId === secondCase); const rest = evidence.rows.filter((row) => row.caseId !== firstCase && row.caseId !== secondCase);
  const withDigest = (input: Record<string, unknown>) => { const { contentDigest: _ignored, ...body } = input; return { ...body, contentDigest: contentDigest('live-conformance-evidence.v3', body as never) }; };
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: [...secondRows, ...firstRows, ...rest] })), /unordered.*reservation row/);
  const first = evidence.orderedCases[0]!.scenario;
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: [{ caseId: first.caseId, providerId: first.route.providerId, deploymentId: first.route.deploymentId, groupId: f.binding.cases[0]!.groupId, phase: 'terminal', reason: 'not-run-stop-first', executor: 'not-run' }, ...evidence.rows] })), /stop-first terminal requires/);
  const lastTerminal = evidence.rows.findLastIndex((row) => row.phase === 'terminal' && row.reason === 'case-passed'); const mismatchedRows = evidence.rows.map((row, index) => index === lastTerminal ? { ...row, reason: 'network' } : row);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: mismatchedRows, status: 'blocked', reason: 'network' })), /network terminal requires/);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: [], reservedCalls: 0, attemptedCalls: 0, settledCalls: 0, reservedByCase: evidence.reservedByCase.map((item) => ({ ...item, reservedCalls: 0, attemptedCalls: 0, settledCalls: 0 })), providerCalls: evidence.providerCalls.map((item) => ({ ...item, reservedCalls: 0, attemptedCalls: 0, settledCalls: 0 })), status: 'blocked', reason: 'not-run-stop-first' })), /does not close every authorized case/);
});

test('v2 replay rejects hostile row fields, phase gaps, ordinals, counters, and report origins', async () => {
  const f = await fixture(); const controller = controllerFor(f);
  for (const item of f.binding.cases) for (let callNumber = 1; callNumber <= item.authority.scenario.minCalls; callNumber += 1) await controller.run({ ...runInput(f.binding), caseId: item.authority.scenario.caseId, callNumber });
  controller.finalize(); const evidence = createFinalEvidenceV2(controller);
  const withDigest = (input: Record<string, unknown>) => { const { contentDigest: _ignored, ...body } = input; return { ...body, contentDigest: contentDigest('live-conformance-evidence.v3', body as never) }; };
  const firstReservation = evidence.rows.findIndex((row) => row.phase === 'reserved');
  const firstSettled = evidence.rows.findIndex((row) => row.phase === 'settled');
  const firstTerminal = evidence.rows.findIndex((row) => row.phase === 'terminal');
  assert.throws(() => validateFinalEvidenceV2({ ...evidence, extra: true }), /Unrecognized key/);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: evidence.rows.map((row, index) => index === firstReservation ? { ...row, statusClass: '2xx' } : row) })), /reservation row/);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: evidence.rows.map((row, index) => index === firstSettled ? { ...row, statusClass: '3xx' } : row) })), /settled transport/);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: evidence.rows.filter((_row, index) => index !== firstSettled) })), /attempted native invocation|terminal outcome|invalid terminal row/);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: evidence.rows.map((row, index) => index === firstReservation ? { ...row, globalCallNumber: 99 } : row) })), /reservation row/);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, rows: [...evidence.rows, evidence.rows[firstTerminal]!] })), /does not close every authorized case|unreserved terminal|invalid terminal row/);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, reservedCalls: evidence.reservedCalls + 1 })), /aggregate/);
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, status: 'failed', reason: 'network' })), /status and lifecycle origin/);
});

test('v2 rejects every independently supplied authority substitution after resealing', async () => {
  const f = await fixture(); const controller = controllerFor({ ...f, available: false });
  await assert.rejects(controller.run(runInput(f.binding))); controller.finalize(); const evidence = createFinalEvidenceV2(controller);
  const expected = { identity: evidence.identity, sourceRevision: evidence.sourceRevision, globalCallCap: evidence.globalCallCap, providerCalls: evidence.providerCalls.map(({ providerId, callCap }) => ({ providerId, callCap })), orderedCases: evidence.orderedCases, caseGroups: f.binding.cases.map((item) => ({ caseId: item.authority.scenario.caseId, groupId: item.groupId })) };
  const withDigest = (input: Record<string, unknown>) => { const { contentDigest: _ignored, ...body } = input; return { ...body, contentDigest: contentDigest('live-conformance-evidence.v3', body as never) }; };
  for (const key of Object.keys(evidence.identity) as (keyof typeof evidence.identity)[]) {
    const forged = ['authorizationId', 'runId', 'evidenceId', 'evidenceDestinationId', 'budgetId'].includes(key) ? `${evidence.identity[key]}.forged` : contentDigest(`forged-${key}`, {});
    assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, identity: { ...evidence.identity, [key]: forged } }), expected), /independently supplied|reservation numbering/);
  }
  assert.throws(() => validateFinalEvidenceV2(withDigest({ ...evidence, sourceRevision: { ...evidence.sourceRevision, commitOid: `${evidence.sourceRevision.commitOid.slice(0, -1)}${evidence.sourceRevision.commitOid.endsWith('0') ? '1' : '0'}` } }), expected), /independently supplied/);
});

test('v2 exercises the authorized 2/3 continuation ceiling without a second native authority', async () => {
  const f = await fixture(); const target = f.binding.cases.find((item) => item.authority.scenario.minCalls === 2 && item.authority.scenario.maxCalls === 3);
  assert.ok(target !== undefined);
  const controller = controllerFor({ ...f, toolSelectionCall: 2, execute: async ({ caseId, callNumber, resolvePrerequisite, nativeTransport }) => {
    resolvePrerequisite(); await (await nativeTransport()).text();
    const authority = f.binding.cases.find((item) => item.authority.scenario.caseId === caseId)!.authority.scenario;
    return caseId === target!.authority.scenario.caseId ? (callNumber < 3 ? 'continue' : 'passed') : (callNumber < authority.minCalls ? 'continue' : 'passed');
  } });
  for (const item of f.binding.cases) {
    const calls = item.authority.scenario.caseId === target!.authority.scenario.caseId ? 3 : item.authority.scenario.minCalls;
    for (let callNumber = 1; callNumber <= calls; callNumber += 1) await controller.run({ ...runInput(f.binding), caseId: item.authority.scenario.caseId, callNumber });
  }
  controller.finalize(); const evidence = createFinalEvidenceV2(controller);
  const rows = evidence.rows.filter((row) => row.caseId === target!.authority.scenario.caseId);
  assert.deepEqual(['reserved', 'attempted', 'settled'].map((phase) => rows.filter((row) => row.phase === phase).length), [3, 3, 3]);
  assert.equal(rows.filter((row) => row.reason === 'continued').length, 2);
  assert.equal(rows.filter((row) => row.reason === 'case-passed').length, 1);
});

test('v2 closes budget exhaustion and emits stop-first final evidence', async () => {
  const f = await fixture(); const controller = controllerFor({ ...f, execute: async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); await (await nativeTransport()).text(); return 'continue'; } }); const first = f.binding.cases[0]!;
  for (let callNumber = 1; callNumber < first.authority.scenario.maxCalls; callNumber += 1) await controller.run({ ...runInput(f.binding), callNumber });
  await assert.rejects(controller.run({ ...runInput(f.binding), callNumber: first.authority.scenario.maxCalls }), /max-calls-without-pass/);
  controller.finalize(); const evidence = createFinalEvidenceV2(controller);
  assert.ok(evidence.rows.some((item) => item.reason === 'max-calls-without-pass'));
  assert.ok(evidence.rows.some((item) => item.reason === 'not-run-stop-first'));
});

test('ordinary adaptive observations remain provisional and every failure remains persistable', async () => {
  for (const failure of ['missing', 'wrong-phase', 'throw-after-replay', 'cancel-after-replay'] as const) {
    const f = fixture();
    const targetIndex = f.binding.cases.findIndex(item => item.authority.scenario.caseId === 'anthropic-adaptive-reasoning-signed-tool-continuation');
    const target = f.binding.cases[targetIndex]!;
    const abort = new AbortController();
    const controller = controllerFor({ ...f, automaticCoverage: false, execute: async ({ caseId, callNumber, resolvePrerequisite, nativeTransport, observeAdaptiveCoverage }) => {
      resolvePrerequisite(); await nativeTransport();
      const item = f.binding.cases.find(item => item.authority.scenario.caseId === caseId)!;
      if (caseId !== target.authority.scenario.caseId) {
        if (adaptiveCoverageCaseV2(item.authority, item.groupId) === 'buffered') observeAdaptiveCoverage?.({ phase: 'buffered', reasoningPresent: false, toolSelected: false, signedState: 'not-observed', signedReplay: 'not-observed' });
        return callNumber < item.authority.scenario.minCalls ? 'continue' : 'passed';
      }
      if (failure === 'missing') return 'continue';
      const phase = failure === 'wrong-phase' || callNumber === 2 ? 'replay' : 'selection';
      observeAdaptiveCoverage?.({ phase, reasoningPresent: true, toolSelected: true, signedState: 'observed', signedReplay: phase === 'replay' ? 'observed' : 'not-observed' });
      if (callNumber === 2) { if (failure === 'cancel-after-replay') abort.abort(); else throw new Error('synthetic failure after observation'); }
      return callNumber === 1 ? 'continue' : 'passed';
    } });
    for (const prior of f.binding.cases.slice(0, targetIndex)) for (let callNumber = 1; callNumber <= prior.authority.scenario.minCalls; callNumber += 1) await controller.run({ ...runInput(f.binding), caseId: prior.authority.scenario.caseId, callNumber });
    const afterReplay = failure.endsWith('after-replay');
    if (afterReplay) assert.equal(await controller.run({ ...runInput(f.binding), caseId: target.authority.scenario.caseId, callNumber: 1 }), 'continue');
    await assert.rejects(controller.run({ ...runInput(f.binding, abort.signal), caseId: target.authority.scenario.caseId, callNumber: afterReplay ? 2 : 1 }), /executor-rejected|cancelled/);
    controller.finalize();
    const evidence = validateFinalEvidenceV2(createFinalEvidenceV2(controller));
    assert.equal(evidence.status, failure === 'cancel-after-replay' ? 'cancelled' : 'failed');
    const coverage = evidence.adaptiveCoverage?.filter(item => item.caseId === target.authority.scenario.caseId) ?? [];
    assert.equal(coverage.length, afterReplay ? 1 : 0);
    assert.ok(coverage.every(item => item.observation.phase === 'selection' && item.observation.signedReplay === 'not-observed'));
    const failedReservation = evidence.rows.filter(row => row.caseId === target.authority.scenario.caseId && row.phase === 'reserved').at(-1)!;
    const { contentDigest: _digest, ...body } = evidence;
    const forged = { ...body, adaptiveCoverage: [...(body.adaptiveCoverage ?? []), { caseId: target.authority.scenario.caseId, callId: failedReservation.callId!, observation: { phase: 'selection', reasoningPresent: true, toolSelected: true, signedState: 'observed', signedReplay: 'not-observed' } }] };
    assert.throws(() => validateFinalEvidenceV2({ ...forged, contentDigest: contentDigest('live-conformance-evidence.v3', forged as never) }), /exact ordinary settled case\/call/);
  }
});


test('v3 retains billable usage on executor rejection and rejects rewritten accounting', async () => {
  const f = fixture();
  const controller = controllerFor({ ...f,
    dispatch: async () => Response.json({ usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } } }),
    execute: async ({ resolvePrerequisite, nativeTransport }) => { resolvePrerequisite(); await (await nativeTransport()).json(); throw new Error('semantic conformance failure'); },
  });
  await assert.rejects(controller.run(runInput(f.binding)), /executor-rejected/);
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual([evidence.attemptedCalls, evidence.settledCalls, evidence.accounting.calls.length], [1, 1, 1]);
  assert.equal(evidence.accounting.calls[0]!.usage.status, 'complete');
  assert.equal(evidence.accounting.total.estimatedTotalNanoUsd, 4000);
  assert.equal(evidence.accounting.total.actualBilledTotalNanoUsd, null);
  const directory = await mkdtemp(join(tmpdir(), 'aa-accounting-failure-'));
  try {
    const destination = await createFinalEvidenceDestinationV2({ directory, binding: f.binding });
    await persistFinalEvidenceV2({ destination, evidence });
  } finally { await rm(directory, { recursive: true, force: true }); }
  const reseal = (value: unknown) => {
    const body = JSON.parse(JSON.stringify(value)); delete body.contentDigest;
    return { ...body, contentDigest: contentDigest('live-conformance-evidence.v3', body) };
  };
  const first = evidence.accounting.calls[0]!;
  const { accounting: omittedAccounting, ...withoutAccounting } = evidence;
  assert.equal(omittedAccounting.calls.length, 1);
  for (const body of [
    withoutAccounting,
    { ...evidence, accounting: { ...evidence.accounting, calls: [] } },
    { ...evidence, accounting: { ...evidence.accounting, calls: [first, first] } },
    { ...evidence, accounting: { ...evidence.accounting, calls: [{ ...first, estimate: { ...first.estimate, amountNanoUsd: 4001 } }] } },
    { ...evidence, accounting: { ...evidence.accounting, total: { ...evidence.accounting.total, subtotalNanoUsd: 4001 } } },
    { ...evidence, accounting: { ...evidence.accounting, calls: [{ ...first, usage: { ...first.usage, billingTier: 'unsupported' } }] } },
    { ...evidence, schemaVersion: 'live-conformance-evidence.v2' },
  ]) assert.throws(() => validateFinalEvidenceV2(reseal(body)));
  const noResponse = controllerFor({ ...fixture(), dispatch: async () => { throw new Error('network failure'); } });
  await assert.rejects(noResponse.run(runInput(f.binding)), /network/);
  noResponse.finalize();
  const network = JSON.parse(JSON.stringify(createFinalEvidenceV2(noResponse)));
  network.accounting = evidence.accounting;
  assert.throws(() => validateFinalEvidenceV2(reseal(network)), /contradicts native transport/);
});
