// A startup attempt that fails after allocating its own resources must release
// them exactly once, without serving, publishing, or closing caller-owned state.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, test } from 'vitest';
import { createInMemoryAccessStore, createInMemoryAuditJournal, type AuditJournal } from '@tokedex/ports';
import type { HealthTracker } from '@tokedex/engine';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createAdminConfiguration } from '../compiled/admin-configuration.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { isObject } from '../config/parse.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import type { ObservabilityBackend } from '../observability/store/index.js';
import { testEnv } from '../test-env.fixtures.js';
import type { Backends } from './backends.js';
import { startStandaloneServer, type StandaloneOptions } from './standalone.js';
import { mintInferenceKey, workspacesComposition } from '../access/access.fixtures.js';
import { holdNextCommit } from '../access/control-plane.fixtures.js';
import { testCatalogueInstalledAuthority as defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const env = testEnv();
const installed = defaultTestAuthority();
let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'aa-gw-startup-cleanup-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

interface Probe {
  readonly options: StandaloneOptions;
  readonly port: number;
  readonly counts: { trackerCloses: number; observabilityCloses: number; writes: number; fetches: number; revisions: number };
}

async function probe(input: {
  readonly name: string;
  readonly publicationUpdate: boolean;
  readonly journal?: AuditJournal;
  readonly failOnTracker?: Error;
  readonly observabilityClose?: () => void;
  /** Thrown by the first master-key verifier read after reconciliation: control-plane app assembly. */
  readonly failAfterReconcile?: Error;
  readonly pollIntervalMs?: number;
}): Promise<Probe> {
  const port = await freePort();
  const counts = { trackerCloses: 0, observabilityCloses: 0, writes: 0, fetches: 0, revisions: 0 };
  let state = withPort(input.publicationUpdate ? compiledState() : initializeAdminState(gatewayState(), installed), port);
  // `contract.configShared` is first read right after reconciliation, where
  // the config poll and the served apps are wired.
  let reconciled = false;
  if (input.failAfterReconcile !== undefined) {
    const failure = input.failAfterReconcile;
    const { masterKeyVerifier, ...server } = state.config.server;
    state = { ...state, config: { ...state.config, server: Object.defineProperty({ ...server }, 'masterKeyVerifier', {
      enumerable: true, get() { if (reconciled) throw failure; return masterKeyVerifier; },
    }) as typeof state.config.server } };
  }
  const store: StateStore = { location: join(dir, input.name, 'config.json'),
    async read() { return state; }, async revision() { counts.revisions++; return 'unchanged'; }, async createIfAbsent() { return false; },
    async write() { counts.writes++; },
  };
  const observability = { readModel: {}, write: {
    recordBatch() {}, stats: () => ({}), prune: () => 0,
    close() { counts.observabilityCloses++; input.observabilityClose?.(); },
  } } as unknown as ObservabilityBackend;
  const configShared = input.pollIntervalMs !== undefined;
  const backends = { contract: { get configShared() { reconciled = true; return configShared; }, configPollIntervalMs: input.pollIntervalMs ?? 0, continuationTtlMs: 60_000 },
    journalDir: join(dir, input.name, 'events'), observability,
    ...(input.journal === undefined ? {} : { auditJournal: input.journal }),
  } as unknown as Backends;
  const options: StandaloneOptions = { store, baseEnv: env, backends, userManagement: workspacesComposition(),
    compiled: { ...installed, fetchImpl: async () => { counts.fetches++; return new Response('{}'); } },
    custody: testCredentialCustody(),
    dataPlane: { warn() {}, onTracker(tracker: HealthTracker) {
      const close = tracker.close.bind(tracker);
      (tracker as { close: () => void }).close = () => { counts.trackerCloses++; close(); };
      if (input.failOnTracker !== undefined) throw input.failOnTracker;
    } },
  };
  return { options, port, counts };
}

test('standalone startup refuses incomplete KMS custody before listening on a fresh store', async () => {
  const { options, port } = await probe({ name: 'invalid-kms-custody', publicationUpdate: false });
  await assert.rejects(startStandaloneServer({
    ...options,
    baseEnv: { ...options.baseEnv, TOKEDEX_KEK_CUSTODY: 'kms', TOKEDEX_KEK_KMS_KEY_ID: '' },
  }), {
    name: 'KekCustodyConfigError',
    message: /TOKEDEX_KEK_KMS_KEY_ID/,
  });
  await assertNotListening(port);
});

test('compiled controller construction failure disposes the attempt once and serves nothing', async () => {
  const failure = new Error('synthetic construction failure');
  const { options, port, counts } = await probe({ name: 'compiled-construct', publicationUpdate: false, failOnTracker: failure });
  await assert.rejects(startStandaloneServer(options), (error) => error === failure);
  assert.equal(counts.trackerCloses, 1);
  assert.equal(counts.observabilityCloses, 1);
  assert.equal(counts.writes, 0);
  await assertNotListening(port);
});


for (const stage of ['construction', 'reconciliation'] as const) {
  test(`compiled ${stage} failure stops startup without publishing`, async () => {
    const failure = new Error(`synthetic ${stage} failure`);
    const journal = createInMemoryAuditJournal();
    const journalCalls = { reads: 0, appends: 0, closes: 0 };
    const { options, port, counts } = await probe({ name: `compiled-${stage}`, publicationUpdate: true,
      ...(stage === 'construction' ? { failOnTracker: failure } : {}),
      journal: { ...journal,
        async readAll() { journalCalls.reads++; if (stage === 'reconciliation') throw failure; return journal.readAll(); },
        async append(record) { journalCalls.appends++; return journal.append(record); },
        async close() { journalCalls.closes++; },
      },
    });
    await assert.rejects(startStandaloneServer(options), (error) => error === failure);
    // Only reconciliation has a coordinator to close; it must leave the caller's journal open.
    if (stage === 'reconciliation') assert.deepEqual(journalCalls, { reads: 1, appends: 0, closes: 0 });
    assert.equal(counts.trackerCloses, 1);
    assert.equal(counts.observabilityCloses, 1);
    assert.equal(counts.writes, 0, 'no publication');
    assert.equal(counts.fetches, 0, 'no provider execution');
    await assertNotListening(port);
  });
}



test('app assembly failure after reconciliation disposes once and stops the config poll', async () => {
  const failure = new Error('synthetic assembly failure');
  const { options, port, counts } = await probe({ name: 'assembly', publicationUpdate: false, failAfterReconcile: failure, pollIntervalMs: 5 });
  await assert.rejects(startStandaloneServer(options), (error) => error === failure);
  assert.equal(counts.trackerCloses, 1);
  assert.equal(counts.observabilityCloses, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(counts.revisions, 0, 'the config poll kept running after a failed startup');
  await assertNotListening(port);
});


test('graceful shutdown ends an open audit subscription before draining HTTP', async () => {
  const journal = createInMemoryAuditJournal();
  const { options, port } = await probe({ name: 'audit-drain', publicationUpdate: false, journal });
  const server = await startStandaloneServer(options);
  const abort = new AbortController();
  try {
    await mintInferenceKey(server.userManagement.service);
    const events = await journal.readAll();
    assert.ok(events.length > 0);
    const record = events[0]?.record;
    assert.ok(isObject(record));
    const response = await fetch(`http://127.0.0.1:${port}/control/v1/events/stream`, {
      headers: { authorization: 'Bearer synthetic-cleanup-master' }, signal: abort.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/u);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let frames = '';
    while (frames.split('data: ').length - 1 < events.length) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      frames += decoder.decode(chunk.value);
    }
    const closing = server.close();
    // A subscriber left running would receive another frame instead of EOF.
    await journal.append(record);
    assert.equal((await reader.read()).done, true);
    await closing;
  } finally {
    abort.abort();
    await server.close();
  }
});

test('graceful shutdown still runs onShutdown when a dispose step throws', async () => {
  const cleanup = new Error('synthetic observability close failure');
  const shutdownFailure = new AggregateError([new Error('synthetic hook failure')], 'hook aggregate');
  const { options, counts } = await probe({ name: 'shutdown-failure', publicationUpdate: false, observabilityClose: () => { throw cleanup; } });
  let shutdowns = 0;
  const server = await startStandaloneServer({ ...options, onShutdown: async () => {
    shutdowns++;
    assert.equal(counts.observabilityCloses, 1);
    assert.equal(counts.trackerCloses, 1, 'later disposal still runs before onShutdown');
    throw shutdownFailure;
  } });
  const closing = server.close();
  assert.equal(server.close(), closing);
  let rejection: unknown;
  await assert.rejects(closing, (error) => {
    rejection = error;
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [cleanup, shutdownFailure]);
    return true;
  });
  assert.equal(server.close(), closing, 'settled close keeps the same promise');
  await assert.rejects(server.close(), (error) => error === rejection);
  assert.equal(shutdowns, 1);
  assert.equal(counts.observabilityCloses, 1);
  assert.equal(counts.trackerCloses, 1);
});

test('HTTP close completes before disposal and its failure precedes disposal and hook failures', async () => {
  const httpFailure = new Error('synthetic HTTP close failure');
  const cleanup = new Error('synthetic disposal failure');
  const hook = new AggregateError([new Error('synthetic hook failure')], 'hook aggregate');
  let closedHttp: HttpServer | undefined;
  const { options, port, counts } = await probe({ name: 'http-dispose-hook', publicationUpdate: false,
    observabilityClose: () => {
      assert.ok(closedHttp, 'real HTTP close callback must complete before disposal');
      assert.equal(closedHttp.listening, false, 'HTTP no longer accepts requests when disposal starts');
      throw cleanup;
    },
  });
  const server = await startStandaloneServer({ ...options, onShutdown: async () => {
    assert.equal(counts.observabilityCloses, 1);
    assert.equal(counts.trackerCloses, 1);
    throw hook;
  } });
  // Prove the port was actually serving before close, rather than an unused fixture.
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  await response.text();
  const realClose = HttpServer.prototype.close;
  HttpServer.prototype.close = function (callback) {
    return realClose.call(this, () => {
      closedHttp = this;
      callback?.(httpFailure);
    });
  };
  try {
    const closing = server.close();
    assert.equal(server.close(), closing);
    await assert.rejects(closing, (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[0], httpFailure);
      assert.deepEqual(error.errors, [httpFailure, cleanup, hook]);
      return true;
    });
    await assertNotListening(port);
    assert.equal(counts.observabilityCloses, 1);
    assert.equal(counts.trackerCloses, 1);
  } finally { HttpServer.prototype.close = realClose; }
});

test('HTTP closes before the first disposal drain can finish an accepted leak report', async () => {
  const access = createInMemoryAccessStore();
  let httpClosed = false;
  const { options, counts } = await probe({ name: 'first-drain', publicationUpdate: false,
    observabilityClose: () => { assert.ok(httpClosed, 'no later disposal before HTTP closes'); },
  });
  const server = await startStandaloneServer({ ...options, userManagement: workspacesComposition(access) });
  const { keyId, token } = await mintInferenceKey(server.userManagement.service);
  const hold = holdNextCommit({ store: access });
  const realClose = HttpServer.prototype.close;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/keys/report-compromised`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    });
    assert.equal(response.status, 202);
    await response.text();
    await hold.planned;
    assert.equal((await access.getKey(keyId))?.status, 'active');
    HttpServer.prototype.close = function (callback) {
      return realClose.call(this, (error) => {
        httpClosed = true;
        hold.release();
        callback?.(error);
      });
    };
    await Promise.race([
      server.close(),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('HTTP close blocked behind the pending first disposal drain')), 2_000);
      }),
    ]);
    assert.ok(httpClosed);
    assert.equal((await access.getKey(keyId))?.status, 'revoked');
    assert.equal(counts.observabilityCloses, 1);
    assert.equal(counts.trackerCloses, 1);
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    hold.release();
    await server.close();
    HttpServer.prototype.close = realClose;
  }
});

function gatewayState(): StoreState {
  return { config: {

    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-cleanup-master', env) },
  } };
}
// An installed catalogue ahead of the saved one, so startup stages a publication.
function compiledState(): StoreState {
  const disabled = createAdminConfiguration(installed.authoring, { sourceEdits: { 'openai-fixture-openai-responses-namespace-responses': { enabled: false } }, addresses: {} });
  return initializeAdminState(gatewayState(), { authoring: disabled.compiledAuthoring, admit: installed.admit });
}
function withPort(state: StoreState, port: number): StoreState {
  return { ...state, config: { ...state.config, server: { ...state.config.server, port } } };
}
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
async function assertNotListening(port: number): Promise<void> {
  const code = await new Promise<string | undefined>((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(undefined); });
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code));
  });
  assert.equal(code, 'ECONNREFUSED', 'a failed startup must not bind its port');
}
