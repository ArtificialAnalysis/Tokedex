import { admitCompiledAuthorityV2 } from './compiled-authority-v2.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentDigest} from '@tokedex/provider-configuration';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { createCallBudget } from '../framework/call-budget.js';
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createPostSdkRunBindingV2, createPostSdkV2Authorization } from './binding-v2.js';
import { createPostSdkCurrentConfigManifestV2 } from './manifest-v2.js';
import { createPrerequisitePortV2 } from './ports-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';
import { createControlledClientHttpPortsV2, type ClientHttpDeliveryV2 } from './controlled-client-http-v2.js';
import { nativeResponseForGatewayCellV2 } from './gateway-cell-fixtures-v2.js';

const { readClientPins } = await import(new URL('../../../../integration/endpoint/clients/pins.ts', import.meta.url).href);
const { codex } = await readClientPins();
const { startControlledCompiledClientTarget } = await import(new URL('../../../../integration/endpoint/targets/compiled-client.ts', import.meta.url).href);
const { startReviewedControlledClientTarget } = await import(new URL('../../../../integration/endpoint/clients/compiled-client-review-oracle.ts', import.meta.url).href);
const { SYNTHETIC_REVIEW_DIFF, SYNTHETIC_IMAGE_ONLY_MARKER, runCompiledClientThreeTurns } = await import(new URL('../../../../integration/endpoint/clients/compiled-client-driver.ts', import.meta.url).href);

// Share only immutable inputs; HTTP targets, authorization, budgets and listeners remain per fixture.
const compiled = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
const fixturePlans = new Map<number, ReturnType<typeof planScenarios>>();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => { resolve = yes; });
  return { promise, resolve };
}

async function fixture(options: { reviewedStart?: Record<string, unknown>; maxCalls?: number; beforeGateway?: (fetchImpl: typeof fetch, number: number) => void; rawFetch?: typeof fetch; validateClientTurn?: (value: { turn: number }) => void } = {}) {
  const groupId = 'openai-gpt-5-6-luna-responses';
  const maxCalls = options.maxCalls ?? 4;
  let plan = fixturePlans.get(maxCalls);
  if (plan === undefined) {
    plan = planScenarios(createPostSdkCurrentConfigManifestV2({ compiled, reviewId: 'review.client-http.test',
      implementationClosureDigest: contentDigest('test', { closure: 'client-http' }),
      caseId: 'post-sdk.client-http.test', groupId, minCalls: 3, maxCalls,
      behaviorContractIds: ['behavior.responses.history.v1'] }), compiled);
    fixturePlans.set(maxCalls, plan);
  }
  const authorization = authorizationForPlan(plan);
  const budget = createCallBudget({ budgetId: 'budget.client-http.test', authorization });
  const v2Authorization = createPostSdkV2Authorization({ plan, authorization, compiled,
    selections: [{ caseId: plan.orderedCases[0]!.scenario.caseId, groupId }] });
  const binding = createPostSdkRunBindingV2({ plan, authorization, budget, compiled, v2Authorization,
    cases: plan.orderedCases.map((authority) => ({ authority, groupId, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId })) });
  const caseBinding = binding.cases[0]!;
  const portBinding = Object.freeze({ implementationId: caseBinding.authority.scenario.route.trustedImplementationId,
    revision: caseBinding.authority.executorContractRevision, implementationClosureDigest: caseBinding.authority.implementationClosureDigest,
    compiledConfigurationDigest: compiled.contentDigest, compiledConfigurationRevision: compiled.revision,
    groupId, groupAuthorityDigest: caseBinding.groupAuthorityDigest! });
  let nativeCalls = 0;
  let credentialReads = 0;
  let publicCalls = 0;
  let ports!: ReturnType<typeof createControlledClientHttpPortsV2>;
  let controller!: ReturnType<typeof createRunControllerV2>;
  const submissions: Promise<void>[] = [];
  const nativeObservations: { targetId: string }[] = [];
  const target = await (options.reviewedStart === undefined ? startControlledCompiledClientTarget : startReviewedControlledClientTarget)({ ...options.reviewedStart, commitSha: 'c'.repeat(40), routeId: 'codex-native', client: 'codex', nativeObservations, validateClientTurn: options.validateClientTurn ?? (() => undefined),
    createControl: ({ signal, createGatewayHandler, observeNativeRequest, wrapNativeResponse }: { observeNativeRequest?: (request: Request) => Promise<void>; wrapNativeResponse?: (response: Response) => Response; signal: AbortSignal; createGatewayHandler: (fetchImpl: typeof fetch) => (request: Request) => Promise<Response> | Response }) => {
      ports = createControlledClientHttpPortsV2({ compiled, caseBinding, binding: portBinding,
        signal, timeoutMs: 3000,
        validatePublicRequest: ({ request }) => { assert.equal(request.method, 'POST'); assert.equal(new URL(request.url).pathname, '/v1/responses'); },
        assertNativeRequest: async (request) => { assert.equal(request.method, 'POST'); assert.equal(request.url, 'https://api.openai.com/v1/responses'); if (observeNativeRequest === undefined) nativeObservations.push({ targetId: 'openai.responses' }); else await observeNativeRequest(request); },
        rawFetch: async (request, init) => {
          nativeCalls++;
          const response = options.rawFetch === undefined ? nativeResponseForGatewayCellV2({ model: 'gpt-5.6-luna', providerDialectId: 'openai.responses', stream: false }) : await options.rawFetch(request, init);
          return wrapNativeResponse === undefined ? response : wrapNativeResponse(response);
        },
        createGatewayHandler: (fetchImpl) => {
          const handler = createGatewayHandler(fetchImpl);
          return (request) => { options.beforeGateway?.(fetchImpl, ++publicCalls); return handler(request); };
        },
      });
      controller = createRunControllerV2({ binding,
        prerequisites: [createPrerequisitePortV2({ binding: portBinding, acquire: () => { credentialReads++; return true; } })],
        transport: [ports.transport], executors: [ports.executor] });
      ports.attachController(controller);
      return { ...ports, get completed() { return ports.completed; },
        submit: (delivery: ClientHttpDeliveryV2) => { const submitted = ports.submit(delivery); submissions.push(submitted); return submitted; },
      };
    },
  });
  return { ports, controller, target, binding,
    counts: () => [credentialReads, nativeCalls],
    drain: () => Promise.allSettled(submissions),
    post: (signal?: AbortSignal, body?: unknown) => fetch(`${target.baseUrl}/v1/responses?preserve=exact%2Bquery`, { method: 'POST', ...(signal === undefined ? {} : { signal }),
      headers: { authorization: `Bearer ${target.bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body ?? { model: 'openai/gpt-5.6-luna', input: 'synthetic HTTP lifecycle', stream: false }) }),
    close: () => target.stop(),
  };
}

test('existing CLI loop waits for controller oracles with a variable request count', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-client-controller-loop-'));
  let starts = 0;
  let oracles = 0;
  const f = await fixture({ maxCalls: 7, validateClientTurn: ({ turn }) => {
    assert.equal(turn, oracles + 1);
    assert.equal(starts, turn);
    oracles++;
  } });
  try {
    const receipt = await runCompiledClientThreeTurns({ client: 'codex', command: 'synthetic-process-only', temporaryRoot: root,
      resolveCommit: async () => 'c'.repeat(40), start: async () => f.target,
      run: async (_command: string, args: string[]) => {
        if (args.includes('--version')) return { output: `codex-cli ${codex.version}` };
        starts++;
        assert.equal(oracles, starts - 1);
        for (let request = 0; request < (starts === 1 ? 3 : 2); request++) {
          const response = await f.post();
          assert.equal(response.status, 200);
          await response.text();
        }
        return { output: '{"type":"thread.started","thread_id":"synthetic-session"}\n{"type":"item.completed","item":{"type":"agent_message","text":"Non-canned controller test output"}}\n{"type":"turn.completed"}\n' };
      },
    });
    assert.equal(receipt.scope, 'controller-owned-client-review');
    assert.equal(receipt.turns, 3);
    assert.equal(oracles, 3);
    f.controller.finalize();
    const evidence = createFinalEvidenceV2(f.controller);
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [7, 7, 7]);
    assert.deepEqual(f.counts(), [7, 7]);
  } finally { await f.close(); await rm(root, { recursive: true, force: true }); }
});

test('reviewed HTTP target enforces concrete semantics and format failure through the existing CLI loop', async () => {
  for (const invalid of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), 'aa-client-reviewed-http-'));
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    let starts = 0;
    let imageData = '';
    let diffPath = '';
    let previousResponseId = '';
    let nativeResponses = 0;
    try {
      const run = runCompiledClientThreeTurns({ client: 'codex', command: 'synthetic-process-only', temporaryRoot: root,
        resolveCommit: async () => 'c'.repeat(40),
        start: async (_kind: string, options: Record<string, unknown>) => {
          imageData = (await readFile(options.fixtureImagePath as string)).toString('base64');
          diffPath = options.fixtureDiffPath as string;
          f = await fixture({ reviewedStart: options, maxCalls: 4, validateClientTurn: () => undefined,
            rawFetch: async () => {
              const response = await nativeResponseForGatewayCellV2({ model: 'gpt-5.6-luna', providerDialectId: 'openai.responses', stream: false }).json();
              response.id = `resp-reviewed-${++nativeResponses}`;
              if (nativeResponses === 1) response.output = [{ type: 'custom_tool_call', id: 'ctc-reviewed', call_id: 'synthetic-exec', namespace: 'functions', name: 'exec', input: `cat ${diffPath}`, status: 'completed' }];
              return Response.json(response);
            } });
          return f.target;
        },
        run: async (_command: string, args: string[]) => {
          if (args.includes('--version')) return { output: `codex-cli ${codex.version}` };
          starts++;
          const body = { model: 'openai/gpt-5.6-luna', stream: false, ...(starts > 1 ? { previous_response_id: previousResponseId } : {}),
            input: starts > 1 ? [{ role: 'user', content: `COMPILED_REVIEW_TURN_${starts}` }] : [
              { role: 'user', content: [{ type: 'input_text', text: 'COMPILED_REVIEW_TURN_1' }, { type: 'input_image', image_url: `data:image/png;base64,${imageData}` }] },
              { type: 'custom_tool_call', namespace: 'functions', name: 'exec', call_id: 'synthetic-exec', input: `cat ${diffPath}` },
              { type: 'custom_tool_call_output', call_id: 'synthetic-exec', output: SYNTHETIC_REVIEW_DIFF },
            ] };
          if (starts === 1) {
            const first = await f!.post(undefined, { ...body, input: [body.input[0]] });
            assert.equal(first.status, 200);
            await first.text();
          }
          const response = await f!.post(undefined, body);
          assert.equal(response.status, 200, `turn ${starts}: ${response.ok ? "" : await response.text()}`);
          previousResponseId = (await response.json()).id;
          const report = invalid ? 'not a review report' : JSON.stringify({ boundary: { input: 10, before: false, after: true, expected: false }, imageMarker: SYNTHETIC_IMAGE_ONLY_MARKER,
            ...(starts === 2 ? { test: { input: 10, expected: false } } : {}) });
          return { output: [ { type: 'thread.started', thread_id: 'synthetic-session' },
            ...(starts === 1 ? [{ type: 'item.completed', item: { type: 'command_execution', exit_code: 0 } }] : []),
            { type: 'item.completed', item: { type: 'agent_message', text: report } }, { type: 'turn.completed' },
          ].map((value) => JSON.stringify(value)).join('\n') };
        },
      });
      if (invalid) await assert.rejects(run, /client-output-format-invalid/);
      else assert.equal((await run).turns, 3);
      assert.equal(starts, invalid ? 1 : 3);
      f!.controller.finalize();
      const evidence = createFinalEvidenceV2(f!.controller);
      assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], invalid ? [2, 2, 2] : [4, 4, 4]);
      assert.equal(evidence.rows.some((row) => row.reason === 'case-passed'), !invalid);
    } finally { await f?.close(); await rm(root, { recursive: true, force: true }); }
  }
});

test('Claude startup HEAD bypasses the controlled controller, then an authenticated inference admits normally', async () => {
  const f = await fixture();
  try {
    const startup = await fetch(`${f.target.baseUrl}/api/hello`, { method: 'HEAD' });
    assert.equal(startup.status, 200);
    assert.equal(await startup.text(), '');
    assert.deepEqual(f.counts(), [0, 0]);
    assert.equal(f.binding.budget.reservedCalls, 0);

    const inference = await f.post();
    assert.equal(inference.status, 200);
    await inference.text();
    await f.ports.finishTurn(1, () => undefined);
    assert.deepEqual(f.counts(), [1, 1]);
    assert.equal(f.binding.budget.reservedCalls, 1);
  } finally { await f.close(); }
});

test('HTTP disconnect cancels the active native invocation and cannot pass', async () => {
  const started = deferred();
  const cancelled = deferred();
  const f = await fixture({ rawFetch: async (_request, init) => {
    started.resolve();
    return new Promise<Response>((_resolve, reject) => {
      const stop = () => { cancelled.resolve(); reject(new Error('synthetic cancellation')); };
      init!.signal!.addEventListener('abort', stop, { once: true });
      if (init!.signal!.aborted) stop();
    });
  } });
  const client = new AbortController();
  try {
    const rejected = assert.rejects(f.post(client.signal));
    await started.promise;
    client.abort();
    await rejected;
    await cancelled.promise;
    await f.drain();
    assert.equal(f.ports.completed, false);
    assert.deepEqual(f.counts(), [1, 1]);
    f.controller.finalize();
    assert.equal(createFinalEvidenceV2(f.controller).rows.some((row) => row.reason === 'case-passed'), false);
  } finally { client.abort(); await f.close(); }
});

test('old asynchronous gateway scope cannot borrow the next HTTP invocation', async () => {
  const releaseOld = deferred();
  const secondStarted = deferred();
  let late: Promise<unknown> | undefined;
  const f = await fixture({ beforeGateway: (fetchImpl, number) => {
    if (number === 1) late = releaseOld.promise.then(() => fetchImpl('https://api.openai.com/v1/responses'));
    if (number === 2) secondStarted.resolve();
  } });
  try {
    await (await f.post()).text();
    await f.ports.finishTurn(1, () => undefined);
    const second = f.post();
    await secondStarted.promise;
    const rejected = assert.rejects(late!, /outside its active invocation/);
    releaseOld.resolve();
    await rejected;
    assert.equal((await second).status, 200);
    await f.ports.finishTurn(2, () => undefined);
    await (await f.post()).text();
    await f.ports.finishTurn(3, () => undefined);
    assert.deepEqual(f.counts(), [3, 3]);
  } finally { releaseOld.resolve(); await f.close(); }
});

test('HTTP request beyond the reviewed cap has no credential or native fetch', async () => {
  const f = await fixture({ maxCalls: 3 });
  try {
    for (let turn = 1; turn <= 2; turn++) {
      await (await f.post()).text();
      await f.ports.finishTurn(turn, () => undefined);
    }
    await (await f.post()).text();
    const beyond = await f.post();
    assert.equal(beyond.status, 502);
    assert.deepEqual(f.counts(), [3, 3]);
    assert.equal(f.ports.completed, false);
    f.controller.finalize();
    assert.ok(createFinalEvidenceV2(f.controller).rows.some((row) => row.reason === 'max-calls-without-pass'));
  } finally { await f.close(); }
});

test('HTTP target stop drains and terminalizes idle runs without inventing reservations', async () => {
  for (const calls of [0, 1]) {
    const f = await fixture();
    try {
      if (calls === 1) { await (await f.post()).text(); await f.ports.finishTurn(1, () => undefined); }
      await f.close(); await f.ports.stop();
      f.controller.finalize();
      const evidence = createFinalEvidenceV2(f.controller);
      assert.equal(evidence.status, 'cancelled');
      assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [calls, calls, calls]);
      assert.equal(evidence.rows.some(row => row.reason === 'case-passed'), false);
    } finally { await f.close(); }
  }
});

test('concurrent target stops share active cancellation drain before controller finalization', async () => {
  const started = deferred();
  const f = await fixture({ rawFetch: async (_request, init) => {
    started.resolve();
    return new Promise<Response>((_resolve, reject) => {
      const cancel = () => reject(new Error('synthetic cancelled fetch'));
      init!.signal!.addEventListener('abort', cancel, { once: true });
      if (init!.signal!.aborted) cancel();
    });
  } });
  try {
    const request = f.post().then(response => response.text(), () => undefined);
    await started.promise;
    const first = f.target.stop(); const repeated = f.target.stop();
    assert.equal(first, repeated);
    await repeated; await request;
    f.controller.finalize();
    const evidence = createFinalEvidenceV2(f.controller);
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
    assert.equal(evidence.status, 'cancelled');
  } finally { await f.close(); }
});
