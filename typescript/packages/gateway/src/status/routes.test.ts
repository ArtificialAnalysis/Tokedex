import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { describe, it, onTestFinished } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInMemoryAuditJournal } from '@tokedex/ports';

import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { nextStoreState } from '../config/store-state.js';
import { setObservabilityEnabled } from '../control-plane/operations.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import type { Backends } from '../runtime/backends.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import { workspacesComposition } from '../access/access.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { Hono } from 'hono';
import { registerStatusRoutes } from './routes.js';
import { releaseVersion } from './release-version.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import { defaultTestAuthority, testCatalogueInstalledAuthority } from '../compiled/installed-authority.fixtures.js';
import { createAdminCustomModelManager } from '../compiled/admin-custom-models.js';
import { qualifiedOperatorFixtureState } from '../compiled/operator/qualification.fixtures.js';

const AUTH = { Authorization: 'Bearer master-secret' };


describe('compiled status routes', () => {
  const installed = defaultTestAuthority();
  const compiledEnv = testEnv({ TOKEDEX_OBSERVABILITY: '0', TOKEDEX_ENVIRONMENT: 'nonprod', TOKEDEX_COMMIT_SHA: 'b'.repeat(40) });
  const compiledState = (): StoreState => initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master-secret', compiledEnv) } },
  }, { authoring: installed.authoring, admit: installed.admit });
  const release = { environment: 'nonprod', commit_sha: 'b'.repeat(40) };

  async function assertStatus(fetchPath: (path: string) => Promise<Response>, expected: unknown): Promise<void> {
    assert.deepEqual(await (await fetchPath('/healthz')).json(), { ok: true, service: 'tokedex' });
    const ready = await fetchPath('/readyz');
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { ok: true, release: expected, service: 'tokedex' });
    assert.deepEqual(await (await fetchPath('/version')).json(), { release: expected, service: 'tokedex' });
  }




  it('serves the same status routes on the standalone gateway', async () => {
    const state = compiledState();
    const store: StateStore = {
      location: '/synthetic/status/config.json',
      async read() { return state; },
      async revision() { return 'unchanged'; },
      async createIfAbsent() { return false; },
      async write() { assert.fail('status probes never write the store'); },
    };
    let probes = 0;
    let unavailable: readonly string[] = [];
    const backends = {
      contract: { configShared: false, configPollIntervalMs: 0, continuationTtlMs: 60_000 },
      auditJournal: createInMemoryAuditJournal(),
      journalDir: '/synthetic/status/events',
      readiness: async () => { probes += 1; return unavailable; },
    } as unknown as Backends;
    const update = { state: 'available', latest: '0.2.0', url: 'https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v0.2.0', checkedAt: 1, catalogue: 'known' } as const;
    const notice = 'latest="0.2.0", url="https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v0.2.0", catalogue=?1';
    const server = await startStandaloneServer({
      store, baseEnv: compiledEnv,  compiled: installed, custody: testCredentialCustody(), backends, userManagement: workspacesComposition(),
      updateChecker: { read: () => update, header: () => notice, check: async () => {}, start() {}, stop() {} },
    });
    try {
      await assertStatus((path) => fetch(`http://127.0.0.1:${server.port}${path}`), release);
      // The exact release and catalogue only behind sign-in; the catalogue is named by its stored document's digest.
      const anonymous = await fetch(`http://127.0.0.1:${server.port}/control/v1/release`);
      assert.deepEqual([anonymous.status, anonymous.headers.get('tokedex-update')], [401, null]);
      const verify = `http://127.0.0.1:${server.port}/control/v1/release?verify=1`;
      const before = probes;
      assert.equal((await fetch(verify)).status, 401);
      const catalogue = authoringDigest(installed.authoring!);
      const read = await fetch(`http://127.0.0.1:${server.port}/control/v1/release`, { headers: AUTH });
      assert.deepEqual(await read.json(), {
        object: 'release', version: releaseVersion(), environment: 'nonprod', commit: 'b'.repeat(40),
        catalogue: { revision: catalogue, releaseRevision: catalogue, isReleaseCatalogue: true }, update,
      });
      assert.equal(probes, before, 'normal release reads and rejected requests never probe the backends');
      const verified = await fetch(verify, { headers: AUTH });
      assert.equal(probes, before + 1);
      assert.match(verified.headers.get('cache-control') ?? '', /no-store/u);
      assert.deepEqual(await verified.json(), {
        object: 'release', version: releaseVersion(), environment: 'nonprod', commit: 'b'.repeat(40),
        catalogue: { revision: catalogue, releaseRevision: catalogue, isReleaseCatalogue: true }, update, readiness: 'ready',
      });
      // A newer release is named on signed-in control responses only, never on a model request or the public reads.
      assert.equal(read.headers.get('tokedex-update'), notice);
      assert.equal((await fetch(`http://127.0.0.1:${server.port}/v1/models`, { headers: AUTH })).headers.get('tokedex-update'), null);
      assert.equal((await fetch(`http://127.0.0.1:${server.port}/version`)).headers.get('tokedex-update'), null);
      unavailable = ['postgres'];
      const degraded = await fetch(verify, { headers: AUTH });
      assert.equal(degraded.status, 200);
      assert.equal((await degraded.json() as { readiness: string }).readiness, 'unavailable');
      const failed = await fetch(`http://127.0.0.1:${server.port}/readyz`);
      assert.equal(failed.status, 503);
      assert.deepEqual(await failed.json(), { ok: false, release, service: 'tokedex', unavailable: ['postgres'] });
      assert.equal((await fetch(`http://127.0.0.1:${server.port}/healthz`)).status, 200);
      unavailable = ['redis'];
      assert.equal((await fetch(`http://127.0.0.1:${server.port}/readyz`)).status, 503);
      unavailable = [];
      await assertStatus((path) => fetch(`http://127.0.0.1:${server.port}${path}`), release);
    } finally {
      await server.close();
    }
  });

  it('turns the update check off with TOKEDEX_UPDATE_CHECK=off: the gateway reports it off, which asks GitHub nothing, and names no release', async () => {
    const env = testEnv({ TOKEDEX_OBSERVABILITY: '0', TOKEDEX_UPDATE_CHECK: 'off' });
    const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master-secret', env) } } },
      { authoring: installed.authoring, admit: installed.admit });
    const store: StateStore = {
      location: '/synthetic/status/off.json',
      async read() { return state; },
      async revision() { return 'unchanged'; },
      async createIfAbsent() { return false; },
      async write() { assert.fail('the update check never writes the store'); },
    };
    const backends = {
      contract: { configShared: false, configPollIntervalMs: 0, continuationTtlMs: 60_000 },
      auditJournal: createInMemoryAuditJournal(),
      journalDir: '/synthetic/status/events',
      readiness: async () => [],
    } as unknown as Backends;
    const server = await startStandaloneServer({ store, baseEnv: env, compiled: installed, custody: testCredentialCustody(), backends, userManagement: workspacesComposition() });
    try {
      // `off`, not the `source` every checkout build reports: the switch reached the gateway's own check, which then never schedules a request.
      const read = await fetch(`http://127.0.0.1:${server.port}/control/v1/release`, { headers: AUTH });
      assert.deepEqual((await read.json() as { update: unknown }).update, { state: 'off', latest: null, url: null, checkedAt: null, catalogue: null });
      assert.equal(read.headers.get('tokedex-update'), null);
    } finally {
      await server.close();
    }
  });

  it('is not ready while this build cannot load the catalogue a shared store holds, whatever else a poll fails on, and is ready again once it can', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-status-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'config.json');
    const files = createTestFileStore(path, compiledEnv, installed);
    await files.write(compiledState());
    // The store as this replica reads it, which a test can make fail for a reason that is not its catalogue.
    let outage: 'revision' | 'read' | undefined;
    const store: StateStore = {
      ...files,
      async revision() { if (outage === 'revision') throw new Error('synthetic store outage'); return files.revision(); },
      async read() { if (outage === 'read') throw new Error('synthetic store outage'); return files.read(); },
    };
    let unavailable: readonly string[] = [];
    const backends = {
      contract: { configShared: true, configPollIntervalMs: 2_000, continuationTtlMs: 60_000 },
      auditJournal: createInMemoryAuditJournal(),
      journalDir: join(dir, 'events'),
      readiness: async () => unavailable,
    } as unknown as Backends;
    const warnings: string[] = [];
    let builds = 0;
    const custody = testCredentialCustody();
    let beforePrime: (() => Promise<void>) | undefined;
    const server = await startStandaloneServer({
      store, baseEnv: compiledEnv, compiled: installed, custody: { ...custody, async prime(state) { await beforePrime?.(); await custody.prime(state); } }, backends, userManagement: workspacesComposition(), manualPolls: true,
      dataPlane: { warn: (message) => warnings.push(message), onBuild: () => { builds += 1; } },
    });
    onTestFinished(() => server.close());
    const answer = async (route: string) => {
      const response = await fetch(`http://127.0.0.1:${server.port}${route}`);
      return [response.status, await response.json()];
    };
    const poll = async (failing?: typeof outage) => {
      outage = failing;
      await server.configReplication!.poll();
      outage = undefined;
    };
    const READY = [200, { ok: true, release, service: 'tokedex' }];
    const OUT_OF_SYNC = [503, { ok: false, release, service: 'tokedex', unavailable: ['catalogue_out_of_sync'] }];
    const ALIVE = [200, { ok: true, service: 'tokedex' }];
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
    const write = async () => {
      const response = await fetch(`http://127.0.0.1:${server.port}/control/observability`, {
        method: 'PUT', headers: { ...AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
      });
      return [response.status, await response.json()];
    };

    assert.deepEqual(await answer('/readyz'), READY, 'before any poll');
    const previous = (await files.read())!;
    await files.write(nextStoreState(previous, setObservabilityEnabled(previous, true)));
    assert.deepEqual(await write(), [200, { enabled: false }], 'a merely behind replica adopts on conflict and retries');
    await poll();
    assert.deepEqual(await answer('/readyz'), READY, 'after a poll that finds the store as it was');

    // Another build rebuilds the stored catalogue from its own, as `catalogue rebuild` does.
    const mine = readFileSync(files.catalogueLocation, 'utf8');
    await (await createTestFileStore(path, compiledEnv, testCatalogueInstalledAuthority()).prepareCatalogueRebuild(sha256(mine))).persist();
    const theirs = readFileSync(files.catalogueLocation, 'utf8');
    await assert.rejects(createTestFileStore(path, compiledEnv, installed).read(), /The stored catalogue and this gateway's catalogue are out of sync/u, 'sanity: this build cannot load what the other stored');
    assert.deepEqual(await answer('/readyz'), READY, 'until this replica polls');
    const operator = readFileSync(path, 'utf8');
    outage = 'read';
    assert.deepEqual(await write(), [500, { error: { message: 'the gateway could not complete this request; its log has the detail', type: 'server_error', code: 'Internal' } }]);
    outage = undefined;
    assert.deepEqual(await answer('/readyz'), READY, 'an unrelated refresh failure does not set the flag');
    assert.deepEqual(await write(), [503, { error: { message: 'this gateway cannot load the stored catalogue, so it changed nothing; its log has the detail.', type: 'api_error', code: 'ServiceUnavailable' } }]);
    assert.deepEqual([readFileSync(path, 'utf8'), readFileSync(files.catalogueLocation, 'utf8')], [operator, theirs]);
    assert.deepEqual(await answer('/readyz'), OUT_OF_SYNC, 'the failed write sets readiness before any poll');
    assert.ok(warnings.some((message) => message.startsWith('[tokedex] control-plane mutation refused:') && message.includes(`catalogue rebuild --acknowledge ${sha256(theirs)}`)));
    outage = 'read';
    assert.deepEqual(await write(), [500, { error: { message: 'the gateway could not complete this request; its log has the detail', type: 'server_error', code: 'Internal' } }], 'the flag does not type unrelated refresh errors');
    outage = undefined;
    const accessWrite = await fetch(`http://127.0.0.1:${server.port}/control/v1/pricing/overrides`, {
      method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'synthetic-provider', model: 'synthetic-model', price: { input: '1', output: '2' } }),
    });
    assert.equal(accessWrite.status, 201, await accessWrite.text());
    await poll();
    assert.deepEqual([await answer('/readyz'), await answer('/healthz')], [OUT_OF_SYNC, ALIVE]);
    assert.ok(warnings.some((message) => message.startsWith('[tokedex] config replication poll failed: The stored catalogue and this gateway\'s catalogue are out of sync')), 'the poll still logs why');
    assert.ok(warnings.some((message) => message.startsWith('[tokedex] config replication poll failed:') && message.includes(`catalogue rebuild --acknowledge ${sha256(theirs)}`)), 'the poll retains the recovery command');

    // A poll that fails for another reason says nothing about the catalogue.
    for (const failing of ['revision', 'read'] as const) {
      await poll(failing);
      assert.deepEqual([await answer('/readyz'), await answer('/healthz')], [OUT_OF_SYNC, ALIVE], `still out of sync after a failed ${failing}`);
    }
    unavailable = ['postgres'];
    assert.deepEqual(await answer('/readyz'), [503, { ok: false, release, service: 'tokedex', unavailable: ['postgres', 'catalogue_out_of_sync'] }], 'beside a backend that does not answer');
    unavailable = [];

    // The catalogue this replica adopted is restored under it: ready on the next poll, with no restart.
    writeFileSync(files.catalogueLocation, mine);
    await poll();
    assert.deepEqual([await answer('/readyz'), await answer('/healthz')], [READY, ALIVE]);

    // A stored catalogue no build can parse counts as well, and restoring it recovers as before.
    writeFileSync(files.catalogueLocation, '{ synthetic truncated catalogue\n');
    await poll();
    assert.deepEqual([await answer('/readyz'), await answer('/healthz')], [OUT_OF_SYNC, ALIVE]);
    writeFileSync(files.catalogueLocation, mine);
    await poll();
    assert.deepEqual(await answer('/readyz'), READY);

    // The other build's catalogue again. A read that fails for another reason does not make a ready replica not ready.
    writeFileSync(files.catalogueLocation, theirs);
    for (const failing of ['revision', 'read'] as const) {
      await poll(failing);
      assert.deepEqual(await answer('/readyz'), READY, `still ready after a failed ${failing}`);
    }
    await poll();
    assert.deepEqual(await answer('/readyz'), OUT_OF_SYNC);

    // This build rebuilds the stored catalogue from its own: the replica adopts the new document and is ready.
    const built = builds;
    await (await createTestFileStore(path, compiledEnv, installed).prepareCatalogueRebuild(sha256(theirs))).persist();
    beforePrime = async () => { throw new Error('synthetic credential priming failure'); };
    await poll();
    assert.deepEqual([await answer('/readyz'), await answer('/healthz'), builds], [OUT_OF_SYNC, ALIVE, built], 'a readable candidate is not adopted when priming fails');
    assert.ok(warnings.some((message) => message.includes('synthetic credential priming failure')));
    beforePrime = async () => {
      const state = (await files.read())!;
      await files.write(nextStoreState(state, setObservabilityEnabled(state, true)));
    };
    await poll();
    assert.deepEqual([await answer('/readyz'), await answer('/healthz'), builds], [OUT_OF_SYNC, ALIVE, built], 'a revision race abandons adoption without clearing readiness');
    beforePrime = undefined;
    await poll();
    assert.deepEqual([await answer('/readyz'), await answer('/healthz'), builds > built], [READY, ALIVE, true]);
    const active = (await files.read())!;
    await files.write(nextStoreState(active, setObservabilityEnabled(active, false)));
    beforePrime = async () => { throw new Error('synthetic credential priming failure'); };
    await poll();
    assert.deepEqual(await answer('/readyz'), READY, 'a generic adoption failure does not make an otherwise-ready replica out of sync');
    beforePrime = undefined;
    await poll();
  });

  it('keeps a custom deployment under replica readiness and operator-write refusal until stable adoption', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-custom-status-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const editor = createAdminCustomModelManager(installed, { policy: { allowPrivateNetworkOrigins: false }, reservedCredentialNames: new Set() });
    const state = qualifiedOperatorFixtureState(editor.add(compiledState(), {
      publicModelId: 'replica-custom', upstreamModelId: 'invented-upstream', baseUrl: 'https://custom.example.net', protocol: 'openai.chat-completions',
      price: { input: '2', output: '9' },
    }), installed, compiledEnv);
    const files = createTestFileStore(join(dir, 'config.json'), compiledEnv, installed);
    await files.write(state);
    let writes = 0;
    let builds = 0;
    let refusePrime = false;
    let unavailable: readonly string[] = [];
    const custody = testCredentialCustody();
    const server = await startStandaloneServer({
      store: { ...files, async write(next, options) { await files.write(next, options); writes++; } },
      baseEnv: compiledEnv, compiled: installed, manualPolls: true, userManagement: workspacesComposition(),
      custody: { ...custody, async prime(next) { if (refusePrime) throw new Error('synthetic custom priming failure'); await custody.prime(next); } },
      backends: {
        contract: { configShared: true, configPollIntervalMs: 2_000, continuationTtlMs: 60_000 },
        auditJournal: createInMemoryAuditJournal(), journalDir: join(dir, 'events'), readiness: async () => unavailable,
      } as unknown as Backends,
      dataPlane: { onBuild: () => { builds++; }, warn: () => {} },
    });
    onTestFinished(() => server.close());
    const request = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${server.port}${path}`, init);
    const ready = async () => { const response = await request('/readyz'); return [response.status, await response.json()]; };
    const READY = [200, { ok: true, release, service: 'tokedex' }];
    const OUT_OF_SYNC = [503, { ok: false, release, service: 'tokedex', unavailable: ['catalogue_out_of_sync'] }];
    assert.deepEqual(await ready(), READY);
    const listed = await request('/control/compiled/custom-models', { headers: AUTH });
    const body = await listed.json() as { customModels: Array<{ publicModelId: string; revision: string; price: { input: string; output: string }; qualification: { status: string } }> };
    const custom = body.customModels.find((model) => model.publicModelId === 'replica-custom')!;
    assert.equal(custom.qualification.status, 'enabled');
    assert.deepEqual(custom.price, { input: '2', output: '9' });
    const edit = () => request('/control/compiled/custom-models/replica-custom', {
      method: 'PUT', headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: custom.revision, declaration: {
        publicModelId: 'replica-custom', upstreamModelId: 'invented-upstream', baseUrl: 'https://custom.example.net', protocol: 'openai.chat-completions',
        price: { input: '3', output: '11' },
      } }),
    });
    const mine = readFileSync(files.catalogueLocation, 'utf8');
    const digest = createHash('sha256').update(mine).digest('hex');
    await (await createTestFileStore(files.location, compiledEnv, testCatalogueInstalledAuthority()).prepareCatalogueRebuild(digest)).persist();
    await server.configReplication!.poll();
    assert.deepEqual(await ready(), OUT_OF_SYNC);
    assert.equal((await request('/healthz')).status, 200);
    unavailable = ['postgres'];
    assert.deepEqual(await ready(), [503, { ok: false, release, service: 'tokedex', unavailable: ['postgres', 'catalogue_out_of_sync'] }]);
    unavailable = [];
    const before = [readFileSync(files.location, 'utf8'), readFileSync(files.catalogueLocation, 'utf8'), writes];
    const refused = await edit();
    assert.equal(refused.status, 503);
    assert.deepEqual(await refused.json(), { error: { message: 'this gateway cannot load the stored catalogue, so it changed nothing; its log has the detail.', type: 'api_error', code: 'ServiceUnavailable' } });
    assert.deepEqual([readFileSync(files.location, 'utf8'), readFileSync(files.catalogueLocation, 'utf8'), writes], before);
    const retained = await (await request('/control/compiled/custom-models', { headers: AUTH })).json() as typeof body;
    assert.deepEqual(retained.customModels.find((model) => model.publicModelId === 'replica-custom'), custom);
    const built = builds;
    writeFileSync(files.catalogueLocation, mine);
    const restored = (await files.read())!;
    await files.write(nextStoreState(restored, setObservabilityEnabled(restored, true)));
    refusePrime = true;
    await server.configReplication!.poll();
    assert.deepEqual(await ready(), OUT_OF_SYNC, 'a readable replacement with failed priming is not recovery');
    assert.equal(builds, built);
    refusePrime = false;
    await server.configReplication!.poll();
    assert.deepEqual(await ready(), READY);
    assert.ok(builds > built, 'stable recovery adopts the replacement');
    const edited = await edit();
    assert.equal(edited.status, 200, await edited.clone().text());
    const updated = await edited.json() as typeof custom;
    assert.deepEqual(updated.price, { input: '3', output: '11' });
    assert.notEqual(updated.revision, custom.revision);
    assert.equal(writes, Number(before[2]) + 1);
  });

  it('refuses serving startup while a required backend is unavailable', async () => {
    for (const unavailable of [['postgres'], ['redis']]) {
      const backends = { readiness: async () => unavailable } as unknown as Backends;
      const read = () => assert.fail('unavailable serving startup must not read state');
      for (const store of [
        { read },
        { read, readAtStartup: () => assert.fail('unavailable serving startup must not prepare or adopt a catalogue') },
      ]) {
        await assert.rejects(startStandaloneServer({
          store: store as unknown as StateStore, baseEnv: compiledEnv, compiled: installed, custody: testCredentialCustody(), backends, userManagement: workspacesComposition(),
        }), { message: `required state backends unavailable: ${unavailable.join(', ')}` });
      }
    }
  });
});

describe('readiness with a degraded component', () => {
  it('stays ready and names the degraded component without detail', async () => {
    let degraded: readonly string[] = [];
    const app = new Hono();
    registerStatusRoutes(app, { release: { environment: 'local' }, degraded: () => degraded });
    assert.deepEqual(await (await app.request('/readyz')).json(), { ok: true, release: { environment: 'local' }, service: 'tokedex' });
    degraded = ['custom_models'];
    const ready = await app.request('/readyz');
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { ok: true, release: { environment: 'local' }, service: 'tokedex', degraded: ['custom_models'] });
  });
});

it('keeps liveness independent of required state checks and never caches readiness answers', async () => {
  let unavailable: readonly string[] = [];
  let checks = 0;
  const app = new Hono();
  registerStatusRoutes(app, { release: { environment: 'local' }, readiness: async () => { checks++; return unavailable; } });
  assert.equal((await app.request('/healthz')).status, 200);
  assert.equal(checks, 0);
  for (const missing of [[], ['postgres'], ['redis'], ['postgres', 'redis'], []]) {
    unavailable = missing;
    const response = await app.request('/readyz');
    assert.equal(response.status, missing.length === 0 ? 200 : 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ok: missing.length === 0, release: { environment: 'local' }, service: 'tokedex',
      ...(missing.length === 0 ? {} : { unavailable: missing }),
    });
  }
  assert.equal(checks, 5);
});
