import { initializeAdminState } from '../compiled/admin-lifecycle.js';
// A whole-state, non-credential mutation racing a credential set.
//
// The hazard: every control-plane mutation persists the ENTIRE `StoreState`
// computed from its own snapshot. A `providers add` whose snapshot was read
// before a concurrent `keys set` landed re-publishes the superseded envelope
// together with its lower credentialVersion — reverting the set with no
// same-binding concurrency involved at all. The credential route's
// compare-and-swap cannot help: it constrains the credential writer, not the
// whole-state writer that clobbers it.
//
// DETERMINISTIC, following the same-binding race suite's seam discipline: the
// competing credential set is injected at an explicit seam and runs EXACTLY
// ONCE — after the provider mutation has taken its snapshot, before its write
// reaches the store, and TO COMPLETION (sealed, persisted, activated). No
// timers, no scheduling assumptions.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createControlPlaneApp } from './router.js';
import { createCredentialCustody, type CredentialCustody } from './credential-custody.js';
import { CONTROLLER_HOSTS } from './controller-hosts.fixtures.js';
import { createMutationCoordinator } from './mutation-coordinator.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { credentialVersionOf } from './operations.js';
import { initialStoreState, nextStoreState, type StoreState } from '../config/store-state.js';
import type { StoreWriteOptions } from '../config/store.js';
import { testEnv } from '../test-env.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const MASTER = 'master-secret';
const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const BINDING = 'ANTHROPIC_API_KEY';

function base(): StoreState {
  return initialStoreState(initializeAdminState({
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV) },
    },
  }, defaultTestAuthority()));
}

function authed(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { Authorization: `Bearer ${MASTER}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

type AuditRecord = { readonly eventType: string; readonly correlation: { readonly operationId: string; readonly requestId?: string }; readonly data: { readonly action: string; readonly outcome?: string; readonly reasonCode?: string } };

async function auditRecordsSince(coordinator: ReturnType<typeof createMutationCoordinator>, start: number): Promise<AuditRecord[]> {
  return (await coordinator.journal!.readAll()).slice(start).map((entry) => entry.record as AuditRecord);
}

async function auditRecordsBefore(coordinator: ReturnType<typeof createMutationCoordinator>, end: number): Promise<AuditRecord[]> {
  return (await coordinator.journal!.readAll()).slice(0, end).map((entry) => entry.record as AuditRecord);
}

// Every retried attempt of ONE incoming request shares one gateway-minted request
// id; an earlier, separate request carries a different one. Returns the id.
function assertOneRequest(records: ReadonlyArray<AuditRecord>, earlier: ReadonlyArray<AuditRecord>): string {
  const requestId = records[0]?.correlation.requestId;
  assert.ok(requestId !== undefined && requestId !== '', 'an HTTP mutation carries a request id');
  for (const record of records) assert.equal(record.correlation.requestId, requestId, 'every attempt of one request shares its request id');
  assert.ok(earlier.length > 0, 'the earlier request was audited');
  for (const record of earlier) {
    assert.ok(record.correlation.requestId !== undefined, 'the earlier HTTP request carries a request id');
    assert.notEqual(record.correlation.requestId, requestId, 'separate requests have separate request ids');
  }
  return requestId;
}

// The whole journal, as the bytes an operator would read, carries no credential.
function assertSecretFree(records: ReadonlyArray<AuditRecord>, secrets: ReadonlyArray<string>): void {
  const bytes = JSON.stringify(records);
  for (const secret of secrets) assert.equal(bytes.includes(secret), false, 'an audit record carries a credential');
}

function assertCredentialSetPairs(records: ReadonlyArray<AuditRecord>, outcomes: ReadonlyArray<'committed' | 'failed'>, action = 'credential.set'): void {
  assert.equal(records.length, outcomes.length * 2, 'each persistence attempt has one requested and one completed audit record');
  const seen = new Set<string>();
  for (let index = 0; index < outcomes.length; index += 1) {
    const requested = records[index * 2]!;
    const completed = records[index * 2 + 1]!;
    assert.equal(requested.eventType, 'control.change.requested');
    assert.equal(completed.eventType, 'control.change.completed');
    assert.equal(requested.data.action, action);
    assert.equal(completed.data.action, action);
    assert.match(requested.correlation.operationId, /\S/, 'the requested record has a nonempty operation id');
    assert.match(completed.correlation.operationId, /\S/, 'the completed record has a nonempty operation id');
    assert.equal(requested.correlation.operationId, completed.correlation.operationId, 'intent and terminal must share an operation id');
    assert.ok(!seen.has(requested.correlation.operationId), 'each retry is a distinct audited attempt');
    seen.add(requested.correlation.operationId);
    assert.equal(completed.data.outcome, outcomes[index]);
    if (outcomes[index] === 'failed') assert.equal(completed.data.reasonCode, 'write_conflict');
    else assert.equal(completed.data.reasonCode, undefined, 'a committed retry does not carry a failure reason');
  }
}

for (const host of CONTROLLER_HOSTS) {
  describe(`control-plane API: a whole-state write racing a credential set (${host.name} controller)`, () => {
    // Race a whole-state settings write against a credential change through commitLatest.
    // A setting that a stale candidate reverted would silently switch back.
    const wholeState = {
        label: 'an observability toggle',
        noun: 'observability toggle',
        action: 'observability.enable',
        path: '/observability',
        request: () => authed('PUT', { enabled: true }),
        landed: (state: StoreState) => state.config.server.observability?.enabled === true,
      };

    it(`${wholeState.label} whose snapshot predates a concurrent keys set cannot revert that set`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'aa-gw-state-race-'));
      const coordinator = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
      try {
        // A REAL file store, because the property under test is what reaches
        // disk: an in-memory persist array cannot lose a write to a colliding
        // rename.
        const store = createTestFileStore(join(dir, 'config.json'), BASE_ENV);
        const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:state-race' });
        const custody = createCredentialCustody({}, { keyWrapper: () => kek });
        const replicaCustody = createCredentialCustody({}, { keyWrapper: () => kek });

        // THE SEAM. Armed with the competing credential set, it fires exactly
        // once: when the provider mutation's write arrives here — its snapshot
        // already taken — the interloper runs to completion before that write may
        // proceed toward the store. Disarmed before it runs, so the interloper's
        // own persist passes straight through.
        let seamRuns = 0;
        let interloper: (() => Promise<void>) | undefined;
        const persist = async (next: StoreState, options?: StoreWriteOptions): Promise<void> => {
          if (interloper !== undefined) {
            const run = interloper;
            interloper = undefined;
            seamRuns += 1;
            await run();
          }
          await store.write(next, options);
        };

        const initial = base();
        await store.write(initial);
        const controller = host.create(initial, {
          baseEnv: BASE_ENV,
          resolveSealedKeys: (state) => custody.resolve(state),
        });
        const refresh = async (): Promise<void> => {
          const next = await store.read();
          assert.ok(next !== undefined);
          await custody.prime(next);
          controller.apply(next);
        };
        const app = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
          controller,
          env: BASE_ENV,
          persist,
          custody,
          refresh,
          coordinator,
        });

        // Establish the binding BEFORE arming the seam, so the interloping set
        // REPLACES an existing credential and the revert under test is
        // observable as a version moving backwards.
        assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-0' }))).status, 200);
        assert.equal(credentialVersionOf(controller.state(), BINDING), 1);
        const auditStart = (await coordinator.journal!.readAll()).length;

        const replicaState = await store.read();
        assert.ok(replicaState !== undefined);
        await replicaCustody.prime(replicaState);
        const replicaController = host.create(replicaState, {
          baseEnv: BASE_ENV,
          resolveSealedKeys: (current) => replicaCustody.resolve(current),
        });
        const replicaApp = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
          controller: replicaController,
          env: BASE_ENV,
          persist: (next, options) => store.write(next, options),
          custody: replicaCustody,
        });

        interloper = async () => {
          const res = await replicaApp.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-b' }));
          assert.equal(res.status, 200, 'the interloping set must succeed');
        };
        const res = await app.request(wholeState.path, wholeState.request());
        assert.equal(res.status, 200, `the interleaved ${wholeState.noun} must succeed: ${await res.clone().text()}`);
        assert.equal(seamRuns, 1, 'the competing set must have run exactly once');
        // The refused snapshot and its recomputation are two audited operations
        // of ONE request: the whole-state retry keeps the request id it minted.
        const attempts = await auditRecordsSince(coordinator, auditStart);
        assertCredentialSetPairs(attempts, ['failed', 'committed'], wholeState.action);
        assertOneRequest(attempts, await auditRecordsBefore(coordinator, auditStart));
        assertSecretFree(await auditRecordsSince(coordinator, 0), [MASTER, 'sk-test', 'value-0', 'value-b']);

        const durable = await store.read();
        assert.ok(durable !== undefined);

        // BOTH mutations must survive: the set's version advance…
        assert.equal(credentialVersionOf(durable, BINDING), 2, 'the whole-state write reverted the concurrent set');
        // …and the resource the whole-state write was actually about.
        assert.ok(wholeState.landed(durable), `the ${wholeState.noun} was lost`);

        // The running controller and the durable file must agree on the outcome.
        assert.deepEqual(controller.state().sealedKeys?.[BINDING], durable.sealedKeys?.[BINDING]);
        assert.equal(credentialVersionOf(controller.state(), BINDING), credentialVersionOf(durable, BINDING));

        // The durable envelope must be the one the set sealed: a reboot (fresh
        // custody over the same KEK) can only answer from disk, and it must
        // answer with the set's value — not the superseded credential.
        const rebooted = createCredentialCustody({}, { keyWrapper: () => kek });
        await rebooted.prime(durable);
        assert.equal(rebooted.resolve(durable)[BINDING], 'value-b', 'the durable envelope is the superseded one');
      } finally {
        await coordinator.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('a keys set whose snapshot predates a concurrent set of ANOTHER binding re-seals, and both credentials survive', async () => {
      // The credential CAS cannot see this conflict: it guards only the binding
      // being set, and the interloper set a DIFFERENT one. The whole-state write
      // would still revert the interloper, so the floor refuses it and the route's
      // retry re-seals from the post-activate state — one extra seal, no revert.
      const dir = await mkdtemp(join(tmpdir(), 'aa-gw-cross-binding-'));
      try {
        const store = createTestFileStore(join(dir, 'config.json'), BASE_ENV);
        const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:cross-binding' });
        const custody = createCredentialCustody({}, { keyWrapper: () => kek });
        const replicaCustody = createCredentialCustody({}, { keyWrapper: () => kek });
        const OTHER = 'MISTRAL_API_KEY';

        // THE SEAM, at `seal` like the same-binding suite: it fires exactly once,
        // after the racing set's seal has completed — its snapshot and minted
        // version fixed — and the interloper runs TO COMPLETION before that set
        // may continue toward its durable write. Seal calls are counted so the
        // re-seal (rather than a blind republish of the refused state) is pinned.
        let seamRuns = 0;
        let seals = 0;
        let interloper: (() => Promise<void>) | undefined;
        const seamed: CredentialCustody = {
          async seal(state, name, value) {
            seals += 1;
            const staged = await custody.seal(state, name, value);
            if (interloper !== undefined) {
              const run = interloper;
              interloper = undefined;
              seamRuns += 1;
              await run();
            }
            return staged;
          },
          prime: (state) => custody.prime(state),
          resolve: (state) => custody.resolve(state),
          resolveBinding: (state, name) => custody.resolveBinding(state, name),
          isBindingReady: (state, name) => custody.isBindingReady(state, name),
          forget: (name) => custody.forget(name),
        };

        const initial = base();
        await store.write(initial);
        const controller = host.create(initial, {
          baseEnv: BASE_ENV,
          resolveSealedKeys: (state) => custody.resolve(state),
        });
        const refresh = async (): Promise<void> => {
          const next = await store.read();
          assert.ok(next !== undefined);
          await custody.prime(next);
          controller.apply(next);
        };
        const app = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
          controller,
          env: BASE_ENV,
          persist: (next, options) => store.write(next, options),
          custody: seamed,
          refresh,
        });

        // Establish BOTH bindings before arming the seam, so each racing set is a
        // replacement and the revert under test would be a version regression.
        assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-a1' }))).status, 200);
        assert.equal((await app.request(`/keys/${OTHER}`, authed('PUT', { value: 'value-o1' }))).status, 200);

        const replicaState = await store.read();
        assert.ok(replicaState !== undefined);
        await replicaCustody.prime(replicaState);
        const replicaController = host.create(replicaState, {
          baseEnv: BASE_ENV,
          resolveSealedKeys: (current) => replicaCustody.resolve(current),
        });
        const replicaApp = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
          controller: replicaController,
          env: BASE_ENV,
          persist: (next, options) => store.write(next, options),
          custody: replicaCustody,
        });

        interloper = async () => {
          const res = await replicaApp.request(`/keys/${OTHER}`, authed('PUT', { value: 'value-o2' }));
          assert.equal(res.status, 200, 'the interloping set must succeed');
        };
        const sealsBefore = seals;
        const res = await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-a2' }));
        assert.equal(res.status, 200, 'the interleaved set must succeed');
        assert.equal(seamRuns, 1, 'the competing set must have run exactly once');
        // The primary replica seals twice: its first candidate, then its re-seal
        // after refreshing the other replica's durable write. (The interloper
        // seals through its own custody instance.) One would republish stale
        // state; more would mean the bounded retry spun.
        assert.equal(seals - sealsBefore, 2, 'the losing replica must re-seal exactly once');

        const durable = await store.read();
        assert.ok(durable !== undefined);

        assert.equal(credentialVersionOf(durable, BINDING), 2, 'the racing set lost its own advance');
        assert.equal(credentialVersionOf(durable, OTHER), 2, 'the interloping set was reverted');

        // The running controller and the durable file must agree on both rows.
        assert.deepEqual(controller.state().sealedKeys?.[BINDING], durable.sealedKeys?.[BINDING]);
        assert.deepEqual(controller.state().sealedKeys?.[OTHER], durable.sealedKeys?.[OTHER]);

        // In-process cache and durable envelopes must resolve to the same values,
        // and they must be the values each set sealed (cache-after-commit held
        // through the discard/re-seal path).
        const resolved = custody.resolve(controller.state());
        const rebooted = createCredentialCustody({}, { keyWrapper: () => kek });
        await rebooted.prime(durable);
        const fromDisk = rebooted.resolve(durable);
        assert.equal(fromDisk[BINDING], 'value-a2', 'the durable envelope is not the racing set’s value');
        assert.equal(fromDisk[OTHER], 'value-o2', 'the durable envelope is not the interloping set’s value');
        assert.equal(resolved[BINDING], fromDisk[BINDING], 'the in-process cache disagrees with the durable envelope');
        assert.equal(resolved[OTHER], fromDisk[OTHER], 'the in-process cache disagrees with the durable envelope');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('a stale handle cannot resurrect a binding deleted by another handle', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'aa-gw-delete-race-'));
      try {
        const path = join(dir, 'config.json');
        const store = createTestFileStore(path, BASE_ENV);
        const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:delete-race' });
        const custody = createCredentialCustody({}, { keyWrapper: () => kek });
        const replicaCustody = createCredentialCustody({}, { keyWrapper: () => kek });
        const initial = base();
        await store.write(initial);
        const controller = host.create(initial, { baseEnv: BASE_ENV, resolveSealedKeys: (state) => custody.resolve(state) });
        const app = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), controller, env: BASE_ENV,
          persist: (next, options) => store.write(next, options), custody,
        });
        assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-before-delete' }))).status, 200);

        // The second handle deletes through the real control-plane path. The first
        // handle deliberately has no refresh seam, modelling a stale gateway.
        const secondHandle = createTestFileStore(path, BASE_ENV);
        const replicaState = await secondHandle.read();
        assert.ok(replicaState !== undefined);
        await replicaCustody.prime(replicaState);
        const replicaController = host.create(replicaState, { baseEnv: BASE_ENV, resolveSealedKeys: (state) => replicaCustody.resolve(state) });
        const replicaApp = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), controller: replicaController, env: BASE_ENV,
          persist: (next, options) => secondHandle.write(next, options), custody: replicaCustody,
        });
        assert.equal((await replicaApp.request(`/keys/${BINDING}`, authed('DELETE'))).status, 200, 'the second handle deletes the durable binding');

        const bytesBeforeRefusal = await readFile(path, 'utf8');
        const response = await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-loser' }));
        const body = (await response.json()) as { error: { message: string; code: string } };
        assert.equal(response.status, 409);
        assert.equal(body.error.code, 'write_conflict');
        assert.equal(body.error.message.includes('value-loser'), false, 'the losing plaintext does not reach the response');
        assert.equal(await readFile(path, 'utf8'), bytesBeforeRefusal, 'the refused stale writer changed durable bytes');

        const durable = await store.read();
        assert.ok(durable !== undefined);
        assert.equal(durable.sealedKeys?.[BINDING], undefined, 'the stale candidate resurrected the deleted envelope');
        assert.equal(credentialVersionOf(durable, BINDING), 1, 'the deletion retained the monotonic version floor');
        assert.equal(custody.resolve(controller.state())[BINDING], 'value-before-delete', 'the rejected candidate activated in the stale handle');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`a stale credential-set candidate with a higher version re-seals after a concurrent ${wholeState.noun}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'aa-gw-key-provider-inverse-'));
      let coordinator: ReturnType<typeof createMutationCoordinator> | undefined;
      try {
        const path = join(dir, 'config.json');
        const store = createTestFileStore(path, BASE_ENV);
        const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:key-provider-inverse' });
        const custody = createCredentialCustody({}, { keyWrapper: () => kek });
        const replicaCustody = createCredentialCustody({}, { keyWrapper: () => kek });
        coordinator = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
        let seals = 0;
        let interloper: (() => Promise<void>) | undefined;
        const seamed: CredentialCustody = {
          async seal(state, name, value) {
            seals += 1;
            const staged = await custody.seal(state, name, value);
            if (interloper !== undefined) {
              const run = interloper;
              interloper = undefined;
              await run();
            }
            return staged;
          },
          prime: (state) => custody.prime(state), resolve: (state) => custody.resolve(state),
          resolveBinding: (state, name) => custody.resolveBinding(state, name),
          isBindingReady: (state, name) => custody.isBindingReady(state, name), forget: (name) => custody.forget(name),
        };
        const initial = base();
        await store.write(initial);
        const controller = host.create(initial, { baseEnv: BASE_ENV, resolveSealedKeys: (state) => custody.resolve(state) });
        const refresh = async (): Promise<void> => {
          const current = await store.read();
          assert.ok(current !== undefined);
          await custody.prime(current);
          controller.apply(current);
        };
        const app = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), controller, env: BASE_ENV,
          persist: (next, options) => store.write(next, options), custody: seamed, refresh, coordinator,
        });
        assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-v1' }))).status, 200);
        const auditStart = (await coordinator.journal!.readAll()).length;
        const replicaStore = createTestFileStore(path, BASE_ENV);
        const replicaState = (await replicaStore.read())!;
        await replicaCustody.prime(replicaState);
        const replicaController = host.create(replicaState, { baseEnv: BASE_ENV, resolveSealedKeys: (state) => replicaCustody.resolve(state) });
        const replica = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), controller: replicaController, env: BASE_ENV,
          persist: (next, options) => replicaStore.write(next, options), custody: replicaCustody,
        });
        interloper = async () => {
          const response = await replica.request(wholeState.path, wholeState.request());
          assert.equal(response.status, 200);
        };
        const before = seals;
        assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-v2' }))).status, 200);
        assert.equal(seals - before, 2, 'the stale higher-version candidate was discarded and re-sealed once');
        const attempts = await auditRecordsSince(coordinator, auditStart);
        assertCredentialSetPairs(attempts, ['failed', 'committed']);
        assertOneRequest(attempts, await auditRecordsBefore(coordinator, auditStart));
        assertSecretFree(await auditRecordsSince(coordinator, 0), [MASTER, 'sk-test', 'value-v1', 'value-v2']);
        const durable = (await store.read())!;
        assert.equal(credentialVersionOf(durable, BINDING), 2);
        assert.ok(wholeState.landed(durable), `the stale credential candidate reverted the ${wholeState.noun}`);
        const rebooted = createCredentialCustody({}, { keyWrapper: () => kek });
        await rebooted.prime(durable);
        assert.equal(rebooted.resolve(durable)[BINDING], 'value-v2');
      } finally {
        await coordinator?.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('a second-handle noncredential generation conflict audits every bounded stale credential attempt', async () => {
      for (const scenario of [
        { name: 'without refresh', attempts: 1, refreshes: 0 },
        { name: 'with a nonconverging refresh hook', attempts: 9, refreshes: 8 },
      ]) {
        const dir = await mkdtemp(join(tmpdir(), 'aa-gw-second-handle-generation-'));
        const coordinator = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
        try {
          const path = join(dir, 'config.json');
          const store = createTestFileStore(path, BASE_ENV);
          const kek = new InMemoryKeyWrapper({ kekId: `urn:tokedex:test-kek:second-handle-generation:${scenario.name}` });
          const custody = createCredentialCustody({}, { keyWrapper: () => kek });
          const BREAKER = 200;
          let persists = 0;
          let refreshes = 0;
          const controller = host.create(base(), { baseEnv: BASE_ENV, resolveSealedKeys: (state) => custody.resolve(state) });
          await store.write(controller.state());
          const refresh = scenario.refreshes === 0 ? undefined : async (): Promise<void> => { refreshes += 1; };
          const app = createControlPlaneApp({
            masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), controller, env: BASE_ENV, custody, coordinator,
            persist: async (next, options) => {
              persists += 1;
              if (persists > BREAKER) throw new Error(`livelocked: persisted ${persists} stale credential candidates`);
              await store.write(next, options);
            },
            ...(refresh === undefined ? {} : { refresh }),
          });
          assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-v1' }))).status, 200);
          const auditStart = (await coordinator.journal!.readAll()).length;
          const secondHandle = createTestFileStore(path, BASE_ENV);
          const beforeWinner = (await secondHandle.read())!;
          await secondHandle.write(nextStoreState(beforeWinner, {
            ...beforeWinner,
            config: { ...beforeWinner.config, upstreamErrorMessages: false },
          }));
          const bytesBeforeRefusal = await readFile(path, 'utf8');
          const before = persists;
          // A client-supplied request id is never adopted: the gateway mints its own.
          const clientRequestId = 'client-request-id-sentinel';
          const loser = authed('PUT', { value: 'value-loser' });
          const response = await app.request(`/keys/${BINDING}`, { ...loser, headers: { ...(loser.headers as Record<string, string>), 'X-Request-Id': clientRequestId } });
          const body = (await response.json()) as { error: { code: string; message: string } };
          assert.equal(response.status, 409, scenario.name);
          assert.equal(body.error.code, 'write_conflict');
          assert.match(body.error.message, /reload the current state/);
          assert.equal(body.error.message.includes('value-loser'), false);
          assert.equal(persists - before, scenario.attempts, `${scenario.name} persistence attempts`);
          assert.equal(refreshes, scenario.refreshes, `${scenario.name} refresh attempts`);
          const attempts = await auditRecordsSince(coordinator, auditStart);
          assertCredentialSetPairs(attempts, Array<'failed'>(scenario.attempts).fill('failed'));
          const requestId = assertOneRequest(attempts, await auditRecordsBefore(coordinator, auditStart));
          assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u, 'the request id is a gateway-minted UUID');
          assertSecretFree(await auditRecordsSince(coordinator, 0), [MASTER, 'sk-test', 'value-v1', 'value-loser', clientRequestId]);
          assert.equal(await readFile(path, 'utf8'), bytesBeforeRefusal, 'the refused credential candidate changed durable bytes');
          const durable = (await store.read())!;
          assert.equal(durable.config.upstreamErrorMessages, false);
          assert.equal(credentialVersionOf(durable, BINDING), 1, 'the noncredential winner did not alter the credential floor');
          assert.equal(custody.resolve(controller.state())[BINDING], 'value-v1', 'the losing candidate activated in memory');
        } finally {
          await coordinator.close();
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    it('a conflict this process cannot observe is reported with recovery guidance, not retried forever', async () => {
      // The retry recomputes from the CONTROLLER's state — in-memory, advanced
      // only by this process's own activate. When the writer that advanced the
      // binding was another PROCESS (a CLI `keys set` beside a running server),
      // nothing here ever observes it: every recomputed snapshot carries the same
      // stale version and the floor refuses it again. Bounded, that becomes an
      // error whose message is the operator's whole recovery — never a silent
      // revert, and never an unexplained failure.
      const dir = await mkdtemp(join(tmpdir(), 'aa-gw-state-conflict-'));
      const coordinator = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
      try {
        const store = createTestFileStore(join(dir, 'config.json'), BASE_ENV);
        const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:state-conflict' });
        const custody = createCredentialCustody({}, { keyWrapper: () => kek });

        // A breaker, so a regression to unbounded retrying fails fast instead of
        // hanging the run. It sits far above the bound, so tripping it is itself
        // the failure.
        const BREAKER = 200;
        let persists = 0;
        const persist = async (next: StoreState, options?: StoreWriteOptions): Promise<void> => {
          persists += 1;
          if (persists > BREAKER) throw new Error(`retried forever: ${persists} persists without converging`);
          await store.write(next, options);
        };

        const initial = base();
        await store.write(initial);
        const controller = host.create(initial, {
          baseEnv: BASE_ENV,
          resolveSealedKeys: (state) => custody.resolve(state),
        });
        const app = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
          controller,
          env: BASE_ENV,
          persist,
          custody,
          coordinator,
        });

        assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-0' }))).status, 200);
        const auditStart = (await coordinator.journal!.readAll()).length;

        // ANOTHER PROCESS advances the binding on disk. This one holds its own
        // snapshot and never re-reads the file, so every recomputed state is
        // stale for good.
        const durable = await store.read();
        assert.ok(durable !== undefined);
        await store.write(nextStoreState(durable, { ...durable, credentialVersions: { ...durable.credentialVersions, [BINDING]: 7 } }));

        const before = persists;
        const res = await app.request(wholeState.path, wholeState.request());
        const body = (await res.json()) as { error: { message: string; type: string; code: string } };
        assert.equal(res.status, 409, 'a refused whole-state write is an HTTP conflict');
        assert.equal(body.error.type, 'invalid_request_error');
        assert.equal(body.error.code, 'write_conflict');
        assert.match(body.error.message, /written concurrently/, 'the unwinnable conflict must be reported to the caller');
        assert.match(body.error.message, /restart the gateway/, 'the report must tell the operator what to do');
        for (const secret of [MASTER, 'sk-test', 'value-0']) {
          assert.equal(JSON.stringify(body).includes(secret), false, 'the conflict response must not echo credentials');
        }
        assert.ok(persists - before < BREAKER, `persisted ${persists - before} times before giving up`);
        // With no refresh seam the whole-state snapshot CAS refuses once and is
        // not retried; that single refused attempt is still audited under the
        // request's id.
        assert.equal(persists - before, 1, 'a no-refresh refusal is not retried');
        const attempts = await auditRecordsSince(coordinator, auditStart);
        assertCredentialSetPairs(attempts, ['failed'], wholeState.action);
        assertOneRequest(attempts, await auditRecordsBefore(coordinator, auditStart));
        assertSecretFree(await auditRecordsSince(coordinator, 0), [MASTER, 'sk-test', 'value-0']);

        // Refused means refused: the other process's version still stands, and
        // the resource this write was about did not land half-way.
        const after = await store.read();
        assert.ok(after !== undefined);
        assert.equal(credentialVersionOf(after, BINDING), 7);
        assert.ok(!wholeState.landed(after));
      } finally {
        await coordinator.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
}
