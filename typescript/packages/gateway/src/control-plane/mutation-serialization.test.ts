import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { Hono } from 'hono';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { CONTROLLER_HOSTS } from './controller-hosts.fixtures.js';
import { createControlPlaneApp } from './router.js';
import { masterGatedRoot } from './master-gated.fixtures.js';
import { testCredentialCustody } from './credential-custody.fixtures.js';
import type { CredentialCustody } from './credential-custody.js';
import { createMutationSerialiser } from './mutation-serialiser.js';
import type { StoreState } from '../config/store-state.js';
import type { StoreWriteOptions } from '../config/store.js';
import { testEnv } from '../test-env.fixtures.js';

const ENV = testEnv({ OPENAI_API_KEY: 'test-key' });

function state(): StoreState {
  return {
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) },
    },
  };
}

function credentialWrite(name: string, headers: Record<string, string> = {}): [string, RequestInit] {
  return [`/control/keys/${name}`, {
    method: 'PUT',
    headers: { authorization: 'Bearer master', 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ value: `value-of-${name}` }),
  }];
}

function keyRequest(method: 'PUT' | 'DELETE', value?: string): RequestInit {
  return {
    method,
    headers: { authorization: 'Bearer master', ...(value === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(value === undefined ? {} : { body: JSON.stringify({ value }) }),
  };
}

async function mustRemainPending(promise: Promise<unknown>, timeoutMs = 100): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    promise.then(() => 'settled' as const),
    new Promise<'pending'>((resolve) => { timer = setTimeout(() => resolve('pending'), timeoutMs); }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  assert.equal(result, 'pending');
}

for (const host of CONTROLLER_HOSTS) {
  describe(`control-plane local mutation serialization (${host.name} controller)`, () => {
    for (const firstMethod of ['PUT', 'DELETE'] as const) {
      it(`${firstMethod} racing a following key mutation preserves custody and subsequent writes`, async () => {
        const initial = state();
        const custody = testCredentialCustody();
        const controller = host.create(initial, {
          baseEnv: ENV,
          resolveSealedKeys: (current) => custody.resolve(current),
        });
        let durable = initial;
        let pause = false;
        let entered!: () => void;
        let release!: () => void;
        let queued!: () => void;
        const atPersist = new Promise<void>((resolve) => { entered = resolve; });
        const allowPersist = new Promise<void>((resolve) => { release = resolve; });
        const secondQueued = new Promise<void>((resolve) => { queued = resolve; });
        const serialiser = createMutationSerialiser();
        let submissions = 0;
        let starts = 0;
        const control = createControlPlaneApp({
          controller,
          masterKeyVerifier: initial.config.server.masterKeyVerifier,
          env: ENV,
          custody,
          mutationSerialiser: {
            run(operation) {
              submissions += 1;
              const result = serialiser.run(() => {
                starts += 1;
                return operation();
              });
              // Explicit queue-entry seam: the competing request has reached
              // the transaction boundary, not merely started parsing its body.
              if (submissions === 3) queued();
              return result;
            },
          },
          persist: async (next, options?: StoreWriteOptions) => {
            options?.guard?.(durable);
            if (pause) {
              pause = false;
              // PUT has already staged and prepared its candidate here. Without
              // the FIFO, DELETE can forget it before this write becomes durable.
              entered();
              await allowPersist;
            }
            durable = next;
          },
        });
        const path = '/keys/CUSTOM_API_KEY';
        assert.equal((await control.request(path, keyRequest('PUT', 'original'))).status, 200);
        pause = true;
        const first = control.request(path, keyRequest(firstMethod, firstMethod === 'PUT' ? 'replacement' : undefined));
        await atPersist;
        const secondMethod = firstMethod === 'PUT' ? 'DELETE' : 'PUT';
        const second = control.request(path, keyRequest(secondMethod, secondMethod === 'PUT' ? 'replacement' : undefined));
        try {
          await secondQueued;
          assert.equal(starts, 2, 'the competing mutation must not enter while the first candidate is in flight');
        } finally {
          release();
        }
        assert.equal((await first).status, 200);
        assert.equal((await second).status, 200);
        assert.equal(controller.state(), durable);
        if (secondMethod === 'PUT') {
          assert.equal(custody.resolve(durable).CUSTOM_API_KEY, 'replacement');
        } else {
          assert.equal(durable.sealedKeys?.CUSTOM_API_KEY, undefined);
          assert.equal(custody.resolve(durable).CUSTOM_API_KEY, undefined);
        }

        // Exercise prepare again, not just the two HTTP responses: the original
        // bug returned success, then fail-closed on unrelated later mutations.
        assert.equal((await control.request('/keys/OTHER_API_KEY', keyRequest('PUT', 'other'))).status, 200);
        assert.equal((await control.request(path, keyRequest('PUT', 'final'))).status, 200);
        assert.equal(controller.state(), durable);
        assert.equal(custody.resolve(durable).CUSTOM_API_KEY, 'final');
        assert.equal(custody.resolve(durable).OTHER_API_KEY, 'other');
      });
    }

    it('serializes competing HTTP credential writes through derive, persist, and activation', async () => {
      const initial = state();
      const controller = host.create(initial, { baseEnv: ENV });
      const custody = testCredentialCustody();
      let durable = initial;
      let writes = 0;
      let entered!: () => void;
      let release!: () => void;
      let secondEntered!: () => void;
      let secondPersisted!: () => void;
      const firstPersisted = new Promise<void>((resolve) => { entered = resolve; });
      const allowFirst = new Promise<void>((resolve) => { release = resolve; });
      const secondReachedControl = new Promise<void>((resolve) => { secondEntered = resolve; });
      const secondReachedPersist = new Promise<void>((resolve) => { secondPersisted = resolve; });
      const control = createControlPlaneApp({
        controller,
        masterKeyVerifier: initial.config.server.masterKeyVerifier,
        env: ENV,
        custody,
        persist: async (next, options?: StoreWriteOptions) => {
          writes += 1;
          options?.guard?.(durable);
          if (writes === 1) {
            entered();
            await allowFirst;
          }
          if (writes === 2) secondPersisted();
          durable = next;
        },
      });
      const assembled = masterGatedRoot(controller, control, { verifier: initial.config.server.masterKeyVerifier, env: ENV });
      const app = new Hono();
      app.use('/control/*', async (c, next) => {
        if (c.req.header('x-test-second') === '1') secondEntered();
        await next();
      });
      app.route('/', assembled);

      const first = app.request(...credentialWrite('FIRST_API_KEY'));
      await firstPersisted;
      const second = app.request(...credentialWrite('SECOND_API_KEY', { 'x-test-second': '1' }));
      await secondReachedControl;
      await mustRemainPending(secondReachedPersist);
      assert.equal(writes, 1, 'the second request must not derive or persist while the first transaction is incomplete');

      release();
      assert.equal((await first).status, 200);
      assert.equal((await second).status, 200);

      assert.equal(writes, 2);
      assert.deepEqual(Object.keys(durable.sealedKeys ?? {}).sort(), ['FIRST_API_KEY', 'SECOND_API_KEY'], 'neither write may overwrite the other');
      assert.equal(controller.state(), durable, 'the active state must be the same state that was durably published last');
    });

    it('releases the queue after a durable failure without activating its candidate', async () => {
      const initial = state();
      const controller = host.create(initial, { baseEnv: ENV });
      const custody = testCredentialCustody();
      let durable = initial;
      let writes = 0;
      const control = createControlPlaneApp({
        controller,
        masterKeyVerifier: initial.config.server.masterKeyVerifier,
        env: ENV,
        custody,
        persist: (next, options?: StoreWriteOptions) => {
          writes += 1;
          options?.guard?.(durable);
          if (writes === 1) throw new Error('simulated durable failure');
          durable = next;
        },
      });
      const app = masterGatedRoot(controller, control, { verifier: initial.config.server.masterKeyVerifier, env: ENV });

      assert.equal((await app.request(...credentialWrite('FIRST_API_KEY'))).status, 500);
      assert.equal(controller.state(), initial, 'failed persistence must not publish a new state');

      const recovered = await app.request(...credentialWrite('FIRST_API_KEY'));
      assert.equal(recovered.status, 200, 'a failed item must not poison later mutations');
      assert.equal(controller.state(), durable);
      assert.ok(durable.sealedKeys?.FIRST_API_KEY !== undefined);
    });

    it('keeps credential cache finalizers inside the same FIFO as a following key write', async () => {
      const initial = state();
      const controller = host.create(initial, { baseEnv: ENV });
      const baseCustody = testCredentialCustody();
      const events: string[] = [];
      const custody: CredentialCustody = {
        seal: async (current, name, value) => {
          events.push(`seal:${name}`);
          return baseCustody.seal(current, name, value);
        },
        prime: (current) => baseCustody.prime(current),
        resolve: (current) => baseCustody.resolve(current),
        resolveBinding: (current, name) => baseCustody.resolveBinding(current, name),
        isBindingReady: (current, name) => baseCustody.isBindingReady(current, name),
        forget: (name) => {
          events.push(`forget:${name}`);
          baseCustody.forget(name);
        },
      };
      let durable = initial;
      let blockDelete = false;
      let entered!: () => void;
      let release!: () => void;
      const deleting = new Promise<void>((resolve) => { entered = resolve; });
      const allowDelete = new Promise<void>((resolve) => { release = resolve; });
      const control = createControlPlaneApp({
        controller,
        masterKeyVerifier: initial.config.server.masterKeyVerifier,
        env: ENV,
        custody,
        persist: async (next, options?: StoreWriteOptions) => {
          options?.guard?.(durable);
          if (blockDelete) {
            blockDelete = false;
            entered();
            await allowDelete;
          }
          durable = next;
        },
      });

      assert.equal((await control.request('/keys/CUSTOM_API_KEY', keyRequest('PUT', 'first'))).status, 200);
      events.length = 0;
      blockDelete = true;
      const deleted = control.request('/keys/CUSTOM_API_KEY', keyRequest('DELETE'));
      await deleting;
      const replacement = control.request('/keys/CUSTOM_API_KEY', keyRequest('PUT', 'second'));
      await Promise.resolve();
      assert.deepEqual(events, [], 'the following write must wait before even sealing a candidate');

      release();
      assert.equal((await deleted).status, 200);
      assert.equal((await replacement).status, 200);
      assert.deepEqual(events, ['forget:CUSTOM_API_KEY', 'seal:CUSTOM_API_KEY']);
      assert.equal(controller.state(), durable);
    });
  });
}
