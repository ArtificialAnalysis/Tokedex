import { initializeAdminState } from '../compiled/admin-lifecycle.js';
// Two `keys set` writes to the SAME binding, overlapping in one process.
//
// The hazard: `custody.seal` mints the next credentialVersion from the CALLER'S
// state snapshot, and nothing between that snapshot and the durable write
// re-checks it. Two writers sealing from the same base state therefore mint the
// same version — the anti-resurrection AAD stops distinguishing their envelopes
// — and whichever write lands last on disk can end up with its plaintext never
// promoted into the in-process cache.
//
// DETERMINISTIC, following the rotate suite's read-after-ownership prior art:
// the competing writer is injected at an explicit seam and runs EXACTLY ONCE —
// after the first request's seal has completed, before that request may
// continue. No timers, no scheduling assumptions.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
import { testEnv } from '../test-env.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const MASTER = 'master-secret';
const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const BINDING = 'ANTHROPIC_API_KEY';

interface AuditRecord {
  readonly eventType: string;
  readonly correlation: { readonly operationId: string };
  readonly data: { readonly action: string; readonly outcome?: string; readonly reasonCode?: string };
}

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

for (const host of CONTROLLER_HOSTS) {
  describe(`control-plane API: concurrent same-binding credential sets (${host.name} controller)`, () => {
    it('returns a path-free 503 for a held real store lock, logs the recovery path for the operator, audits the failed mutation, and admits a retry after release', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'aa-gw-lock-timeout-'));
      const path = join(dir, 'config.json');
      const lockPath = `${path}.lock`;
      const value = 'timeout-credential-secret';
      const sentinel = 'fixture-owned-lock-sentinel';
      const custody = createCredentialCustody({}, { keyWrapper: () => new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:lock-timeout' }) });
      const initial = base();
      const store = createTestFileStore(path, BASE_ENV);
      await store.write(initial);
      const controller = host.create(initial, {
        baseEnv: BASE_ENV,
        resolveSealedKeys: (state) => custody.resolve(state),
      });
      const coordinator = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
      const operatorLog: string[] = [];
      const app = createControlPlaneApp({
        masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
        controller,
        env: BASE_ENV,
        persist: (next, options) => store.write(next, options),
        custody,
        coordinator,
        warn: (message) => operatorLog.push(message),
      });
      let lockHeld = false;
      try {
        const before = await readFile(path, 'utf8');
        // This fixture owns the sentinel. The production helper must leave a
        // foreign lock alone; only the fixture releases its own lock before retry.
        await writeFile(lockPath, sentinel, { mode: 0o600 });
        lockHeld = true;

        const response = await app.request(`/keys/${BINDING}`, authed('PUT', { value }));
        const body = (await response.json()) as { error: { message: string; type: string; code: string } };

        assert.equal(response.status, 503);
        assert.equal(body.error.type, 'api_error');
        assert.equal(body.error.code, 'ServiceUnavailable');
        assert.match(body.error.message, /configuration storage is busy/);
        assert.equal(response.headers.get('retry-after'), null, 'control-plane lock timeouts have no Retry-After policy');
        for (const forbidden of [value, path, lockPath]) {
          assert.equal(JSON.stringify(body).includes(forbidden), false, 'the response leaks a credential or local path');
        }
        assert.equal(operatorLog.length, 1, 'the timeout is logged once for the operator');
        assert.ok(operatorLog[0]!.includes(`delete ${lockPath} and retry`), `the operator log names the lock to recover: ${operatorLog[0]}`);
        assert.equal(operatorLog[0]!.includes(value), false, 'the operator log does not leak the credential');
        assert.equal(await readFile(path, 'utf8'), before, 'the refused mutation does not alter durable bytes');
        assert.equal(await readFile(lockPath, 'utf8'), sentinel, 'the timed-out writer never alters a sentinel it did not acquire');
        assert.deepEqual(controller.state(), initial, 'the refused candidate is never activated');
        assert.equal(custody.isBindingReady(controller.state(), BINDING), false, 'the rejected credential is not activated in custody');

        const records = (await coordinator.journal!.readAll()).map((entry) => entry.record as AuditRecord);
        assert.equal(records.length, 2, 'the real journal records the requested and failed outcome');
        assert.equal(records[0]!.eventType, 'control.change.requested');
        assert.equal(records[0]!.data.action, 'credential.set');
        assert.equal(records[1]!.eventType, 'control.change.completed');
        assert.equal(records[1]!.data.action, 'credential.set');
        assert.equal(records[1]!.data.outcome, 'failed');
        assert.equal(records[1]!.data.reasonCode, 'lock_timeout');
        assert.equal(records[0]!.correlation.operationId, records[1]!.correlation.operationId);
        const journalBytes = (await Promise.all((await readdir(join(dir, 'events')))
          .filter((name) => name.endsWith('.jsonl'))
          .map((name) => readFile(join(dir, 'events', name), 'utf8')))).join('\n');
        for (const forbidden of [value, path, lockPath]) {
          assert.equal(journalBytes.includes(forbidden), false, 'the audit record leaks a credential or local path');
        }

        await rm(lockPath);
        lockHeld = false;
        const retry = await app.request(`/keys/${BINDING}`, authed('PUT', { value }));
        assert.equal(retry.status, 200, await retry.text());
        assert.equal(operatorLog.length, 1, 'a successful retry logs nothing further');
        assert.equal(custody.resolveBinding(controller.state(), BINDING), value, 'only the successful retry activates the credential');
        const retryRecords = (await coordinator.journal!.readAll()).map((entry) => entry.record as AuditRecord);
        assert.equal(retryRecords.at(-2)!.eventType, 'control.change.requested');
        assert.equal(retryRecords.at(-1)!.eventType, 'control.change.completed');
        assert.equal(retryRecords.at(-1)!.data.outcome, 'committed');
        assert.equal(retryRecords.at(-2)!.correlation.operationId, retryRecords.at(-1)!.correlation.operationId);
      } finally {
        if (lockHeld) await rm(lockPath, { force: true });
        await coordinator.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('exhausts the concrete credential CAS after nine seals and discards without activation', async () => {
      const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:concrete-cas' });
      const custody = createCredentialCustody({}, { keyWrapper: () => kek });
      let seals = 0;
      let discards = 0;
      let persists = 0;
      const counted: CredentialCustody = {
        async seal(state, name, value) {
          const staged = await custody.seal(state, name, value);
          seals += 1;
          return {
            ...staged,
            discard() {
              discards += 1;
              staged.discard();
            },
          };
        },
        prime: (state) => custody.prime(state),
        resolve: (state) => custody.resolve(state),
        resolveBinding: (state, name) => custody.resolveBinding(state, name),
        isBindingReady: (state, name) => custody.isBindingReady(state, name),
        forget: (name) => custody.forget(name),
      };
      const initial = base();
      const controller = host.create(initial, {
        baseEnv: BASE_ENV,
        resolveSealedKeys: (state) => custody.resolve(state),
      });
      // The durable state keeps the controller's publication identity but advances
      // this binding's version. That lets the route's whole-store revision guard
      // pass and exercises the concrete credential guard that owns the bounded
      // retry/discard behavior.
      const advancedBinding = { ...initial, credentialVersions: { [BINDING]: 1 } };
      const app = createControlPlaneApp({
        masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
        controller,
        env: BASE_ENV,
        custody: counted,
        persist: async (_next, options) => {
          persists += 1;
          options?.guard?.(advancedBinding);
          assert.fail('the concrete credential guard must refuse every stale candidate');
        },
      });

      const response = await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-never-published' }));
      const body = (await response.json()) as { error: { message: string; type: string; code: string } };
      assert.equal(response.status, 409);
      assert.equal(body.error.type, 'invalid_request_error');
      assert.equal(body.error.code, 'write_conflict');
      assert.match(body.error.message, /written concurrently/);
      assert.match(body.error.message, /re-run the command/);
      assert.equal(body.error.message.includes('value-never-published'), false, 'the rejected credential must not reach the response');
      assert.equal(seals, 9, 'one initial attempt and eight bounded retries');
      assert.equal(discards, 9, 'every rejected staged envelope is discarded');
      assert.equal(persists, 9, 'every retry reaches the concrete credential CAS');
      assert.deepEqual(controller.state(), initial, 'no rejected credential candidate is activated');
      assert.equal(custody.resolve(controller.state())[BINDING], undefined, 'no rejected credential reaches the resolved custody cache');
    });

    it('interleaved sets advance the version twice and the durable envelope stays resolvable in-process', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'aa-gw-set-race-'));
      try {
        // A REAL file store, because the property under test is what reaches disk:
        // an in-memory persist array cannot lose a write to a colliding rename.
        const store = createTestFileStore(join(dir, 'config.json'), BASE_ENV);
        const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:set-race' });
        const custody = createCredentialCustody({}, { keyWrapper: () => kek });
        const replicaCustody = createCredentialCustody({}, { keyWrapper: () => kek });

        // THE SEAM. Armed with a competing operation, it fires exactly once: after
        // the next seal completes, the interloper runs TO COMPLETION before the
        // sealing request proceeds toward its own durable write. That is the
        // interleaving under test — both writers sealed from the same base state,
        // and the interloper's write became durable first.
        let seamRuns = 0;
        let interloper: (() => Promise<void>) | undefined;
        const seamed: CredentialCustody = {
          async seal(state, name, value) {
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

        // Establish the binding once, so the racing writers replace an existing
        // credential (both would compute the same successor of the same version).
        assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-0' }))).status, 200);
        assert.equal(credentialVersionOf(controller.state(), BINDING), 1);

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
        const res = await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-a' }));
        assert.equal(res.status, 200, 'the interleaved set must succeed');
        assert.equal(seamRuns, 1, 'the competing writer must have run exactly once');

        const durable = await store.read();
        assert.ok(durable !== undefined);

        // SYMPTOM 1 — a colliding version. Two successful replacements of a
        // version-1 binding must leave it at version 3; a binding still at 2 means
        // both writers minted the same version and one envelope now shares the
        // live AAD with a retired one.
        assert.equal(credentialVersionOf(durable, BINDING), 3, 'both sets minted the same credentialVersion');

        // The running controller and the durable file must agree on the outcome.
        assert.deepEqual(controller.state().sealedKeys?.[BINDING], durable.sealedKeys?.[BINDING]);
        assert.equal(credentialVersionOf(controller.state(), BINDING), credentialVersionOf(durable, BINDING));

        // SYMPTOM 2 — the durable envelope's plaintext must be resolvable in this
        // process, and it must be the value that envelope was sealed over — not
        // the other writer's, not the previous credential, not a fail-closed
        // refusal until reboot.
        const resolved = custody.resolve(controller.state());
        // A reboot (fresh custody over the same KEK) can only answer from disk;
        // it names the value the durable envelope actually holds.
        const rebooted = createCredentialCustody({}, { keyWrapper: () => kek });
        await rebooted.prime(durable);
        assert.equal(resolved[BINDING], rebooted.resolve(durable)[BINDING], 'the in-process cache disagrees with the durable envelope');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('a conflict this process cannot observe is reported, not retried forever', async () => {
      // The retry re-reads the CONTROLLER's state, which is in-memory and is
      // advanced only by this process's own `activate`. When the writer that
      // advanced the binding was another PROCESS — a CLI `keys set` beside a
      // running server, the case the compare-and-swap exists to cover — nothing
      // here ever observes it, so every retry mints the same version and the
      // guard refuses it again. That is a livelock, not contention: the request
      // never answers and the loop re-seals (a KEK wrap and a lock acquisition
      // each time) until the process dies. Bounded, it becomes an error an
      // operator can act on.
      const dir = await mkdtemp(join(tmpdir(), 'aa-gw-set-livelock-'));
      try {
        const path = join(dir, 'config.json');
        const store = createTestFileStore(path, BASE_ENV);
        const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:set-livelock' });
        const custody = createCredentialCustody({}, { keyWrapper: () => kek });

        // A breaker, so a regression HANGS THE TEST RUN for no longer than this.
        // It fires far above the bound, so tripping it is itself the failure.
        const BREAKER = 200;
        let seals = 0;
        const counted: CredentialCustody = {
          async seal(state, name, value) {
            seals += 1;
            if (seals > BREAKER) throw new Error(`livelocked: re-sealed ${seals} times without converging`);
            return custody.seal(state, name, value);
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
        const app = createControlPlaneApp({
          masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
          controller,
          env: BASE_ENV,
          persist: (next, options) => store.write(next, options),
          custody: counted,
        });

        assert.equal((await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-0' }))).status, 200);

        // ANOTHER PROCESS advances the binding on disk. This one holds its own
        // snapshot and never re-reads the file, so the version it mints is stale
        // for good.
        const durable = await store.read();
        assert.ok(durable !== undefined);
        await store.write(nextStoreState(durable, { ...durable, credentialVersions: { ...durable.credentialVersions, [BINDING]: 7 } }));

        const before = seals;
        const res = await app.request(`/keys/${BINDING}`, authed('PUT', { value: 'value-a' }));
        const body = (await res.json()) as { error: { message: string; type: string; code: string } };
        assert.equal(res.status, 409, 'the stale credential write is a client-visible write conflict');
        assert.equal(body.error.type, 'invalid_request_error');
        assert.equal(body.error.code, 'write_conflict');
        assert.match(body.error.message, /written concurrently/, 'the unwinnable conflict must be reported to the caller');
        assert.match(body.error.message, /reload the current state/, 'the refusal gives the one-shot CLI and HTTP caller a recovery action');
        assert.equal(body.error.message.includes('value-a'), false, 'the staged credential must not reach the response');
        assert.equal(seals - before, 1, 'the whole-store generation guard refuses this stale snapshot before a retry');

        // Refused means refused: the other process's version still stands.
        assert.equal(credentialVersionOf((await store.read()) as StoreState, BINDING), 7);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
}
