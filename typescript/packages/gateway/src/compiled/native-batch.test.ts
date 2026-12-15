import assert from 'node:assert/strict';
import { test } from 'vitest';
import { sealArtifact } from '@tokedex/provider-configuration';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { limitsHarness } from '../limits/limits.fixtures.js';
import type { GatewayLogger, RequestLogEntry } from '../logging/logger.js';
import type { GatewayObservability } from '../observability/observability-recorder.js';
import type { OtelBatchRequestOutcome } from '../observability/otel.js';
import { createCompiledGatewayApp } from './app.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { testCatalogueInstalledAuthority } from './installed-authority.fixtures.js';
import { testProviderEnv } from './test-gateway.fixtures.js';
import { DEFAULT_WORKSPACE_ID } from '../auth/access-types.js';
import { narrowProviderKeyPools } from '../config/provider-key-pools.js';

const MODEL = 'fixture/fixture-openai-chat-none-tools';
const MASTER_KEY = 'fixture-batch-master-key';
const BASE_PATH = '/router';
const installed = testCatalogueInstalledAuthority();
const env = { ...testProviderEnv(installed), TOKEDEX_VERIFIER_ROOT: 'b'.repeat(64) };
const owner = mintVirtualKey(0, env);
const stranger = mintVirtualKey(1, env);
const excluded = mintVirtualKey(2, env);

const body = {
  model: MODEL,
  operation: 'chat.completions',
  items: [{ customId: 'item-one', body: { messages: [{ role: 'user', content: 'Hello' }] } }],
};

function batchApp(fetchImpl: typeof fetch, options: {
  readonly poolEntries?: number;
  readonly model?: string;
  readonly batchStatus?: 'supported' | 'unsupported' | 'unverified';
  readonly maxRequestBytes?: number;
  readonly fireworksAccountId?: string;
  readonly onResolveCredential?: () => void;
  readonly logger?: GatewayLogger;
  readonly observability?: GatewayObservability;
  readonly observabilityEnabled?: boolean;
} = {}) {
  const { model = MODEL, maxRequestBytes, fireworksAccountId, onResolveCredential, logger = () => undefined } = options;
  const catalogue = testCatalogue().compiled;
  const group = catalogue.deploymentGroups.find((entry) => entry.publicModelId === model && entry.clientDialectId === 'openai.chat-completions');
  assert.ok(group);
  const { revision: _revision, contentDigest: _digest, ...compiled } = catalogue;
  const input = sealArtifact('compiled-provider-configuration.v1', {
    ...compiled,
    deployments: compiled.deployments.map((deployment) => deployment.deploymentId === group.deploymentIds[0]
      ? { ...deployment, nativeBatch: { status: options.batchStatus ?? 'supported', sourceUrls: ['https://evidence.invalid/batch'] } }
      : deployment),
  });
  const deps = createCompiledGatewayDepsFromStore({
    state: {
      config: {
        server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, env) },
        virtualKeys: [owner.entry, stranger.entry, { ...excluded.entry, allowedModels: ['fixture-other-model'] }],
      },
    },
    baseEnv: fireworksAccountId === undefined ? env : { ...env, TOKEDEX_FIREWORKS_BATCH_ACCOUNT_ID: fireworksAccountId },
    authority: { ...installed.authority, input },
    installed: installed.authority,
    ...(options.poolEntries === undefined ? {} : { providerKeyPools: narrowProviderKeyPools({
      slots: [{ slot: input.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[0])!.credentialResolverRef.reference,
        entries: Array.from({ length: options.poolEntries }, (_, index) => ({ id: `entry-${index}`, label: 'Synthetic', enabled: true,
          availability: 'global', healthGeneration: 0, secret: { environment: input.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[0])!.credentialResolverRef.reference },
        })),
      }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }],
    }) }),
    fetchImpl,
    logger,
  });
  const { ports } = deps.compiled;
  const { authentication } = ports;
  return createCompiledGatewayApp({
    ...deps,
    compiled: onResolveCredential === undefined ? deps.compiled : {
      ...deps.compiled,
      ports: { ...ports, authentication: {
        ...authentication,
        resolve(...args) {
          onResolveCredential();
          return authentication.resolve(...args);
        },
      } },
    },
    basePath: BASE_PATH,
    ...(options.observability === undefined ? {} : { observability: options.observability }),
    observabilityEnabled: options.observabilityEnabled ?? true,
    traceByDefault: true,
    ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
  }).app;
}

function auth(token = owner.token) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

test('Batch HTTP scopes a single global pool on submit and reopen, refusing multiple keys', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    calls++;
    const request = new Request(input, init);
    assert.equal(request.headers.get('authorization'), 'Bearer fixture-provider-key');
    return Response.json({ id: request.url.endsWith('/files') ? 'input-file' : 'upstream-job', status: 'completed' });
  };
  const created = await batchApp(fetchImpl, { poolEntries: 1 }).request(`${BASE_PATH}/v1/batches`, {
    method: 'POST', headers: auth(), body: JSON.stringify(body),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const { id } = await created.json() as { id: string };
  const path = `${BASE_PATH}/v1/batches/${id}`;
  const reopened = await batchApp(fetchImpl, { poolEntries: 1 }).request(path, { headers: auth() });
  assert.equal(reopened.status, 200, await reopened.text());
  const before = calls;
  const multi = batchApp(fetchImpl, { poolEntries: 2 });
  assert.notEqual((await multi.request(path, { headers: auth() })).status, 200);
  assert.notEqual((await multi.request(`${BASE_PATH}/v1/batches`, { method: 'POST', headers: auth(), body: JSON.stringify(body) })).status, 201);
  assert.equal(calls, before, 'ambiguous submit and reopen never dispatch');
});

test('Batch HTTP pins lifecycle calls across gateway recreation and refuses a different key', async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    calls.push(`${request.method} ${path}`);
    assert.equal(request.headers.get('authorization'), 'Bearer fixture-provider-key');
    switch (`${request.method} ${path}`) {
      case 'POST /v1/files':
        assert.equal((await request.formData()).get('purpose'), 'batch');
        return Response.json({ id: 'fixture-input-file' });
      case 'POST /v1/batches':
        return Response.json({ id: 'upstream-job', status: 'validating' });
      case 'GET /v1/batches/upstream-job':
        return Response.json({ id: 'upstream-job', status: 'completed', output_file_id: 'fixture-output-file' });
      case 'GET /v1/files/fixture-output-file/content':
        return new Response('{"custom_id":"item-one"}\n', { headers: { 'x-provider-private': 'private' } });
      case 'POST /v1/batches/upstream-job/cancel':
        return Response.json({ id: 'upstream-job', status: 'cancelling' });
      default:
        assert.fail(`unexpected provider request ${request.method} ${path}`);
    }
  };
  const create = await batchApp(fetchImpl).request(`${BASE_PATH}/v1/batches`, {
    method: 'POST', headers: auth(), body: JSON.stringify(body),
  });
  assert.equal(create.status, 201, await create.clone().text());
  assert.equal(create.headers.get('cache-control'), 'no-store');
  assert.ok(create.headers.get('x-tokedex-request-id'));
  const { id, native } = await create.json() as { readonly id: string; readonly native: { readonly status: string } };
  assert.ok(id);
  assert.notEqual(id, 'upstream-job');
  assert.equal(native.status, 'validating');
  const path = `${BASE_PATH}/v1/batches/${encodeURIComponent(id)}`;

  const recreated = batchApp(fetchImpl);
  const before = calls.length;
  const stolen = await recreated.request(path, { headers: auth(stranger.token) });
  assert.equal(stolen.status, 404);
  const tampered = (id.startsWith('A') ? 'B' : 'A') + id.slice(1);
  const forged = await recreated.request(`${BASE_PATH}/v1/batches/${tampered}`, { headers: auth() });
  assert.equal(forged.status, 404);
  assert.equal(calls.length, before);

  const status = await recreated.request(path, { headers: auth() });
  assert.equal(status.status, 200, await status.clone().text());
  assert.equal((await status.json() as { readonly native: { readonly status: string } }).native.status, 'completed');
  const results = await recreated.request(`${path}/results?file=output`, { headers: auth() });
  assert.equal(results.status, 200, await results.clone().text());
  assert.equal(results.headers.get('x-provider-private'), null);
  assert.equal(await results.text(), '{"custom_id":"item-one"}\n');
  const cancel = await recreated.request(`${path}/cancel`, { method: 'POST', headers: auth() });
  assert.equal(cancel.status, 200, await cancel.clone().text());
  assert.equal((await cancel.json() as { readonly native: { readonly status: string } }).native.status, 'cancelling');
  assert.deepEqual(calls, [
    'POST /v1/files',
    'POST /v1/batches',
    'GET /v1/batches/upstream-job',
    'GET /v1/batches/upstream-job',
    'GET /v1/files/fixture-output-file/content',
    'POST /v1/batches/upstream-job/cancel',
  ]);
});

test('Batch HTTP distinguishes pending results from missing files and serves partial output', async () => {
  const calls: string[] = [];
  let status = 'validating';
  let outputFileId: string | null = null;
  const app = batchApp(async (input, init) => {
    const request = new Request(input, init);
    const call = `${request.method} ${new URL(request.url).pathname}`;
    calls.push(call);
    switch (call) {
      case 'POST /v1/files': return Response.json({ id: 'input' });
      case 'POST /v1/batches': return Response.json({ id: 'job', status });
      case 'GET /v1/batches/job': return Response.json({ status, output_file_id: outputFileId, error_file_id: null });
      case 'GET /v1/files/output/content': return new Response('{"custom_id":"item-one"}\n');
      default: assert.fail(`Unexpected provider request ${call}`);
    }
  });
  const created = await app.request(`${BASE_PATH}/v1/batches`, {
    method: 'POST', headers: auth(), body: JSON.stringify(body),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const { id } = await created.json() as { id: string };
  const results = `${BASE_PATH}/v1/batches/${id}/results`;

  for (const pending of ['validating', 'created', 'in_progress', 'finalizing', 'cancelling']) {
    status = pending;
    const before = calls.length;
    const response = await app.request(results, { headers: auth() });
    assert.equal(response.status, 409, pending);
    assert.deepEqual(await response.json(), { error: {
      code: 'batch_results_unavailable', message: 'Batch results are unavailable.',
    } });
    assert.deepEqual(calls.slice(before), ['GET /v1/batches/job']);
  }

  outputFileId = 'output';
  const output = await app.request(results, { headers: auth() });
  assert.equal(output.status, 200);
  assert.equal(await output.text(), '{"custom_id":"item-one"}\n');
  assert.equal((await app.request(`${results}?file=errors`, { headers: auth() })).status, 409);

  for (const terminal of ['completed', 'failed', 'expired', 'cancelled']) {
    status = terminal;
    const response = await app.request(`${results}?file=errors`, { headers: auth() });
    assert.equal(response.status, 404, terminal);
    assert.deepEqual(await response.json(), { error: {
      code: 'batch_file_unavailable', message: 'The requested Batch result file is unavailable.',
    } });
  }
});

test('Batch HTTP rejects search in any item without signing a request or uploading a file', async () => {
  let credentials = 0;
  const app = batchApp(async () => assert.fail('a refused batch cannot start'), { onResolveCredential: () => { credentials++; } });
  const item = { customId: 'item-two', body: { ...body.items[0]!.body, web_search_options: {} } };
  const response = await app.request(`${BASE_PATH}/v1/batches`, {
    method: 'POST', headers: auth(), body: JSON.stringify({ ...body, items: [...body.items, item] }),
  });
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: { code: 'unsupported', message: 'This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.' } });
  assert.equal(credentials, 0);
});

test('Batch HTTP refuses a receipt after the pinned provider account changes', async () => {
  const model = 'aa/fireworks';
  const path = `${BASE_PATH}/v1/batches`;
  let resolutions = 0;
  let calls = 0;
  function appFor(account: string) {
    return batchApp(async (input, init) => {
      calls += 1;
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(request.method, 'POST');
      assert.ok(url.pathname.startsWith(`/v1/accounts/${account}/`));
      if (url.pathname.endsWith('/batchInferenceJobs')) {
        return Response.json({ name: `accounts/${account}/batchInferenceJobs/${url.searchParams.get('batchInferenceJobId')}` });
      }
      return Response.json({});
    }, { model, fireworksAccountId: account, onResolveCredential: () => { resolutions += 1; } });
  }
  const submission = { method: 'POST', headers: auth(), body: JSON.stringify({ ...body, model }) };
  const original = await appFor('original-account').request(path, submission);
  assert.equal(original.status, 201, await original.clone().text());
  const { id } = await original.json() as { readonly id: string };

  const replacement = appFor('replacement-account');
  const fresh = await replacement.request(path, submission);
  assert.equal(fresh.status, 201, await fresh.clone().text());
  assert.equal(resolutions, 2);
  assert.equal(calls, 6);

  const stale = await replacement.request(`${path}/${id}`, { headers: auth() });
  assert.equal(stale.status, 404, await stale.clone().text());
  assert.equal(resolutions, 2);
  assert.equal(calls, 6);
});

test('Batch HTTP logs sanitized provider failures with a generic client response', async () => {
  const logs: RequestLogEntry[] = [];
  const privateDetail = 'fixture-provider-private-detail';
  let calls = 0;
  const app = batchApp(async () => {
    if (++calls === 1) return Response.json({ error: privateDetail }, { status: 429 });
    throw new Error(privateDetail);
  }, { logger: (entry) => logs.push(entry) });
  const submission = { method: 'POST', headers: auth(), body: JSON.stringify(body) };
  for (let i = 0; i < 2; i += 1) {
    const response = await app.request(`${BASE_PATH}/v1/batches`, submission);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: {
      code: 'batch_provider_error', message: 'The Batch request could not be completed.',
    } });
  }
  assert.equal(calls, 2);
  assert.deepEqual(logs.map(({ status, error }) => ({ status, error })), [
    { status: 502, error: {
      kind: 'CompiledBatch', subkind: 'provider_http', code: 'batch_provider_error', message: 'Native Batch provider returned HTTP 429',
      batchDiagnostic: { kind: 'http', reason: 'rate_limited' },
    } },
    { status: 502, error: {
      kind: 'CompiledBatch', subkind: 'transport', code: 'batch_provider_error', message: 'Native Batch transport failed',
    } },
  ]);
  assert.ok(!JSON.stringify(logs).includes(privateDetail));
});

test('Batch observations carry admitted metadata for every operation without consuming results or fabricating usage', async () => {
  const outcomes: OtelBatchRequestOutcome[] = [];
  const logs: RequestLogEntry[] = [];
  let resultPulled = false;
  const app = batchApp(async (input, init) => {
    const request = new Request(input, init);
    switch (`${request.method} ${new URL(request.url).pathname}`) {
      case 'POST /v1/files': return Response.json({ id: 'input' });
      case 'POST /v1/batches': return Response.json({ id: 'job', status: 'validating' });
      case 'GET /v1/batches/job': return Response.json({ id: 'job', status: 'completed', output_file_id: 'output' });
      case 'POST /v1/batches/job/cancel': return Response.json({ id: 'job', status: 'cancelling' });
      case 'GET /v1/files/output/content': return new Response(new ReadableStream({
        pull(controller) { resultPulled = true; controller.enqueue(new TextEncoder().encode('{"custom_id":"item-one"}\n')); controller.close(); },
      }, { highWaterMark: 0 }));
      default: assert.fail('unexpected upstream operation');
    }
  }, {
    logger: (entry) => logs.push(entry),
    observability: {
      sinkFor: () => { assert.fail('Batch must not fabricate a canonical inference'); },
      recordBatchRequestOutcome(context, outcome) {
        assert.equal(context.captureText, false);
        outcomes.push(outcome);
      },
    },
  });
  const create = await app.request(`${BASE_PATH}/v1/batches`, { method: 'POST', headers: auth(), body: JSON.stringify(body) });
  assert.equal(create.status, 201);
  const { id } = await create.json() as { id: string };
  const path = `${BASE_PATH}/v1/batches/${id}`;
  for (const [suffix, method] of [['', 'GET'], ['/results', 'GET'], ['/cancel', 'POST']] as const) {
    const response = await app.request(`${path}${suffix}`, { method, headers: auth() });
    assert.equal(response.status, 200);
    if (suffix === '/results') {
      assert.equal(resultPulled, false);
      assert.equal(await response.text(), '{"custom_id":"item-one"}\n');
    }
    assert.equal(outcomes.at(-1)?.requestId, response.headers.get('x-tokedex-request-id'));
  }
  assert.deepEqual(outcomes.map((outcome) => outcome.operation), ['create', 'retrieve', 'results', 'cancel']);
  for (const outcome of outcomes) {
    assert.equal(outcome.model, MODEL);
    assert.ok(outcome.provider);
    assert.ok(outcome.deploymentId);
    assert.ok(outcome.keyHash);
    assert.equal(outcome.cancelled, false);
    assert.ok(!('usage' in outcome));
    assert.ok(!('costUsd' in outcome));
  }
  assert.ok(logs.every((entry) => entry.model === MODEL && entry.provider && entry.deploymentId));
  assert.ok(!JSON.stringify(outcomes).includes(owner.token));
  assert.ok(!JSON.stringify(outcomes).includes('Hello'));
});

test('Batch refusals, provider errors, and cancellation observe safely while trace opt-out and disabled observation remain effective', async () => {
  const outcomes: OtelBatchRequestOutcome[] = [];
  let dispatches = 0;
  const observability: GatewayObservability = {
    sinkFor: () => undefined,
    recordBatchRequestOutcome(_context, outcome) { outcomes.push(outcome); throw new Error('observer failure'); },
  };
  const app = batchApp(async () => { dispatches += 1; return Response.json({ error: 'private-detail' }, { status: 400 }); }, { observability });
  const send = (headers: Record<string, string>, payload = JSON.stringify(body), signal?: AbortSignal) => app.request(`${BASE_PATH}/v1/batches`, {
    method: 'POST', headers, body: payload, ...(signal === undefined ? {} : { signal }),
  });
  const unauthenticated = await send({ 'x-tokedex-trace': 'false', 'x-tokedex-trajectory-id': 'forged' });
  assert.equal(unauthenticated.status, 401);
  assert.equal(outcomes.at(-1)?.trajectoryId, unauthenticated.headers.get('x-tokedex-request-id'));
  assert.equal(outcomes.at(-1)?.model, undefined);
  const scoped = await send(auth(excluded.token));
  assert.equal(scoped.status, 404);
  assert.equal(outcomes.at(-1)?.model, undefined);
  const malformed = await send(auth(), '{');
  assert.equal(malformed.status, 400);
  assert.equal(outcomes.at(-1)?.model, undefined);
  const rejected = await send(auth());
  assert.equal(rejected.status, 502);
  assert.equal(outcomes.at(-1)?.model, MODEL);
  const abort = new AbortController();
  abort.abort();
  await send(auth(), JSON.stringify(body), abort.signal);
  assert.equal(outcomes.at(-1)?.cancelled, true);
  const count = outcomes.length;
  await send({ ...auth(), 'x-tokedex-trace': 'false' });
  assert.equal(outcomes.length, count);
  const disabled = batchApp(async () => Response.json({}, { status: 400 }), { observability, observabilityEnabled: false });
  await disabled.request(`${BASE_PATH}/v1/batches`, { method: 'POST', headers: auth(), body: JSON.stringify(body) });
  assert.equal(outcomes.length, count);
  assert.equal(dispatches, 2);
  assert.ok(!JSON.stringify(outcomes).includes('private-detail'));
});

test('Batch observes an admitted request aborted while the provider is waiting before headers', async () => {
  const outcomes: OtelBatchRequestOutcome[] = [];
  const calls: string[] = [];
  let providerStarted: () => void = () => undefined;
  const waiting = new Promise<void>((resolve) => { providerStarted = resolve; });
  const app = batchApp(async (input, init) => {
    const request = new Request(input, init);
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      providerStarted();
    });
  }, { observability: { sinkFor: () => undefined, recordBatchRequestOutcome(_context, outcome) { outcomes.push(outcome); } } });
  const abort = new AbortController();
  const pending = app.request(`${BASE_PATH}/v1/batches`, {
    method: 'POST', headers: auth(), body: JSON.stringify(body), signal: abort.signal,
  });
  await waiting;
  abort.abort();
  const response = await pending;
  assert.equal(response.status, 502);
  assert.deepEqual(calls, ['POST /v1/files']);
  assert.equal(outcomes.length, 1);
  const outcome = outcomes[0];
  assert.equal(outcome?.requestId, response.headers.get('x-tokedex-request-id'));
  assert.equal(outcome?.model, MODEL);
  assert.ok(outcome?.provider);
  assert.ok(outcome?.deploymentId);
  assert.equal(outcome?.cancelled, true);
});

test('Batch result cancellation propagates without reading ahead or emitting a second response-start observation', async () => {
  const outcomes: OtelBatchRequestOutcome[] = [];
  let pulls = 0;
  let cancellation: unknown;
  const bytes = new TextEncoder().encode('{"custom_id":"item-one"}\n');
  const app = batchApp(async (input, init) => {
    const request = new Request(input, init);
    switch (`${request.method} ${new URL(request.url).pathname}`) {
      case 'POST /v1/files': return Response.json({ id: 'input' });
      case 'POST /v1/batches': return Response.json({ id: 'job' });
      case 'GET /v1/batches/job': return Response.json({ output_file_id: 'output' });
      case 'GET /v1/files/output/content': return new Response(new ReadableStream<Uint8Array>({
        pull(controller) { pulls += 1; controller.enqueue(bytes); },
        cancel(reason) { cancellation = reason; },
      }, { highWaterMark: 0 }));
      default: assert.fail('unexpected upstream operation');
    }
  }, { observability: { sinkFor: () => undefined, recordBatchRequestOutcome(_context, outcome) { outcomes.push(outcome); } } });
  const create = await app.request(`${BASE_PATH}/v1/batches`, { method: 'POST', headers: auth(), body: JSON.stringify(body) });
  const { id } = await create.json() as { id: string };
  const response = await app.request(`${BASE_PATH}/v1/batches/${id}/results`, { headers: auth() });
  assert.equal(response.status, 200);
  assert.equal(pulls, 0);
  assert.deepEqual(outcomes.map((outcome) => outcome.operation), ['create', 'results']);
  const outcome = outcomes[1];
  assert.equal(outcome?.requestId, response.headers.get('x-tokedex-request-id'));
  assert.equal(outcome?.cancelled, false);
  assert.ok(response.body);
  const reader = response.body.getReader();
  assert.deepEqual((await reader.read()).value, bytes);
  await reader.cancel('fixture consumer cancellation');
  assert.equal(cancellation, 'fixture consumer cancellation');
  assert.equal(pulls, 1);
  assert.equal(outcomes.length, 2);
  assert.equal(outcome?.cancelled, false);
});

test('Batch HTTP checks auth, body bounds, and model scope before dispatch', async () => {
  const fetchImpl: typeof fetch = async () => assert.fail('refusal must precede provider transport');
  const app = batchApp(fetchImpl);
  const path = `${BASE_PATH}/v1/batches`;
  const unauthorized = await app.request(path, { method: 'POST', body: 'invalid JSON' });
  assert.equal(unauthorized.status, 401);
  const invalid = await app.request(path, { method: 'POST', headers: auth(), body: 'invalid JSON' });
  assert.equal(invalid.status, 400);
  const forbidden = await app.request(path, { method: 'POST', headers: auth(excluded.token), body: JSON.stringify(body) });
  assert.equal(forbidden.status, 404);
  const capped = await batchApp(fetchImpl, { maxRequestBytes: 16 }).request(path, { method: 'POST', headers: auth(), body: JSON.stringify(body) });
  assert.equal(capped.status, 413);
  const anthropic = await app.request(`${BASE_PATH}/v1/messages/batches`, { method: 'POST', headers: auth(), body: JSON.stringify(body) });
  assert.equal(anthropic.status, 404);
});

test('Batch HTTP refuses managed inference keys before they can bypass the spend gate', async () => {
  const { app, key, upstream } = await limitsHarness();
  const credential = await key();
  const response = await app.request('/v1/batches', {
    method: 'POST', headers: auth(credential.token), body: JSON.stringify(body),
  });
  assert.equal(response.status, 403, await response.clone().text());
  assert.equal(upstream.calls, 0);
});

test('Batch discovery retains model scope and reports reviewed readiness without provider work or secrets', async () => {
  let resolutions = 0;
  const app = batchApp(async () => assert.fail('discovery must not dispatch'), { onResolveCredential: () => { resolutions += 1; } });
  const response = await app.request(`${BASE_PATH}/v1/models`, { headers: auth() });
  assert.equal(response.status, 200);
  const document = await response.json() as {
    data: { id: string; client_dialect_id: string; native_batch?: unknown[] }[];
    models: { slug: string; client_dialect_id: string; native_batch?: unknown[] }[];
  };
  const expected = [{ operation: 'chat.completions', status: 'supported', available: true }];
  assert.deepEqual(document.data.find((row) => row.id === MODEL && row.client_dialect_id === 'openai.chat-completions')?.native_batch, expected);
  assert.deepEqual(document.models.find((row) => row.slug === MODEL && row.client_dialect_id === 'openai.chat-completions')?.native_batch, expected);
  const scoped = await app.request(`${BASE_PATH}/v1/models`, { headers: auth(excluded.token) });
  const scopedDocument = await scoped.json() as typeof document;
  assert.equal(scopedDocument.data.some((row) => row.id === MODEL), false);
  assert.equal(scopedDocument.models.some((row) => row.slug === MODEL), false);
  assert.equal(resolutions, 0);
  assert.doesNotMatch(JSON.stringify(document), /fixture-provider-key|fixture-batch-master-key/u);
});

test('Batch discovery reports missing host settings separately from reviewed upstream support', async () => {
  const catalogue = testCatalogue().compiled;
  const group = catalogue.deploymentGroups.find((group) => group.enabled && group.addressable !== false && group.clientDialectId === 'openai.chat-completions'
    && group.deploymentIds.some((id) => catalogue.deployments.some((deployment) => deployment.deploymentId === id && deployment.providerId === 'fireworks')));
  assert.ok(group);
  for (const fireworksAccountId of [undefined, 'fixture-account']) {
    const app = batchApp(async () => assert.fail('discovery must not dispatch'), { model: group.publicModelId,
      ...(fireworksAccountId === undefined ? {} : { fireworksAccountId }) });
    const response = await app.request(`${BASE_PATH}/v1/models`, { headers: auth() });
    const document = await response.json() as { data: { id: string; native_batch: unknown[] }[] };
    assert.deepEqual(document.data.find((row) => row.id === group.publicModelId)?.native_batch, [{ operation: 'chat.completions', status: 'supported', available: fireworksAccountId !== undefined,
      ...(fireworksAccountId === undefined ? { unavailableReason: 'batch-configuration-unavailable' } : {}) }]);
    assert.equal(JSON.stringify(document).includes('fixture-account'), false);
  }
});

test('Batch HTTP refuses retired Fireworks authority before resolving credentials or creating a dataset', async () => {
  const model = 'aa/fireworks';
  let resolutions = 0;
  const app = batchApp(async () => assert.fail('retired Batch authority must not dispatch'), {
    model, batchStatus: 'unsupported', fireworksAccountId: 'fixture-account',
    onResolveCredential: () => { resolutions += 1; },
  });
  const discovery = await app.request(`${BASE_PATH}/v1/models`, { headers: auth() });
  const document = await discovery.json() as { data: { id: string; native_batch: unknown[] }[] };
  assert.deepEqual(document.data.find((row) => row.id === model)?.native_batch, [{
    operation: 'chat.completions', status: 'unsupported', available: false, unavailableReason: 'unsupported',
  }]);
  const create = await app.request(`${BASE_PATH}/v1/batches`, {
    method: 'POST', headers: auth(), body: JSON.stringify({ ...body, model }),
  });
  assert.equal(create.status, 400, await create.clone().text());
  assert.equal(resolutions, 0);
});

test('Batch discovery marks managed inference key access unavailable without relaxing its model scope', async () => {
  const { app, key, upstream } = await limitsHarness();
  const credential = await key();
  const response = await app.request('/v1/models', { headers: auth(credential.token) });
  assert.equal(response.status, 200);
  const document = await response.json() as { data: { native_batch?: { available: boolean; unavailableReason?: string }[] }[] };
  const capabilities = document.data.flatMap((row) => row.native_batch ?? []);
  assert.ok(capabilities.length > 0);
  assert.ok(capabilities.every((capability) => !capability.available && capability.unavailableReason === 'managed-key-unavailable'));
  assert.equal(upstream.calls, 0);
});
