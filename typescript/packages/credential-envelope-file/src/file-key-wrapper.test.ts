// The file-KEK suite. Three groups, and the order is the argument:
//
//   1. RESTART SURVIVAL — the one property `InMemoryKeyWrapper` cannot have, and
//      the whole reason this package exists. Asserted against the in-memory
//      wrapper side by side, so the difference is visible rather than claimed.
//   2. HARD FAILURE — one test per way custody can be broken. Every one of them
//      must throw; none of them may mint a second KEK, and none may overwrite
//      what is already there.
//   3. THE TRANSPLANT/TAMPER BATTERY — the same properties `envelope.test.ts`
//      proves against the in-memory wrapper and `aws-kms-key-wrapper.test.ts`
//      proves against KMS, re-proved end to end through this backend. Context
//      binding either holds for every wrapper or it is not a property.
//
// WHAT IS DELIBERATELY NOT ASSERTED HERE: the fsync half of `publish`.
// A durability barrier has no observable effect short of cutting power, and it
// cannot be mocked — `node:fs`'s ESM namespace is non-configurable, so
// `mock.method(fs, 'fsyncSync')` throws "Cannot redefine property". It was
// verified instead by counting real `fsync(2)` calls through an instrumented
// copy of the module: 2 per write (the temp file, then the parent directory) on
// BOTH the create and the rotate path, with the parent-dir sync confirmed to
// succeed rather than fall into its best-effort catch. Re-run that measurement
// if `publish` changes; what IS pinned below is the atomicity and the
// no-leftover-temp-file half, which are observable.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import {
  encryptionContextFromAad,
  openEnvelope,
  rewrapEnvelope,
  sealEnvelope,
  serializeEnvelope,
  withKekIdentity,
  DataKeyNotAuthenticError,
  EnvelopeAadMismatchError,
  EnvelopeDecryptionError,
  InMemoryKeyWrapper,
  type EnvelopeAad,
} from '@tokedex/credential-envelope';

import { FileKeyWrapper, FileKekUnavailableError, KEK_FILE_FORMAT, KEK_FILE_NAME } from './file-key-wrapper.js';

const ACME: EnvelopeAad = {
  tenantId: 'acme',
  credentialBindingId: 'b-123',
  providerSlot: 'openai/api-key',
  credentialVersion: 7,
  schemaVersion: 1,
};

const GLOBEX: EnvelopeAad = {
  tenantId: 'globex',
  credentialBindingId: 'b-987',
  providerSlot: 'anthropic/api-key',
  credentialVersion: 2,
  schemaVersion: 1,
};

const SECRET = utf8('sk-live-sentinel-0123456789-provider-key');

/** A fresh custody directory per test — nothing here shares state. */
function custodyDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `tokedex-file-kek-${label}-`));
}

function kekPath(dir: string): string {
  return join(dir, KEK_FILE_NAME);
}

/** Running as root defeats a `0000` permission test; skip rather than pass vacuously. */
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('FileKeyWrapper — restart survival', () => {
  it('opens an envelope after the wrapper is dropped and rebuilt from the same file', async () => {
    const dir = custodyDir('restart');
    const first = new FileKeyWrapper({ dir });
    const envelope = await sealEnvelope(SECRET, ACME, first);

    // The process "restarts": nothing of `first` survives but the file.
    const second = new FileKeyWrapper({ dir });
    assert.equal(second.kekId, first.kekId);
    assert.equal(second.kekVersion, first.kekVersion);
    assert.deepEqual(await openEnvelope(envelope, ACME, second), SECRET);
  });

  it('is exactly the property the in-memory wrapper cannot have', async () => {
    // Same script, in-memory: the replacement wrapper holds a different KEK, so
    // yesterday's row is permanently unopenable. That is the adoption tax this
    // package removes, pinned rather than described.
    const first = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, first);
    await assert.rejects(openEnvelope(envelope, ACME, new InMemoryKeyWrapper()), DataKeyNotAuthenticError);
  });

  it('adopts the existing kekId instead of minting a new identity on every boot', () => {
    const dir = custodyDir('identity');
    const first = new FileKeyWrapper({ dir });
    // An explicit kekId is a CREATE-time value; a later boot reads the file's.
    const second = new FileKeyWrapper({ dir, kekId: 'urn:tokedex:file-kek:a-different-name' });
    assert.equal(second.kekId, first.kekId);
  });

  it('keeps every rotated generation openable across a restart', async () => {
    const dir = custodyDir('rotate');
    const first = new FileKeyWrapper({ dir });
    const v1 = await sealEnvelope(SECRET, ACME, first);
    assert.equal(v1.kekVersion, 1);
    assert.equal(first.rotateKek(), 2);

    const restarted = new FileKeyWrapper({ dir });
    assert.equal(restarted.kekVersion, 2);
    assert.deepEqual(restarted.kekVersions, [1, 2]);

    // Retention is what lets a rotation walk run without an outage: a row it has
    // not reached yet still opens.
    assert.deepEqual(await openEnvelope(v1, ACME, restarted), SECRET);

    const rewrapped = await rewrapEnvelope(v1, restarted);
    assert.equal(rewrapped.kekVersion, 2);
    assert.equal(rewrapped.kekId, v1.kekId); // rotation bumps the version, not the identity
    assert.deepEqual(rewrapped.ciphertext, v1.ciphertext); // customer data untouched
    assert.notDeepEqual(rewrapped.wrappedDek, v1.wrappedDek);
    assert.deepEqual(await openEnvelope(rewrapped, ACME, restarted), SECRET);

    // …and the rotation is durable too, not just in this process's heap.
    const afterRotation = new FileKeyWrapper({ dir });
    assert.deepEqual(await openEnvelope(rewrapped, ACME, afterRotation), SECRET);
    assert.deepEqual(await openEnvelope(v1, ACME, afterRotation), SECRET);

    // Rotation publishes through the same synced temp file the first create
    // uses, so it must leave no half-published copy of the generation map lying
    // in the custody directory.
    assert.deepEqual(readdirSync(dir), [KEK_FILE_NAME]);
  });

  it('creates a 0600 file inside a 0700 directory, and never stores a credential in it', async () => {
    const dir = custodyDir('custody');
    const wrapper = new FileKeyWrapper({ dir });
    await sealEnvelope(SECRET, ACME, wrapper);

    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(kekPath(dir)).mode & 0o777, 0o600);

    const raw = readFileSync(kekPath(dir), 'utf8');
    assert.equal(raw.includes(new TextDecoder().decode(SECRET)), false);
    assert.equal(JSON.parse(raw).format, KEK_FILE_FORMAT);
  });

  it.skipIf(isRoot ? 'running as root' : false)('TIGHTENS a too-open directory and file on REOPEN, not only on create', async () => {
    // The `0700`/`0600` promise used to be applied only on the path
    // that CREATED custody, so a KEK restored from a backup, unpacked from a tar,
    // materialised by a config-management tool or copied by an operator kept
    // whatever mode it arrived with — and the tier's whole claim is that the key
    // file is not readable by other local users. Reproduced by loosening both.
    const dir = custodyDir('reopen-perms');
    const first = new FileKeyWrapper({ dir });
    const envelope = await sealEnvelope(SECRET, ACME, first);
    chmodSync(dir, 0o755);
    chmodSync(kekPath(dir), 0o644);

    const reopened = new FileKeyWrapper({ dir });
    assert.equal(statSync(dir).mode & 0o777, 0o700, 'a world-readable custody directory survived a reopen');
    assert.equal(statSync(kekPath(dir)).mode & 0o777, 0o600, 'a world-readable KEK file survived a reopen');
    // Tightening must not disturb the key itself — the rows still open.
    assert.deepEqual(await openEnvelope(envelope, ACME, reopened), SECRET);
  });

  it('leaves an ALREADY-tighter mode alone rather than loosening it to the default', () => {
    // `0400` and `0500` are stricter than what we ask for. "Tighten" must mean
    // tighten, not "set to 0600" — an operator who locked custody down harder
    // than the default must not have that undone by a boot.
    const dir = custodyDir('tighter-perms');
    new FileKeyWrapper({ dir });
    chmodSync(kekPath(dir), 0o400);
    chmodSync(dir, 0o500);
    try {
      new FileKeyWrapper({ dir });
      assert.equal(statSync(kekPath(dir)).mode & 0o777, 0o400);
      assert.equal(statSync(dir).mode & 0o777, 0o500);
    } finally {
      chmodSync(dir, 0o700);
      chmodSync(kekPath(dir), 0o600);
    }
  });

  it('two wrappers over the same directory agree, so a concurrent boot cannot fork the KEK', async () => {
    const dir = custodyDir('race');
    const left = new FileKeyWrapper({ dir });
    const right = new FileKeyWrapper({ dir });
    assert.equal(left.kekId, right.kekId);
    const envelope = await sealEnvelope(SECRET, ACME, left);
    assert.deepEqual(await openEnvelope(envelope, ACME, right), SECRET);
  });
});

describe('FileKeyWrapper — a concurrent ROTATION', () => {
  // DISTINCT FROM THE CREATE RACE BELOW, which is two boots
  // publishing two different FIRST keys. This is two holders of the SAME key
  // rotating it, and the loss is worse — a create race made a boot fail loudly,
  // a rotation race silently DELETES a generation that stored rows were sealed
  // under, which is unrecoverable.

  it('a rotation computed from a STALE view must not orphan the other holder’s generation', async () => {
    // THE REPRODUCTION, deterministic and single-threaded: no timing window is
    // needed, because the staleness is a property of the in-memory view, not of
    // an interleaving. Two wrappers load the same file at v1 — a second gateway
    // process, a CLI verb run beside a running server, a rotation walk holding
    // its own handle. `left` rotates; `right`'s view is now a version behind.
    const dir = custodyDir('rotate-stale');
    const left = new FileKeyWrapper({ dir });
    const right = new FileKeyWrapper({ dir });
    assert.equal(left.kekVersion, 1);
    assert.equal(right.kekVersion, 1);

    const leftVersion = left.rotateKek();
    const leftSealed = await sealEnvelope(SECRET, ACME, left);
    assert.equal(leftSealed.kekVersion, leftVersion);

    // BEFORE THE FIX: `right` wrote `{1, 2}` from its stale in-memory set, so
    // the file's generation 2 became RIGHT's key and `leftSealed` could never be
    // opened again by anything. The version it mints must therefore advance past
    // what is already on disk, not re-mint a number already in use.
    const rightVersion = right.rotateKek();
    assert.notEqual(rightVersion, leftVersion, 'the second rotation re-minted a version that already exists on disk');
    const rightSealed = await sealEnvelope(SECRET, GLOBEX, right);

    // The assertion that actually matters — a RESTART, holding nothing but the
    // file, must still open BOTH. This is the "unrecoverable data loss" arm.
    const restarted = new FileKeyWrapper({ dir });
    assert.deepEqual(restarted.kekVersions, [1, leftVersion, rightVersion].sort((a, b) => a - b));
    assert.deepEqual(await openEnvelope(leftSealed, ACME, restarted), SECRET, 'the first rotation’s generation was orphaned');
    assert.deepEqual(await openEnvelope(rightSealed, GLOBEX, restarted), SECRET, 'the second rotation’s generation was orphaned');
  });

  it('serialises rotations across THREADS, so eight racers produce eight distinct surviving generations', async () => {
    // The cross-process half, which the deterministic test above cannot reach:
    // the read-modify-write must be mutually exclusive, not merely reloading.
    // Eight real threads released together into `rotateKek()` — without the lock
    // they interleave read→write and generations vanish; with it every racer
    // observes its predecessor's file.
    const dir = custodyDir('rotate-concurrent');
    const seed = new FileKeyWrapper({ dir }); // establish custody before the race
    const results = await rotateRace(dir, encryptionContextFromAad(ACME));

    const failures = results.filter((result) => result.error !== undefined).map((result) => result.error);
    assert.deepEqual(failures, [], 'racers failed to rotate');

    // 1. EVERY racer got its OWN version — nobody re-minted a number in use.
    const versions = results.map((result) => result.kekVersion as number);
    assert.equal(new Set(versions).size, versions.length, `two racers minted the same generation: ${versions.join(',')}`);

    // 2. EVERY generation SURVIVED. This is the sharp one: a lost write shows up
    //    here as a data key a restarted wrapper cannot unwrap.
    const restarted = new FileKeyWrapper({ dir });
    assert.deepEqual(restarted.kekVersions, [1, ...versions].sort((a, b) => a - b), 'the surviving file lost a generation');
    for (const [index, result] of results.entries()) {
      const context = withKekIdentity(encryptionContextFromAad(ACME), seed.kekId, result.kekVersion as number);
      assert.deepEqual(
        await restarted.unwrapDataKey(result.wrappedKey as Uint8Array, context),
        result.plaintextKey,
        `racer ${index}'s data key no longer unwraps — its generation was orphaned`
      );
    }

    // 3. No lock file or temp file left behind holding key material.
    assert.deepEqual(readdirSync(dir), [KEK_FILE_NAME], 'custody directory has leftovers');
  });

  const ROTATORS = 8;

  /** Runs in a worker: load the existing custody, wait on the barrier, rotate. */
  const ROTATOR_SOURCE = `
    const { parentPort, workerData } = require('node:worker_threads');
    const gate = new Int32Array(workerData.barrier);
    (async () => {
      const { FileKeyWrapper } = await import(workerData.moduleUrl);
      const wrapper = new FileKeyWrapper({ dir: workerData.dir });
      if (Atomics.add(gate, 0, 1) + 1 >= workerData.racers) Atomics.notify(gate, 0);
      else while (Atomics.load(gate, 0) < workerData.racers) Atomics.wait(gate, 0, Atomics.load(gate, 0), 250);
      try {
        const kekVersion = wrapper.rotateKek();
        const key = await wrapper.generateDataKey(workerData.context);
        parentPort.postMessage({ kekVersion, plaintextKey: key.plaintextKey, wrappedKey: key.wrappedKey });
      } catch (error) {
        parentPort.postMessage({ error: String((error && error.message) || error) });
      }
    })().catch((error) => parentPort.postMessage({ error: 'worker: ' + String((error && error.message) || error) }));
  `;

  function rotateRace(dir: string, context: Record<string, string>): Promise<ReadonlyArray<RacerResult>> {
    const barrier = new SharedArrayBuffer(4);
    const moduleUrl = new URL('../dist/file-key-wrapper.js', import.meta.url).href;
    return Promise.all(
      Array.from({ length: ROTATORS }, () => {
        const worker = new Worker(ROTATOR_SOURCE, { eval: true, workerData: { barrier, moduleUrl, dir, racers: ROTATORS, context } });
        return new Promise<RacerResult>((resolve) => {
          worker.once('message', (message: RacerResult) => resolve(message));
          worker.once('error', (error: Error) => resolve({ error: `worker crashed: ${error.message}` }));
        }).finally(() => void worker.terminate());
      })
    );
  }
});

interface RacerResult {
  readonly error?: string;
  readonly kekId?: string;
  readonly kekVersion?: number;
  readonly plaintextKey?: Uint8Array;
  readonly wrappedKey?: Uint8Array;
}

describe('FileKeyWrapper — a concurrent FIRST boot', () => {
  // WHY THIS IS A WORKER-THREAD TEST AND NOT TWO CONSTRUCTOR CALLS. The bug this
  // pins lives BETWEEN TWO SYSCALLS — creating the KEK file and writing it — so a
  // single thread can never observe it: its own `writeFileSync` returns before
  // anything else runs. Real threads doing the same synchronous fs calls at the
  // same instant can, and did: rust-seal-dev measured roughly one run in five
  // with 16 racers. The barrier below releases every racer into that window
  // together, which is the whole reason this test is able to fail.
  //
  // WHAT A FAILURE LOOKED LIKE: a racer that reads a file which EXISTS and is
  // EMPTY dies with "The KEK file … is not valid JSON. It was NOT overwritten —
  // it may be the only key that opens the stored credentials." A healthy first
  // boot, told it has corruption that does not exist.

  const RACERS = 16;
  // Rounds, because the window is small: the create-then-write bug this replaced
  // reproduced on roughly one round in ten, so one round would be a test that
  // usually passes against broken code. Twelve makes the miss rate ~1 in 4 for a
  // regression while costing ~2s, and the fixed code is deterministic.
  const ROUNDS = 12;

  /** Runs in a worker: import, wait on the barrier, then establish custody. */
  const RACER_SOURCE = `
    const { parentPort, workerData } = require('node:worker_threads');
    const gate = new Int32Array(workerData.barrier);
    (async () => {
      // Import BEFORE the barrier — module loading must not skew the start.
      const { FileKeyWrapper } = await import(workerData.moduleUrl);
      if (Atomics.add(gate, 0, 1) + 1 >= workerData.racers) Atomics.notify(gate, 0);
      else while (Atomics.load(gate, 0) < workerData.racers) Atomics.wait(gate, 0, Atomics.load(gate, 0), 250);
      try {
        const wrapper = new FileKeyWrapper({ dir: workerData.dir });
        const key = await wrapper.generateDataKey(workerData.context);
        parentPort.postMessage({ kekId: wrapper.kekId, kekVersion: key.kekVersion, plaintextKey: key.plaintextKey, wrappedKey: key.wrappedKey });
      } catch (error) {
        parentPort.postMessage({ error: String((error && error.message) || error) });
      }
    })().catch((error) => parentPort.postMessage({ error: 'worker: ' + String((error && error.message) || error) }));
  `;

  async function race(dir: string, context: Record<string, string>): Promise<ReadonlyArray<RacerResult>> {
    const barrier = new SharedArrayBuffer(4);
    // Load the BUILT module in the worker, not the `.ts` source: an eval worker
    // does not run tsx's `.js`→`.ts` resolver for the module graph's sibling
    // imports (e.g. ./durable-publish.js), only for the entry. The custody race
    // this exercises is filesystem behaviour, identical in src and dist, and the
    // workspace test builds refs first so dist is current.
    const moduleUrl = new URL('../dist/file-key-wrapper.js', import.meta.url).href;
    return Promise.all(
      Array.from({ length: RACERS }, () => {
        const worker = new Worker(RACER_SOURCE, { eval: true, workerData: { barrier, moduleUrl, dir, racers: RACERS, context } });
        return new Promise<RacerResult>((resolve) => {
          worker.once('message', (message: RacerResult) => resolve(message));
          worker.once('error', (error: Error) => resolve({ error: `worker crashed: ${error.message}` }));
        }).finally(() => void worker.terminate());
      })
    );
  }

  it('lets 16 racers establish custody at once, and they all converge on ONE key', async () => {
    const context = encryptionContextFromAad(ACME);
    for (let round = 0; round < ROUNDS; round += 1) {
      const dir = custodyDir(`concurrent-${round}`);
      const results = await race(dir, context);

      // 1. NOBODY FAILS. A racer that lost the creation race must adopt the
      //    winner's file, not be told the file is corrupt.
      const failures = results.filter((result) => result.error !== undefined).map((result) => result.error);
      assert.deepEqual(failures, [], `round ${round}: racers failed to establish custody`);

      // 2. ONE key, not sixteen. `linkSync` refuses to clobber, so the losers
      //    read the winner's file instead of publishing a second KEK.
      const ids = new Set(results.map((result) => result.kekId));
      assert.equal(ids.size, 1, `round ${round}: the KEK forked into ${ids.size} identities`);

      // 3. SHARPER THAN COMPARING IDS: a wrapper built afterwards from the file
      //    must open what EVERY racer sealed. A clobber (what `renameSync` would
      //    permit) leaves at least one key no surviving KEK can unwrap.
      const survivor = new FileKeyWrapper({ dir });
      for (const [index, result] of results.entries()) {
        const sealedContext = withKekIdentity(context, result.kekId as string, result.kekVersion as number);
        assert.deepEqual(
          await survivor.unwrapDataKey(result.wrappedKey as Uint8Array, sealedContext),
          result.plaintextKey,
          `round ${round}: racer ${index}'s data key no longer unwraps`
        );
      }

      // 4. No stray temp file left holding key material in the custody dir.
      assert.deepEqual(readdirSync(dir), [KEK_FILE_NAME], `round ${round}: custody directory has leftovers`);
    }
  });
});

describe('FileKeyWrapper — custody failures are HARD, never a degrade', () => {
  it.skipIf(isRoot ? 'running as root' : false)('refuses to start when the KEK file is unreadable', () => {
    const dir = custodyDir('unreadable');
    new FileKeyWrapper({ dir }); // create it first, then take the permission away
    chmodSync(kekPath(dir), 0o000);
    try {
      assert.throws(() => new FileKeyWrapper({ dir }), FileKekUnavailableError);
    } finally {
      chmodSync(kekPath(dir), 0o600);
    }
  });

  it.skipIf(isRoot ? 'running as root' : false)('refuses to start when the KEK directory cannot be written', () => {
    const parent = custodyDir('unwritable');
    const dir = join(parent, 'auth');
    mkdirSync(dir, { mode: 0o500 });
    try {
      assert.throws(() => new FileKeyWrapper({ dir }), FileKekUnavailableError);
      assert.equal(existsSync(kekPath(dir)), false);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('refuses malformed contents — and does NOT overwrite them', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['not-json', '{ this is not json'],
      ['not-an-object', '["array"]'],
      ['wrong-format', JSON.stringify({ format: 'tokedex/file-kek/v2', kekId: 'k', currentVersion: 1, generations: { '1': 'aa'.repeat(32) } })],
      ['no-kek-id', JSON.stringify({ format: KEK_FILE_FORMAT, kekId: '   ', currentVersion: 1, generations: { '1': 'aa'.repeat(32) } })],
      ['bad-version', JSON.stringify({ format: KEK_FILE_FORMAT, kekId: 'k', currentVersion: 0, generations: { '1': 'aa'.repeat(32) } })],
      ['no-generations', JSON.stringify({ format: KEK_FILE_FORMAT, kekId: 'k', currentVersion: 1, generations: {} })],
      ['short-generation', JSON.stringify({ format: KEK_FILE_FORMAT, kekId: 'k', currentVersion: 1, generations: { '1': 'aa' } })],
      ['non-hex-generation', JSON.stringify({ format: KEK_FILE_FORMAT, kekId: 'k', currentVersion: 1, generations: { '1': 'zz'.repeat(32) } })],
      ['uppercase-generation', JSON.stringify({ format: KEK_FILE_FORMAT, kekId: 'k', currentVersion: 1, generations: { '1': 'AA'.repeat(32) } })],
      ['non-numeric-generation-key', JSON.stringify({ format: KEK_FILE_FORMAT, kekId: 'k', currentVersion: 1, generations: { current: 'aa'.repeat(32) } })],
      ['current-generation-absent', JSON.stringify({ format: KEK_FILE_FORMAT, kekId: 'k', currentVersion: 4, generations: { '1': 'aa'.repeat(32) } })],
    ];

    for (const [label, contents] of cases) {
      const dir = custodyDir(`malformed-${label}`);
      writeFileSync(kekPath(dir), contents, { mode: 0o600 });
      assert.throws(() => new FileKeyWrapper({ dir }), FileKekUnavailableError, `expected ${label} to be refused`);
      // THE POINT OF THIS ASSERTION: whatever is in there may be the only key
      // that opens the stored rows. A "self-healing" rewrite would destroy it.
      assert.equal(readFileSync(kekPath(dir), 'utf8'), contents, `${label} was overwritten`);
    }
  });

  it('never puts KEK material into an error message', () => {
    const dir = custodyDir('no-echo');
    const material = 'ab'.repeat(31); // valid hex, wrong length — rejected, must not be echoed
    writeFileSync(kekPath(dir), JSON.stringify({ format: KEK_FILE_FORMAT, kekId: 'k', currentVersion: 1, generations: { '1': material } }), { mode: 0o600 });
    assert.throws(
      () => new FileKeyWrapper({ dir }),
      (error: unknown) => {
        assert.equal(error instanceof FileKekUnavailableError, true);
        assert.equal(String((error as Error).message).includes(material), false);
        assert.match((error as Error).message, /Generation 1/);
        return true;
      }
    );
  });

  it('says out loud that there is no ephemeral fallback', () => {
    const dir = custodyDir('no-fallback');
    writeFileSync(kekPath(dir), '{', { mode: 0o600 });
    assert.throws(
      () => new FileKeyWrapper({ dir }),
      (error: unknown) => {
        // The message is the operator's only signal at 3am; pin the promise it makes.
        assert.match((error as Error).message, /refusing to continue/);
        assert.match((error as Error).message, /per-process key/);
        return true;
      }
    );
  });
});

describe('FileKeyWrapper — transplant/tamper battery through the envelope core', () => {
  it('round-trips a credential and leaves no plaintext in the stored form', async () => {
    const dir = custodyDir('roundtrip');
    const wrapper = new FileKeyWrapper({ dir });
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);
    assert.equal(envelope.kekId, wrapper.kekId);
    assert.equal(envelope.kekVersion, 1);

    const stored = JSON.stringify(serializeEnvelope(envelope));
    assert.equal(stored.includes(new TextDecoder().decode(SECRET)), false);
    assert.deepEqual(await openEnvelope(envelope, ACME, wrapper), SECRET);
  });

  it('rejects a transplanted ciphertext in both directions', async () => {
    const dir = custodyDir('transplant-ciphertext');
    const wrapper = new FileKeyWrapper({ dir });
    const acme = await sealEnvelope(SECRET, ACME, wrapper);
    const globex = await sealEnvelope(utf8('sk-globex-key'), GLOBEX, wrapper);

    await assert.rejects(openEnvelope({ ...acme, ciphertext: globex.ciphertext }, ACME, wrapper), EnvelopeDecryptionError);
    await assert.rejects(openEnvelope({ ...globex, ciphertext: acme.ciphertext }, GLOBEX, wrapper), EnvelopeDecryptionError);
  });

  it('rejects a transplanted wrapped DEK — the encryption context is BINDING', async () => {
    const dir = custodyDir('transplant-dek');
    const wrapper = new FileKeyWrapper({ dir });
    const acme = await sealEnvelope(SECRET, ACME, wrapper);
    const globex = await sealEnvelope(utf8('sk-globex-key'), GLOBEX, wrapper);

    await assert.rejects(openEnvelope({ ...acme, wrappedDek: globex.wrappedDek }, ACME, wrapper), DataKeyNotAuthenticError);
    await assert.rejects(openEnvelope({ ...globex, wrappedDek: acme.wrappedDek }, GLOBEX, wrapper), DataKeyNotAuthenticError);
  });

  it('rejects an envelope whose aad block was rewritten to match the expectation', async () => {
    const dir = custodyDir('rewritten-aad');
    const wrapper = new FileKeyWrapper({ dir });
    const acme = await sealEnvelope(SECRET, ACME, wrapper);
    await assert.rejects(openEnvelope({ ...acme, aad: GLOBEX }, GLOBEX, wrapper), DataKeyNotAuthenticError);
  });

  it('rejects an expectation that differs in ANY single AAD field', async () => {
    const dir = custodyDir('aad-fields');
    const wrapper = new FileKeyWrapper({ dir });
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);
    const mutations: ReadonlyArray<EnvelopeAad> = [
      { ...ACME, tenantId: 'acme-eu' },
      { ...ACME, credentialBindingId: 'b-124' },
      { ...ACME, providerSlot: 'openai/admin-key' },
      { ...ACME, credentialVersion: 8 },
      { ...ACME, schemaVersion: 2 },
    ];
    for (const expected of mutations) {
      await assert.rejects(openEnvelope(envelope, expected, wrapper), EnvelopeAadMismatchError);
    }
  });

  it('rejects an envelope that lies about its kekVersion or kekId', async () => {
    const dir = custodyDir('lying-kek');
    const wrapper = new FileKeyWrapper({ dir });
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);
    wrapper.rotateKek(); // so version 2 exists and is a plausible lie

    await assert.rejects(openEnvelope({ ...envelope, kekVersion: 2 }, ACME, wrapper), DataKeyNotAuthenticError);
    await assert.rejects(openEnvelope({ ...envelope, kekVersion: 99 }, ACME, wrapper), DataKeyNotAuthenticError);
    await assert.rejects(openEnvelope({ ...envelope, kekId: 'urn:tokedex:file-kek:someone-elses' }, ACME, wrapper), DataKeyNotAuthenticError);
    assert.deepEqual(await openEnvelope(envelope, ACME, wrapper), SECRET);
  });

  it('rejects a wrapped DEK minted by a DIFFERENT install, even byte-identically shaped', async () => {
    // Two self-hosters, two key files. A row copied from one into the other must
    // not open — this is the "leaked backup restored elsewhere" case the tier
    // claims to defend, exercised rather than asserted in prose.
    const mine = new FileKeyWrapper({ dir: custodyDir('mine') });
    const theirs = new FileKeyWrapper({ dir: custodyDir('theirs') });
    const stolen = await sealEnvelope(SECRET, ACME, theirs);
    await assert.rejects(openEnvelope(stolen, ACME, mine), DataKeyNotAuthenticError);
  });

  it('rejects a flipped byte anywhere in the ciphertext or the wrapped DEK', async () => {
    const dir = custodyDir('bitflip');
    const wrapper = new FileKeyWrapper({ dir });
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);

    for (const index of [0, Math.floor(envelope.ciphertext.length / 2), envelope.ciphertext.length - 1]) {
      const ciphertext = Uint8Array.from(envelope.ciphertext);
      ciphertext[index] = (ciphertext[index] ?? 0) ^ 0x01;
      await assert.rejects(openEnvelope({ ...envelope, ciphertext }, ACME, wrapper), EnvelopeDecryptionError);
    }
    for (const index of [0, envelope.wrappedDek.length - 1]) {
      const wrappedDek = Uint8Array.from(envelope.wrappedDek);
      wrappedDek[index] = (wrappedDek[index] ?? 0) ^ 0x01;
      await assert.rejects(openEnvelope({ ...envelope, wrappedDek }, ACME, wrapper), DataKeyNotAuthenticError);
    }
    await assert.rejects(openEnvelope({ ...envelope, wrappedDek: envelope.wrappedDek.subarray(0, 8) }, ACME, wrapper), DataKeyNotAuthenticError);
  });

  it('mints a unique DEK for every seal', async () => {
    const dir = custodyDir('unique-deks');
    const wrapper = new FileKeyWrapper({ dir });
    const deks = new Set<string>();
    const runs = 50;
    for (let index = 0; index < runs; index += 1) {
      const aad: EnvelopeAad = { ...ACME, credentialBindingId: `b-${index}` };
      const envelope = await sealEnvelope(SECRET, aad, wrapper);
      const context = withKekIdentity(encryptionContextFromAad(aad), envelope.kekId, envelope.kekVersion);
      deks.add(Buffer.from(await wrapper.unwrapDataKey(envelope.wrappedDek, context)).toString('hex'));
    }
    assert.equal(deks.size, runs, 'DEK reuse detected');
  });
});

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
