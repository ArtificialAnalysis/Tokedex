// The pepper every replica sharing an access store is held to: once the
// store holds a password, a replica whose pepper differs from the one the
// store records is refused at boot; replicas that share the pepper boot and
// accept each other's passwords; while no password exists the pepper goes to
// the replica that boots last, and one that lost it answers 503 rather than
// a wrong password; a refused boot writes nothing; a password, from the
// moment it is hashed, pins the pepper it is made under, whatever other
// replicas boot meanwhile; and a pepper lost for good is replaced under a new
// version.
//
// Replicas run in process over one in-memory store: the first is the full
// harness (its control plane issues reset links), each other one an access
// runtime booted as a database-backed gateway is, with its `/auth` plane
// mounted behind its gate.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { Hono } from 'hono';
import { GatewayError } from '@tokedex/engine';
import { createInMemoryAccessStore, type AccessStore, type AccessWriteOp } from '@tokedex/ports';
import { workspacesComposition } from '../access.fixtures.js';
import { AccessApiError } from '../contract/index.js';
import { ADMIN_USER, ENV, MASTER_VERIFIER, MEMBER_USER, ORIGIN, PLANE_ENV, T0, TEST_SCRYPT, accessHarness, seedIdentity, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { createAccessControlPlane } from '../control-plane.js';
import { bootAccessAuthority, startAccessRuntime } from '../runtime.js';
import type { IdentityContext } from './context.js';
import { JSON_POST, errorCode, json, masterPage, passwordLogin } from './identity.fixtures.js';
import { PASSWORD_PEPPER_FILE, parsePepperRing } from './password-pepper.js';
import { PEPPER_CHECK_KIND, bindPepper, pepperCheck, type PepperBinding } from './pepper-binding.js';
import { PAIR_FREE_FAILURES } from './throttle.js';

const MO = 'mo@example.test';
const SAM = 'sam@example.test';
const PASSWORD = 'mo picked this passphrase';
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const D = 'd'.repeat(64);
const E = 'e'.repeat(64);

/** The plane env with `pepper` as the variable, or, with `{ dir }`, no variable and the pepper file in `dir`. */
function planeEnv(pepper: string | { readonly dir: string }): Record<string, string> {
  const { TOKEDEX_PASSWORD_PEPPER: _explicit, ...rest } = PLANE_ENV;
  return typeof pepper === 'string' ? { ...rest, TOKEDEX_PASSWORD_PEPPER: pepper } : { ...rest, TOKEDEX_VERIFIER_ROOT_DIR: pepper.dir };
}

interface Replica {
  readonly warnings: readonly string[];
  readonly identity: IdentityContext;
  /** POST a JSON body to this replica's `/auth/v1` plane. */
  auth(path: string, body: Record<string, unknown>): Promise<Response>;
  close(): Promise<void>;
}

/** Another replica over `store`, booted as a database-backed gateway is, under `env`. */
async function replicaOver(store: AccessStore, env: Record<string, string>, clock: () => number = () => T0, peer: () => string | undefined = () => undefined): Promise<Replica> {
  const warnings: string[] = [];
  const boot = await bootAccessAuthority(workspacesComposition(store), clock(), { clock, warn: () => undefined });
  const runtime = await startAccessRuntime(boot, { env: ENV, shared: true, pollIntervalMs: 2_000, manualPolls: true, now: clock, warn: (message) => warnings.push(message) });
  try {
    const plane = await createAccessControlPlane(runtime, {
      masterKeyVerifier: MASTER_VERIFIER,
      env,
      bindHost: '127.0.0.1',
      catalogue: () => undefined,
      now: clock,
      warn: (message) => warnings.push(message),
      peer,
      identity: { scrypt: TEST_SCRYPT, sleep: async () => undefined },
    });
    const app = new Hono();
    app.use('/auth/*', plane.auth.gate);
    app.route('/auth', plane.auth.app);
    return {
      warnings,
      identity: plane.identity,
      auth: async (path, body) => app.request(`${ORIGIN}/auth/v1/${path}`, { method: 'POST', headers: JSON_POST, body: JSON.stringify(body) }),
      close: () => runtime.close(),
    };
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

/** A replica over the harness's store, on its clock and peer. */
function replicaOf(harness: AccessHarness, env: Record<string, string>, store: AccessStore = harness.store): Promise<Replica> {
  return replicaOver(store, env, () => harness.now, () => harness.peer);
}

/** Mo's reset link, issued by an administrator on the harness: the token its URL carries. */
async function resetToken(harness: AccessHarness): Promise<string> {
  const admin = await signIn(harness, ADMIN_USER);
  const issued = await harness.request(`/control/v1/users/${MEMBER_USER}/password-reset`, { method: 'POST', headers: admin, body: '{}' });
  assert.equal(issued.status, 201, await issued.clone().text());
  const url = String((await json(issued))['url']);
  return url.slice(url.indexOf('#reset=') + '#reset='.length);
}

/** An invite to the member role, issued by an administrator on the harness: the token its URL carries. */
async function inviteToken(harness: AccessHarness): Promise<string> {
  const created = await harness.request('/control/v1/invites', { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: JSON.stringify({ target: { role: 'member' } }) });
  assert.equal(created.status, 201, await created.clone().text());
  const url = String((await json(created))['url']);
  return url.slice(url.indexOf('#invite=') + '#invite='.length);
}

function completeReset(harness: AccessHarness, token: string): Promise<Response> {
  return harness.request('/auth/v1/reset/complete', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, password: PASSWORD }) });
}

async function storedPhc(store: AccessStore): Promise<string | undefined> {
  const credential = await store.getEntity('identity', 'credential', MEMBER_USER);
  return (credential?.body['password'] as { phc: string } | null | undefined)?.phc;
}

/** Mo's password hashed by `replica` and stored, as a password set there would be. */
async function storePassword(store: AccessStore, replica: Replica): Promise<void> {
  const hashed = await replica.identity.hasher.hash(PASSWORD);
  const at = new Date(T0).toISOString();
  await store.commit(`password-${Math.random()}`, [{
    op: 'put_entity',
    entity: {
      namespace: 'identity', kind: 'credential', id: MEMBER_USER, uniqueKey: null, parentId: null, status: null,
      body: { password: { phc: hashed.phc, pepperVersion: hashed.pepperVersion, setAt: T0 }, reset: null },
      createdAt: at, updatedAt: at, deletedAt: null,
    },
    expectedRevision: (await store.getEntity('identity', 'credential', MEMBER_USER))?.recordRevision ?? null,
  }]);
}

/** `store`, noting every write of a check value in `writes`. */
function watchingWrites(store: AccessStore, writes: string[]): AccessStore {
  const { ephemeral } = store;
  return {
    ...store,
    ephemeral: {
      ...ephemeral,
      putIfAbsent: async (draft) => {
        if (draft.kind === PEPPER_CHECK_KIND) writes.push(`record ${draft.id}`);
        return ephemeral.putIfAbsent(draft);
      },
      compareAndSet: async (namespace, kind, id, version, next) => {
        if (kind === PEPPER_CHECK_KIND) writes.push(`replace ${id}`);
        return ephemeral.compareAndSet(namespace, kind, id, version, next);
      },
    },
  };
}

function storesPassword(op: AccessWriteOp): boolean {
  return op.op === 'put_entity' && op.entity.namespace === 'identity' && op.entity.kind === 'credential' && op.entity.body['password'] != null;
}

/** The check value the store records for `version`. */
async function recorded(store: AccessStore, version: number): Promise<unknown> {
  return (await store.ephemeral.get('identity', PEPPER_CHECK_KIND, String(version), new Date(T0).toISOString()))?.body['check'];
}

function checkOf(hex: string): string {
  return pepperCheck(Buffer.from(hex, 'hex'));
}

function refusedForPepper(error: unknown): boolean {
  return error instanceof GatewayError && /binds password pepper version 1 to a different key/.test(error.message) && /1 stored password is hashed under it/.test(error.message);
}

/** Refused on `version`, which no password is hashed under, while one is hashed under `under`. */
function refusedWithPasswordsUnder(version: number, under: number): (error: unknown) => boolean {
  return (error) => error instanceof GatewayError
    && error.message.includes(`binds password pepper version ${version} to a different key`)
    && error.message.includes(`No password is hashed under it, but 1 stored password is hashed under version ${under}`);
}

/** Refused on `version`, pinned by a password being set while none is stored yet. */
function refusedWhilePinned(version: number): (error: unknown) => boolean {
  return (error) => error instanceof GatewayError
    && error.message.includes(`binds password pepper version ${version} to a different key`)
    && error.message.includes('No password is stored yet, but a replica has started to set one under the recorded key');
}

function pepperMismatch(error: unknown): boolean {
  return error instanceof AccessApiError && error.code === 'pepper_mismatch' && error.status === 503;
}

function pepperWarnings(replica: { readonly warnings: readonly string[] }): string[] {
  return replica.warnings.filter((warning) => /pepper/i.test(warning));
}

describe('the password pepper the access store binds', () => {
  it('refuses to boot a replica whose pepper differs from the one the stored passwords were made under, from the variable or its own file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-pepper-bind-'));
    const r1 = await accessHarness({ planeEnv: planeEnv(B) });
    try {
      assert.equal((await completeReset(r1, await resetToken(r1))).status, 200);
      assert.equal((await passwordLogin(r1, MO, PASSWORD)).status, 200);

      await assert.rejects(replicaOf(r1, planeEnv(C)), (error: unknown) => {
        assert.ok(refusedForPepper(error), String(error));
        const message = (error as Error).message;
        assert.match(message, /\(TOKEDEX_PASSWORD_PEPPER\)/, 'names where this replica\'s pepper came from');
        assert.match(message, /2:<64 hex characters>/, 'and the recovery: a new version, not a new version-1 pepper');
        assert.equal(message.includes(B) || message.includes(C), false, 'never echoes a key');
        return true;
      });
      // A replica peppering from its own auth directory, with a file of its own.
      mkdirSync(join(dir, 'own'), { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, 'own', PASSWORD_PEPPER_FILE), `1:${D}\n`, { mode: 0o600 });
      await assert.rejects(replicaOf(r1, planeEnv({ dir: join(dir, 'own') })), (error: unknown) => refusedForPepper(error) && (error as Error).message.includes(join(dir, 'own', PASSWORD_PEPPER_FILE)));
      // What a replica with the same pepper still does.
      const same = await replicaOf(r1, planeEnv(B));
      try {
        assert.equal((await same.auth('password/login', { email: MO, password: PASSWORD })).status, 200);
      } finally {
        await same.close();
      }
    } finally {
      await r1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a replica whose key differs on a version no password is hashed under, once passwords are hashed under another, and the replicas serving them carry on', async () => {
    const r1 = await accessHarness({ planeEnv: planeEnv(`1:${B},2:${D}`) });
    try {
      // Everyone has moved to version 2, and version 1 is still held.
      assert.equal((await completeReset(r1, await resetToken(r1))).status, 200);
      assert.match((await storedPhc(r1.store)) ?? '', /^\$scrypt\$v=2\$/);
      // A replica left with a version 1 of its own (a stale variable, its own
      // old file) would take version 1 from every replica that holds it.
      await assert.rejects(replicaOf(r1, planeEnv(`1:${C}`)), refusedWithPasswordsUnder(1, 2));
      assert.equal(await recorded(r1.store, 1), checkOf(B));
      assert.equal((await passwordLogin(r1, MO, PASSWORD)).status, 200);
    } finally {
      await r1.close();
    }
  });

  it('writes nothing for a boot it refuses, whether on any version of its pepper or later in the boot', async () => {
    // A ring that differs on both of its versions.
    const r1 = await accessHarness({ planeEnv: planeEnv(`1:${B},2:${D}`) });
    try {
      assert.equal((await completeReset(r1, await resetToken(r1))).status, 200);
      await assert.rejects(replicaOf(r1, planeEnv(`1:${C},2:${E}`)), /binds password pepper version 1 to a different key/);
      assert.deepEqual([await recorded(r1.store, 1), await recorded(r1.store, 2)], [checkOf(B), checkOf(D)]);
      assert.equal((await passwordLogin(r1, MO, PASSWORD)).status, 200);
    } finally {
      await r1.close();
    }

    // A version nothing records yet, ahead of one that refuses the boot:
    // every version is judged before anything is written.
    const recovered = await accessHarness({ planeEnv: planeEnv(`2:${D}`) });
    try {
      assert.equal((await completeReset(recovered, await resetToken(recovered))).status, 200);
      const writes: string[] = [];
      const watched = watchingWrites(recovered.store, writes);
      await assert.rejects(replicaOf(recovered, planeEnv(`1:${C},2:${E}`), watched), /binds password pepper version 2 to a different key/);
      assert.deepEqual(writes, []);
      assert.equal(await recorded(recovered.store, 1), undefined);
    } finally {
      await recovered.close();
    }

    // The same ahead of a version pinned by a password begun and never
    // stored: the pin holds without one.
    const begun = await accessHarness({ planeEnv: planeEnv(`2:${D}`) });
    try {
      await begun.plane.identity.hasher.hash(PASSWORD);
      assert.equal(await storedPhc(begun.store), undefined);
      const writes: string[] = [];
      const watched = watchingWrites(begun.store, writes);
      await assert.rejects(replicaOf(begun, planeEnv(`1:${C},2:${E}`), watched), refusedWhilePinned(2));
      assert.deepEqual(writes, []);
      assert.equal(await recorded(begun.store, 1), undefined);
    } finally {
      await begun.close();
    }

    // Refused after its pepper was judged, by a providers file it cannot
    // read, on a store with no password yet: the replica serving keeps it.
    const empty = await accessHarness({ planeEnv: planeEnv(B) });
    try {
      await assert.rejects(replicaOf(empty, { ...planeEnv(C), TOKEDEX_OIDC_PROVIDERS_FILE: join(tmpdir(), 'aa-pepper-bind-absent', 'providers.yaml') }), /cannot be read/);
      assert.equal(await recorded(empty.store, 1), checkOf(B));
      assert.equal((await completeReset(empty, await resetToken(empty))).status, 200);
      assert.equal((await passwordLogin(empty, MO, PASSWORD)).status, 200);
    } finally {
      await empty.close();
    }
  });

  it('boots replicas that share one auth directory or one variable, and a password set on one signs in on the other', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-pepper-bind-'));
    const byFile = await accessHarness({ planeEnv: planeEnv({ dir: join(dir, 'auth') }) });
    const byVariable = await accessHarness({ planeEnv: planeEnv(B) });
    // Both booted before any password exists, as replicas started together are.
    const fileReplica = await replicaOf(byFile, planeEnv({ dir: join(dir, 'auth') }));
    const variableReplica = await replicaOf(byVariable, planeEnv(B));
    try {
      for (const [harness, replica] of [[byFile, fileReplica], [byVariable, variableReplica]] as const) {
        // Set on the replica, signed in on the harness, and the other way round.
        assert.equal((await replica.auth('reset/complete', { token: await resetToken(harness), password: PASSWORD })).status, 200);
        assert.equal((await passwordLogin(harness, MO, PASSWORD)).status, 200);
        assert.equal((await replica.auth('password/login', { email: MO, password: PASSWORD })).status, 200);
        assert.deepEqual([...pepperWarnings(harness), ...pepperWarnings(replica)], [], 'nothing to warn about');
      }
    } finally {
      await variableReplica.close();
      await fileReplica.close();
      await byVariable.close();
      await byFile.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the pepper to the replica that boots last while no password exists, and the replica that lost it answers 503, never a wrong password, until its restart is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-pepper-bind-'));
    const r1 = await accessHarness({ planeEnv: planeEnv({ dir: join(dir, 'r1') }) });
    r1.peer = '203.0.113.7';
    // Started together on an empty store, each with an auth directory of its own.
    const r2 = await replicaOf(r1, planeEnv({ dir: join(dir, 'r2') }));
    try {
      assert.match(r2.warnings.join('\n'), /bound password pepper version 1 to a different key, but it holds no password yet, so this replica's .* replaces it/);

      // r1 no longer holds the binding: it hashes nothing the others cannot verify.
      const token = await resetToken(r1);
      const onR1 = await completeReset(r1, token);
      assert.equal(onR1.status, 503);
      assert.equal(await errorCode(onR1), 'pepper_mismatch');
      assert.equal(await storedPhc(r1.store), undefined, 'no password was stored');
      assert.match(r1.warnings.join('\n'), /now binds password pepper version 1 to a different key than this replica's/);
      // Nor does it hash or verify for any caller that skips the routes' own check.
      await assert.rejects(r1.plane.identity.hasher.hash(PASSWORD), pepperMismatch);
      await assert.rejects(r1.plane.identity.hasher.verify(PASSWORD, null), pepperMismatch);
      assert.equal((await r2.auth('reset/complete', { token, password: PASSWORD })).status, 200);

      // Mo's right password on r1 is a 503, not the wrong-password refusal,
      // and those refusals are not failures the shared throttle counts.
      for (let attempt = 0; attempt < PAIR_FREE_FAILURES + 1; attempt += 1) {
        const refused = await passwordLogin(r1, MO, PASSWORD);
        assert.equal(refused.status, 503);
        assert.equal(await errorCode(refused), 'pepper_mismatch');
      }
      // So are a step-up and a password change from Mo's own session there,
      // more of them than the throttle would admit had it counted them.
      const session = await signIn(r1, MEMBER_USER);
      for (let attempt = 0; attempt < PAIR_FREE_FAILURES + 2; attempt += 1) {
        for (const [path, body] of [['/auth/v1/password/reauth', { password: PASSWORD }], ['/control/v1/profile/password', { currentPassword: PASSWORD, newPassword: `${PASSWORD} anew` }]] as const) {
          const refused = await r1.request(path, { method: 'POST', headers: session, body: JSON.stringify(body) });
          assert.equal(refused.status, 503, path);
          assert.equal(await errorCode(refused), 'pepper_mismatch', path);
        }
      }
      assert.equal((await r2.auth('password/login', { email: MO, password: PASSWORD })).status, 200);

      // Now that a password is hashed under version 1, r1 restarting is refused.
      await assert.rejects(replicaOf(r1, planeEnv({ dir: join(dir, 'r1') })), refusedForPepper);
    } finally {
      await r2.close();
      await r1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records one check value when replicas boot at once on an empty store: with one pepper both serve each other\'s passwords, with two exactly one of them is bound', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-pepper-bind-'));
    try {
      const store = createInMemoryAccessStore({ now: () => T0 });
      await seedIdentity(store);
      const env = planeEnv({ dir: join(dir, 'auth') });
      const [a, b] = await Promise.all([replicaOver(store, env), replicaOver(store, env)]);
      try {
        assert.deepEqual([...pepperWarnings(a), ...pepperWarnings(b)], []);
        await storePassword(store, a);
        assert.equal((await b.auth('password/login', { email: MO, password: PASSWORD })).status, 200);
        await storePassword(store, b);
        assert.equal((await a.auth('password/login', { email: MO, password: PASSWORD })).status, 200);
      } finally {
        await b.close();
        await a.close();
      }

      const split = createInMemoryAccessStore({ now: () => T0 });
      await seedIdentity(split);
      const [c, d] = await Promise.all([replicaOver(split, planeEnv(C)), replicaOver(split, planeEnv(D))]);
      try {
        const outcomes = await Promise.allSettled([c.identity.hasher.hash(PASSWORD), d.identity.hasher.hash(PASSWORD)]);
        assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1, 'exactly one replica hashes');
        const refused = outcomes.find((outcome) => outcome.status === 'rejected');
        assert.ok(pepperMismatch(refused?.reason));
      } finally {
        await d.close();
        await c.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('settles a boot race on one check value: the replica that loses the first write judges the winner\'s, and is refused when passwords exist', async () => {
    /** `store`, noting whether each first write of a check value won. */
    function racing(store: AccessStore, writes: boolean[]): AccessStore {
      return {
        ...store,
        ephemeral: {
          ...store.ephemeral,
          putIfAbsent: async (draft) => {
            const written = await store.ephemeral.putIfAbsent(draft);
            writes.push(written !== undefined);
            return written;
          },
        },
      };
    }
    async function boot(store: AccessStore, hex: string, stored: ReadonlyMap<number, number>): Promise<PepperBinding> {
      const binding = await bindPepper({ store, ring: parsePepperRing(hex, 'test'), stored, now: () => T0, warn: (message) => assert.fail(message) });
      await binding.commit();
      return binding;
    }

    const store = createInMemoryAccessStore({ now: () => T0 });
    const writes: boolean[] = [];
    const bindings = await Promise.all([boot(racing(store, writes), C, new Map()), boot(racing(store, writes), C, new Map())]);
    assert.deepEqual(writes, [true, false], 'both raced to record it, and one lost');
    await Promise.all(bindings.map((binding) => binding.assertBound()));
    const record = await store.ephemeral.get('identity', PEPPER_CHECK_KIND, '1', new Date(T0).toISOString());
    assert.deepEqual(record?.body, { check: checkOf(C) });
    assert.equal(JSON.stringify(record).includes(C), false, 'the store holds a check value, never the key');

    // Two peppers over a store that holds passwords but no check value yet,
    // as one from before the check does: the loser is refused rather than
    // taking a lost first write for its own.
    const upgraded = createInMemoryAccessStore({ now: () => T0 });
    const raced: boolean[] = [];
    const stored = new Map([[1, 3]]);
    const outcomes = await Promise.allSettled([boot(racing(upgraded, raced), C, stored), boot(racing(upgraded, raced), D, stored)]);
    assert.deepEqual(raced, [true, false], 'both raced to record it, and one lost');
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1, 'exactly one boots');
    const refused = outcomes.find((outcome) => outcome.status === 'rejected');
    assert.ok(refused?.reason instanceof GatewayError && /binds password pepper version 1 to a different key/.test(refused.reason.message) && /3 stored passwords are hashed under it/.test(refused.reason.message), String(refused?.reason));
    assert.equal(await recorded(upgraded, 1), checkOf(outcomes[0]!.status === 'fulfilled' ? C : D), 'the winner\'s value stands');
  });

  it('refuses a boot that judged the store before another replica began the first password, and leaves the pinned value as it is', async () => {
    const r1 = await accessHarness({ planeEnv: planeEnv(B) });
    try {
      const token = await resetToken(r1);
      // r2 counts no password and reads r1's check value, still unpinned;
      // before it writes its own, r1 stores the first password.
      let pending = true;
      const view: AccessStore = {
        ...r1.store,
        ephemeral: {
          ...r1.store.ephemeral,
          get: async (namespace, kind, id, at) => {
            const read = await r1.store.ephemeral.get(namespace, kind, id, at);
            if (pending && kind === PEPPER_CHECK_KIND) {
              pending = false;
              assert.equal((await completeReset(r1, token)).status, 200);
            }
            return read;
          },
        },
      };
      await assert.rejects(replicaOf(r1, planeEnv(C), view), refusedForPepper);
      assert.equal(pending, false);
      assert.equal(await recorded(r1.store, 1), checkOf(B), 'r1\'s value stands');
      assert.equal((await passwordLogin(r1, MO, PASSWORD)).status, 200);
    } finally {
      await r1.close();
    }
  });

  describe('holds the pepper for a first password from its hash: a replica that boots with another pepper before it is stored is refused', () => {
    const FATIMA = 'fatima@example.test';
    const sites: readonly { readonly name: string; readonly fresh?: true; set(harness: AccessHarness): Promise<{ readonly reply: Response; readonly email: string }> }[] = [
      {
        name: 'through a reset link',
        set: async (harness) => ({ reply: await completeReset(harness, await resetToken(harness)), email: MO }),
      },
      {
        name: 'through an invite',
        set: async (harness) => {
          const token = await inviteToken(harness);
          return { reply: await harness.request('/auth/v1/invites/accept', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, displayName: 'Sam Rivera', email: SAM, password: PASSWORD }) }), email: SAM };
        },
      },
      {
        name: 'from the person\'s own session',
        set: async (harness) => ({ reply: await harness.request('/control/v1/profile/password', { method: 'POST', headers: await signIn(harness, MEMBER_USER), body: JSON.stringify({ newPassword: PASSWORD }) }), email: MO }),
      },
      {
        name: 'for the first account',
        fresh: true,
        set: async (harness) => ({ reply: await harness.request('/control/v1/profile', { method: 'POST', headers: await masterPage(harness), body: JSON.stringify({ displayName: 'Fatima Okafor', email: FATIMA, password: PASSWORD }) }), email: FATIMA }),
      },
    ];
    for (const site of sites) {
      it(site.name, async () => {
        const r1 = await accessHarness({ planeEnv: planeEnv(B), ...(site.fresh === undefined ? {} : { fresh: true }) });
        const view: AccessStore = { ...r1.store };
        let late: unknown;
        try {
          // r1 has pinned its pepper and hashed; before its commit lands, r2
          // boots with another pepper and, counting no password, would take it.
          const commit = r1.store.commit;
          (r1.store as { commit: AccessStore['commit'] }).commit = async (nonce, ops) => {
            if (late === undefined && ops.some(storesPassword)) {
              late = await replicaOf(r1, planeEnv(C), view).then(async (r2) => {
                await r2.close();
                return 'booted';
              }, (error: unknown) => error);
            }
            return commit(nonce, ops);
          };
          const { reply, email } = await site.set(r1);
          assert.ok(reply.status === 200 || reply.status === 201, `${reply.status} ${await reply.clone().text()}`);
          assert.ok(refusedWhilePinned(1)(late), String(late));

          // So the password is made under the key the store binds, and r1 keeps it.
          assert.equal(await recorded(r1.store, 1), checkOf(B));
          assert.deepEqual(pepperWarnings(r1), []);
          assert.equal((await passwordLogin(r1, email, PASSWORD)).status, 200);
          await assert.rejects(replicaOf(r1, planeEnv(C), view), refusedForPepper);
        } finally {
          await r1.close();
        }
      });
    }
  });


  it('leaves a value it replaced as it is once a password is set under it, when the boot that replaced it is refused on another version', async () => {
    const r1 = await accessHarness({ planeEnv: planeEnv(B) });
    const others: Replica[] = [];
    try {
      const token = await resetToken(r1);
      const invite = await inviteToken(r1);
      // r2 replaces r1's version 1 and, before it claims its version 2, r3
      // (with r2's version 1) sets Mo's password, and r4 (with a version 2 of
      // its own) sets Sam's.
      let paused = false;
      const view: AccessStore = {
        ...r1.store,
        ephemeral: {
          ...r1.store.ephemeral,
          compareAndSet: async (namespace, kind, id, version, next) => {
            const written = await r1.store.ephemeral.compareAndSet(namespace, kind, id, version, next);
            if (written && !paused && kind === PEPPER_CHECK_KIND && id === '1') {
              paused = true;
              const r3 = await replicaOf(r1, planeEnv(`1:${C}`));
              others.push(r3);
              assert.equal((await r3.auth('reset/complete', { token, password: PASSWORD })).status, 200);
              const r4 = await replicaOf(r1, planeEnv(`2:${E}`));
              others.push(r4);
              assert.equal((await r4.auth('invites/accept', { token: invite, displayName: 'Sam Rivera', email: SAM, password: PASSWORD })).status, 201);
            }
            return written;
          },
        },
      };
      await assert.rejects(replicaOf(r1, planeEnv(`1:${C},2:${D}`), view), /binds password pepper version 2 to a different key/);
      assert.equal(paused, true);

      // Mo's password is made under r3's version 1, so it is not put back.
      assert.equal(await recorded(r1.store, 1), checkOf(C));
      assert.equal((await others[0]!.auth('password/login', { email: MO, password: PASSWORD })).status, 200);
      assert.equal((await others[1]!.auth('password/login', { email: SAM, password: PASSWORD })).status, 200);
      const onR1 = await passwordLogin(r1, MO, PASSWORD);
      assert.equal(onR1.status, 503);
      assert.equal(await errorCode(onR1), 'pepper_mismatch');
    } finally {
      for (const other of others.reverse()) await other.close();
      await r1.close();
    }
  });

  it('pins a check value before every hash, so of a pin and a replacement only the one that lands first holds, and no two replicas hash under one version with different keys', async () => {
    async function binding(store: AccessStore, hex: string): Promise<PepperBinding> {
      return bindPepper({ store, ring: parsePepperRing(hex, 'test'), stored: new Map(), now: () => T0, warn: () => undefined });
    }
    async function committed(store: AccessStore, hex: string): Promise<PepperBinding> {
      const bound = await binding(store, hex);
      await bound.commit();
      return bound;
    }
    async function body(store: AccessStore): Promise<unknown> {
      return (await store.ephemeral.get('identity', PEPPER_CHECK_KIND, '1', new Date(T0).toISOString()))?.body;
    }

    // A boot that judged the store before a pin is refused at its commit.
    const pinnedFirst = createInMemoryAccessStore({ now: () => T0 });
    const first = await committed(pinnedFirst, C);
    const late = await binding(pinnedFirst, D);
    await first.pin();
    await assert.rejects(late.commit(), refusedWhilePinned(1));
    assert.deepEqual(await body(pinnedFirst), { check: checkOf(C), pinned: true });
    await first.assertBound();

    // A pin after a replacement refuses, so nothing is hashed under the lost key.
    const replacedFirst = createInMemoryAccessStore({ now: () => T0 });
    const lost = await committed(replacedFirst, C);
    const taker = await committed(replacedFirst, D);
    await assert.rejects(lost.pin(), pepperMismatch);
    await taker.pin();
    assert.deepEqual(await body(replacedFirst), { check: checkOf(D), pinned: true });

    // At once: exactly one lands.
    const raced = createInMemoryAccessStore({ now: () => T0 });
    const pinning = await committed(raced, C);
    const replacing = await binding(raced, D);
    const [pinned, replaced] = await Promise.allSettled([pinning.pin(), replacing.commit()]);
    assert.notEqual(pinned!.status, replaced!.status, 'exactly one of them lands');
    assert.deepEqual(await body(raced), pinned!.status === 'fulfilled' ? { check: checkOf(C), pinned: true } : { check: checkOf(D) });

    // A hash pins every version this replica holds, so the replicas holding
    // a version it does not hash under keep it too.
    const ring = createInMemoryAccessStore({ now: () => T0 });
    const rotated = await committed(ring, `1:${C},2:${D}`);
    await rotated.pin();
    await assert.rejects(binding(ring, `1:${E}`), refusedWhilePinned(1));
  });

  it('gives the pepper to a replica whose pepper changed before any password is set, and holds it once one is', async () => {
    const store = createInMemoryAccessStore({ now: () => T0 });
    await seedIdentity(store);
    const first = await replicaOver(store, planeEnv(C));
    await first.close();
    // The pepper changed (a lost file, a variable set later) before anyone set a password.
    const changed = await replicaOver(store, planeEnv(D));
    try {
      assert.match(changed.warnings.join('\n'), /bound password pepper version 1 to a different key, but it holds no password yet/);
      await storePassword(store, changed);
      assert.equal((await changed.auth('password/login', { email: MO, password: PASSWORD })).status, 200);
    } finally {
      await changed.close();
    }
    await assert.rejects(replicaOver(store, planeEnv(C)), refusedForPepper);
  });

  it('boots a pepper lost for good replaced under a new version: the old passwords are warned about, and a reset link sets one that works', async () => {
    const r1 = await accessHarness({ planeEnv: planeEnv(B) });
    try {
      assert.equal((await completeReset(r1, await resetToken(r1))).status, 200);
      // A new version-1 pepper is refused: the store remembers the lost one.
      await assert.rejects(replicaOf(r1, planeEnv(C)), refusedForPepper);

      const recovered = await replicaOf(r1, planeEnv(`2:${C}`));
      try {
        assert.match(pepperWarnings(recovered).join('\n'), /1 stored password is hashed under password pepper version 1, which this replica's pepper \(TOKEDEX_PASSWORD_PEPPER\) does not hold/);
        assert.equal((await recovered.auth('password/login', { email: MO, password: PASSWORD })).status, 401, 'the old password is gone');
        const token = await resetToken(r1);
        assert.equal((await recovered.auth('reset/complete', { token, password: `${PASSWORD} again` })).status, 200);
        assert.match((await storedPhc(r1.store)) ?? '', /^\$scrypt\$v=2\$/);
        assert.equal((await recovered.auth('password/login', { email: MO, password: `${PASSWORD} again` })).status, 200);
      } finally {
        await recovered.close();
      }
    } finally {
      await r1.close();
    }
  });

  it('only warns about a rotation that reached another replica first: passwords under a version this replica lacks', async () => {
    const r1 = await accessHarness({ planeEnv: planeEnv(`1:${B},2:${D}`) });
    try {
      assert.equal((await completeReset(r1, await resetToken(r1))).status, 200);
      assert.match((await storedPhc(r1.store)) ?? '', /^\$scrypt\$v=2\$/);
      const behind = await replicaOf(r1, planeEnv(`1:${B}`));
      try {
        assert.match(pepperWarnings(behind).join('\n'), /1 stored password is hashed under password pepper version 2, which this replica's pepper .* does not hold, so those people cannot sign in by password here. If a pepper rotation is being rolled out, give this replica version 2 too/);
        assert.equal((await behind.auth('password/login', { email: MO, password: PASSWORD })).status, 401);
      } finally {
        await behind.close();
      }
    } finally {
      await r1.close();
    }
  });
});
