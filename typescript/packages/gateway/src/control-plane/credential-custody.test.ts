// The credential-custody seam, tested where the acceptance suite
// cannot reach: the failure arms.
//
// The end-to-end acceptance test (`byok-file-kek-acceptance.test.ts`) proves the
// HAPPY PATH with a real CLI child process, a real KEK file and a real restart.
// What it cannot cheaply produce is a KEK that refuses to work, a store that was
// half-migrated, or an envelope moved to the wrong binding — and those are the
// arms where "falls back to plaintext" would hide. So they live here.

import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { InMemoryKeyWrapper, deserializeEnvelope, rewrapEnvelope, serializeEnvelope, type KeyWrapper, type StoredEnvelope } from '@tokedex/credential-envelope';
import { createCredentialCustody, credentialAad } from './credential-custody.js';
import { testCredentialCustody } from './credential-custody.fixtures.js';
import { setSealedKey } from './operations.js';
import { isGatewayError } from '@tokedex/engine';
import type { StoreState } from '../config/store-state.js';
import { ROOT_ENV } from '../test-env.fixtures.js';

const SECRET = 'sk-custody-unit-7f2a91c4';

function base(overrides: Partial<StoreState> = {}): StoreState {
  return {
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('mk', ROOT_ENV)},
    },
    ...overrides,
  };
}

function alteredStoredEnvelopes(stored: StoredEnvelope): ReadonlyArray<readonly [string, StoredEnvelope]> {
  // Keep ciphertext and credentialVersion fixed. These are the exact fields a
  // ciphertext-only cache key misses, including AAD and KEK-wrap authenticity.
  return [
    ['schemaVersion', { ...stored, schemaVersion: stored.schemaVersion + 1 }],
    ['nonce', { ...stored, nonce: `${stored.nonce}A` }],
    ['algorithm', { ...stored, algorithm: 'tampered-algorithm' }],
    ['wrappedDek', { ...stored, wrappedDek: `${stored.wrappedDek}A` }],
    ['kekId', { ...stored, kekId: `${stored.kekId}:tampered` }],
    ['kekVersion', { ...stored, kekVersion: stored.kekVersion + 1 }],
    ['aad', { ...stored, aad: { ...stored.aad, credentialBindingId: 'TAMPERED_BINDING' } }],
    ['createdAt', { ...stored, createdAt: '2000-01-01T00:00:00.000Z' }],
    ['rewrappedAt', { ...stored, rewrappedAt: '2000-01-01T00:00:00.000Z' }],
  ];
}

function reorderedStoredEnvelope(stored: StoredEnvelope): StoredEnvelope {
  // A JSON parse/stringify or a different store implementation need not retain
  // property insertion order. Identity is schema-canonical, not object-order.
  return {
    rewrappedAt: stored.rewrappedAt,
    createdAt: stored.createdAt,
    aad: {
      schemaVersion: stored.aad.schemaVersion,
      credentialVersion: stored.aad.credentialVersion,
      providerSlot: stored.aad.providerSlot,
      credentialBindingId: stored.aad.credentialBindingId,
      tenantId: stored.aad.tenantId,
    },
    kekVersion: stored.kekVersion,
    kekId: stored.kekId,
    wrappedDek: stored.wrappedDek,
    algorithm: stored.algorithm,
    nonce: stored.nonce,
    ciphertext: stored.ciphertext,
    schemaVersion: stored.schemaVersion,
  };
}

describe('credential custody: sealing', () => {
  it('seals the RAW credential bytes — ciphertext is exactly plaintext + the GCM tag', async () => {
    // Pinned because it is the assertion that catches a JSON wrapper or a double
    // encoding creeping in: both would still "work", and both would break the
    // cross-language envelope contract (spec/credential-envelopes.md) silently.
    const stored = (await testCredentialCustody().seal(base(), 'OPENAI_API_KEY', SECRET)).stored;
    assert.equal(Buffer.from(stored.ciphertext, 'base64').length, SECRET.length + 16);
    // …and nothing in the serialized row carries the credential, in any encoding
    // a leak could hide in.
    const serialized = JSON.stringify(stored);
    for (const encoded of [SECRET, Buffer.from(SECRET).toString('base64'), Buffer.from(SECRET).toString('hex')]) {
      assert.equal(serialized.includes(encoded), false, 'the stored envelope discloses the credential');
    }
  });

  it('binds the envelope to its BINDING NAME, so a row moved to another key fails to open', async () => {
    // The property that makes `sealedKeys` a map rather than a list: an operator
    // (or a bad migration) that renames a row must get a hard failure, not a
    // gateway quietly presenting one provider's key under another's binding.
    const wrapper = new InMemoryKeyWrapper();
    const custody = createCredentialCustody({}, { keyWrapper: () => wrapper });
    const { stored, credentialVersion } = await custody.seal(base(), 'OPENAI_API_KEY', SECRET);

    const transplanted = setSealedKey(base(), 'ANTHROPIC_API_KEY', stored, credentialVersion);
    await assert.rejects(
      () => createCredentialCustody({}, { keyWrapper: () => wrapper }).prime(transplanted),
      (error: unknown) => isGatewayError(error) && error.kind === 'Configuration',
      'an envelope opened under a different binding name — the AAD is not actually binding'
    );
  });

  it('the AAD names the binding and never a cloud KMS tenant', () => {
    const aad = credentialAad('OPENAI_API_KEY', 1);
    assert.equal(aad.credentialBindingId, 'OPENAI_API_KEY');
    assert.equal(aad.tenantId, 'oss-single-tenant');
    assert.equal(aad.schemaVersion, 1);
  });

  it('does not expose a mutable staged envelope capability', async () => {
    const custody = testCredentialCustody();
    const staged = await custody.seal(base(), 'OPENAI_API_KEY', SECRET);
    const state = setSealedKey(base(), 'OPENAI_API_KEY', staged.stored, staged.credentialVersion);

    assert.throws(() => {
      (staged.stored as { nonce: string }).nonce = 'tampered';
    }, TypeError);
    assert.equal(custody.resolveBinding(state, 'OPENAI_API_KEY'), SECRET);
    staged.commit();
    assert.equal(custody.resolveBinding(state, 'OPENAI_API_KEY'), SECRET);
  });
});

describe('credential custody: resolution at boot', () => {
  it('primes every sealed row, and resolve() hands back exactly those bindings', async () => {
    // ONE KEK, TWO CUSTODY INSTANCES — the in-process stand-in for the restart
    // the acceptance suite performs for real with a `0600` file. The second
    // instance shares no cache with the first, so a `resolve()` that only ever
    // worked because the sealing instance remembered the value would fail here.
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:reboot' });
    const first = createCredentialCustody({}, { keyWrapper: () => kek });
    const sealed = await first.seal(base(), 'OPENAI_API_KEY', SECRET);
    const state = setSealedKey(base(), 'OPENAI_API_KEY', sealed.stored, sealed.credentialVersion);

    const rebooted = createCredentialCustody({}, { keyWrapper: () => kek });
    await rebooted.prime(state);
    assert.deepEqual(rebooted.resolve(state), { OPENAI_API_KEY: SECRET });
    assert.equal(rebooted.resolveBinding(state, 'OPENAI_API_KEY'), SECRET);
    assert.equal(rebooted.isBindingReady(state, 'OPENAI_API_KEY'), true);
  });

  it('FAILS CLOSED when a sealed row was never primed — it must not silently fall through to the environment', () => {
    // The specific defect this forbids: `resolve` returning `{}` for a row it
    // could not open, so `{ ...process.env, ...resolved }` leaves whatever the
    // ambient environment holds for that name in force. That is how a gateway
    // presents the WRONG key to an upstream while looking healthy.
    const custody = testCredentialCustody();
    const state: StoreState = {
      ...base(),
      sealedKeys: { OPENAI_API_KEY: { ciphertext: 'x', nonce: 'y', wrappedDek: 'z', kekId: 'k' } as never },
    };
    assert.throws(
      () => custody.resolve(state),
      (error: unknown) => isGatewayError(error) && /never opened into this process/.test(error.message),
      'resolve() must throw rather than omit a binding it could not open'
    );
    assert.throws(
      () => custody.resolveBinding(state, 'OPENAI_API_KEY'),
      (error: unknown) => isGatewayError(error) && /never opened into this process/.test(error.message),
      'resolveBinding() must preserve resolve()\'s fail-closed guarantee'
    );
    assert.equal(custody.isBindingReady(state, 'OPENAI_API_KEY'), false);
  });

  it('does not mark empty staged, committed, or primed sealed credentials ready', async () => {
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:empty-readiness' });
    const writer = createCredentialCustody({}, { keyWrapper: () => kek });
    const staged = await writer.seal(base(), 'OPENAI_API_KEY', '');
    const state = setSealedKey(base(), 'OPENAI_API_KEY', staged.stored, staged.credentialVersion);

    // This check is cache-only: it must not open/decrypt the envelope merely
    // to answer a public discovery or routing readiness query.
    assert.equal(writer.isBindingReady(state, 'OPENAI_API_KEY'), false);
    staged.commit();
    assert.equal(writer.isBindingReady(state, 'OPENAI_API_KEY'), false);

    let unwraps = 0;
    const counting: KeyWrapper = {
      generateDataKey(context) {
        return kek.generateDataKey(context);
      },
      async unwrapDataKey(wrapped, context) {
        unwraps += 1;
        return kek.unwrapDataKey(wrapped, context);
      },
    };
    const rebooted = createCredentialCustody({}, { keyWrapper: () => counting });
    await rebooted.prime(state);
    const unwrapsAfterPrime = unwraps;
    assert.equal(rebooted.isBindingReady(state, 'OPENAI_API_KEY'), false);
    assert.equal(unwraps, unwrapsAfterPrime, 'readiness must not decrypt a sealed envelope');
  });

  it('publishes no partial refresh cache when a later sealed row fails validation', async () => {
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:atomic-prime' });
    const writer = createCredentialCustody({}, { keyWrapper: () => kek });
    const old = await writer.seal(base(), 'OPENAI_API_KEY', 'old');
    const oldState = setSealedKey(base(), 'OPENAI_API_KEY', old.stored, old.credentialVersion);
    const replacement = await writer.seal(oldState, 'OPENAI_API_KEY', 'new');
    const broken: StoreState = {
      ...setSealedKey(oldState, 'OPENAI_API_KEY', replacement.stored, replacement.credentialVersion),
      sealedKeys: {
        ...setSealedKey(oldState, 'OPENAI_API_KEY', replacement.stored, replacement.credentialVersion).sealedKeys,
        ANTHROPIC_API_KEY: { ciphertext: 'bad', nonce: 'bad', wrappedDek: 'bad', kekId: 'bad' } as never,
      },
    };
    const custody = createCredentialCustody({}, { keyWrapper: () => kek });
    await custody.prime(oldState);
    await assert.rejects(() => custody.prime(broken));
    assert.equal(custody.resolveBinding(oldState, 'OPENAI_API_KEY'), 'old');
    assert.throws(() => custody.resolveBinding(broken, 'OPENAI_API_KEY'), /never opened into this process/);
  });


  it('does not lend staged, committed, or primed plaintext to a metadata-rewritten envelope', async () => {
    // Same ciphertext and credentialVersion are not envelope identity. Every
    // stored field participates, so no mutation can reuse plaintext admitted for
    // the original authenticated record while avoiding an open/validation pass.
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:complete-envelope-identity' });
    const custody = createCredentialCustody({}, { keyWrapper: () => kek });
    const staged = await custody.seal(base(), 'OPENAI_API_KEY', SECRET);
    const original = setSealedKey(base(), 'OPENAI_API_KEY', staged.stored, staged.credentialVersion);
    const altered = alteredStoredEnvelopes(staged.stored);

    for (const [field, stored] of altered) {
      const rewritten = setSealedKey(base(), 'OPENAI_API_KEY', stored, staged.credentialVersion);
      assert.throws(() => custody.resolveBinding(rewritten, 'OPENAI_API_KEY'), /never opened into this process/, `staged cache accepted rewritten ${field}`);
    }

    staged.commit();
    assert.equal(custody.resolveBinding(original, 'OPENAI_API_KEY'), SECRET);
    const reordered = setSealedKey(base(), 'OPENAI_API_KEY', reorderedStoredEnvelope(staged.stored), staged.credentialVersion);
    assert.equal(custody.resolveBinding(reordered, 'OPENAI_API_KEY'), SECRET, 'equivalent stored JSON must not depend on property insertion order');
    for (const [field, stored] of altered) {
      const rewritten = setSealedKey(base(), 'OPENAI_API_KEY', stored, staged.credentialVersion);
      assert.throws(() => custody.resolveBinding(rewritten, 'OPENAI_API_KEY'), /never opened into this process/, `committed cache accepted rewritten ${field}`);
    }

    const rebooted = createCredentialCustody({}, { keyWrapper: () => kek });
    await rebooted.prime(original);
    for (const [field, stored] of altered) {
      const rewritten = setSealedKey(base(), 'OPENAI_API_KEY', stored, staged.credentialVersion);
      assert.throws(() => rebooted.resolveBinding(rewritten, 'OPENAI_API_KEY'), /never opened into this process/, `primed cache accepted rewritten ${field}`);
    }
  });

  it('admits a legitimate rewrap only after that complete record has been opened', async () => {
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:rewrap-identity' });
    const writer = createCredentialCustody({}, { keyWrapper: () => kek });
    const staged = await writer.seal(base(), 'OPENAI_API_KEY', SECRET);
    const before = setSealedKey(base(), 'OPENAI_API_KEY', staged.stored, staged.credentialVersion);
    kek.rotateKek();
    const rewrapped = serializeEnvelope(await rewrapEnvelope(deserializeEnvelope(staged.stored), kek));
    const after = setSealedKey(base(), 'OPENAI_API_KEY', rewrapped, staged.credentialVersion);
    const custody = createCredentialCustody({}, { keyWrapper: () => kek });

    await custody.prime(before);
    assert.equal(custody.resolveBinding(before, 'OPENAI_API_KEY'), SECRET);
    assert.throws(() => custody.resolveBinding(after, 'OPENAI_API_KEY'), /never opened into this process/);

    await custody.prime(after);
    assert.equal(custody.resolveBinding(before, 'OPENAI_API_KEY'), SECRET, 'a rotation walk still needs the pre-rewrap snapshot');
    assert.equal(custody.resolveBinding(after, 'OPENAI_API_KEY'), SECRET);
  });

  it('captures a frozen row before another row opens during prime', async () => {
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:prime-snapshot' });
    const writer = createCredentialCustody({}, { keyWrapper: () => kek });
    const first = await writer.seal(base(), 'ANTHROPIC_API_KEY', 'sk-anthropic');
    const oneRow = setSealedKey(base(), 'ANTHROPIC_API_KEY', first.stored, first.credentialVersion);
    const second = await writer.seal(oneRow, 'OPENAI_API_KEY', SECRET);
    const expected = setSealedKey(oneRow, 'OPENAI_API_KEY', second.stored, second.credentialVersion);
    const refreshState: StoreState = {
      ...expected,
      sealedKeys: {
        ANTHROPIC_API_KEY: { ...first.stored, aad: { ...first.stored.aad } },
        OPENAI_API_KEY: { ...second.stored, aad: { ...second.stored.aad } },
      },
    };
    let unwraps = 0;
    let secondRowStarted!: () => void;
    const secondRowStartedPromise = new Promise<void>((resolve) => { secondRowStarted = resolve; });
    let releaseSecondRow!: () => void;
    const releaseSecondRowPromise = new Promise<void>((resolve) => { releaseSecondRow = resolve; });
    const delayed: KeyWrapper = {
      generateDataKey(context) {
        return kek.generateDataKey(context);
      },
      async unwrapDataKey(wrapped, context) {
        unwraps += 1;
        if (unwraps === 2) {
          secondRowStarted();
          await releaseSecondRowPromise;
        }
        return kek.unwrapDataKey(wrapped, context);
      },
      rewrapDataKey(wrapped, sourceContext, baseContext) {
        return kek.rewrapDataKey!(wrapped, sourceContext, baseContext);
      },
    };
    const custody = createCredentialCustody({}, { keyWrapper: () => delayed });
    const refreshing = custody.prime(refreshState);
    await secondRowStartedPromise;
    (refreshState.sealedKeys!.ANTHROPIC_API_KEY as { nonce: string }).nonce += 'A';
    releaseSecondRow();
    await refreshing;

    assert.equal(custody.resolveBinding(expected, 'ANTHROPIC_API_KEY'), 'sk-anthropic');
    assert.throws(() => custody.resolveBinding(refreshState, 'ANTHROPIC_API_KEY'), /never opened into this process/);
  });

  it('captures later rows and versions before the first prime unwrap awaits', async () => {
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:complete-prime-snapshot' });
    const writer = createCredentialCustody({}, { keyWrapper: () => kek });
    const first = await writer.seal(base(), 'ANTHROPIC_API_KEY', 'sk-anthropic');
    const oneRow = setSealedKey(base(), 'ANTHROPIC_API_KEY', first.stored, first.credentialVersion);
    const second = await writer.seal(oneRow, 'OPENAI_API_KEY', SECRET);
    const expected = setSealedKey(oneRow, 'OPENAI_API_KEY', second.stored, second.credentialVersion);
    const refreshState: StoreState = {
      ...expected,
      sealedKeys: {
        ANTHROPIC_API_KEY: { ...first.stored, aad: { ...first.stored.aad } },
        OPENAI_API_KEY: { ...second.stored, aad: { ...second.stored.aad } },
      },
      credentialVersions: { ...expected.credentialVersions },
    };
    let firstRowStarted!: () => void;
    const firstRowStartedPromise = new Promise<void>((resolve) => { firstRowStarted = resolve; });
    let releaseFirstRow!: () => void;
    const releaseFirstRowPromise = new Promise<void>((resolve) => { releaseFirstRow = resolve; });
    const delayed: KeyWrapper = {
      generateDataKey(context) {
        return kek.generateDataKey(context);
      },
      async unwrapDataKey(wrapped, context) {
        firstRowStarted();
        await releaseFirstRowPromise;
        return kek.unwrapDataKey(wrapped, context);
      },
      rewrapDataKey(wrapped, sourceContext, baseContext) {
        return kek.rewrapDataKey!(wrapped, sourceContext, baseContext);
      },
    };
    const custody = createCredentialCustody({}, { keyWrapper: () => delayed });
    const refreshing = custody.prime(refreshState);
    await firstRowStartedPromise;
    (refreshState.sealedKeys!.OPENAI_API_KEY as { nonce: string }).nonce += 'A';
    const mutableVersions = refreshState.credentialVersions as Record<string, number>;
    mutableVersions.OPENAI_API_KEY = mutableVersions.OPENAI_API_KEY! + 1;
    releaseFirstRow();
    await refreshing;

    assert.equal(custody.resolveBinding(expected, 'ANTHROPIC_API_KEY'), 'sk-anthropic');
    assert.equal(custody.resolveBinding(expected, 'OPENAI_API_KEY'), SECRET);
    assert.throws(() => custody.resolveBinding(refreshState, 'OPENAI_API_KEY'), /never opened into this process/);
  });


  it('a KEK that cannot be established is a hard error, never a plaintext write', async () => {
    const broken: KeyWrapper = {
      generateDataKey: () => Promise.reject(new Error('KEK file is unreadable')),
      unwrapDataKey: () => Promise.reject(new Error('KEK file is unreadable')),
    };
    const custody = createCredentialCustody({}, { keyWrapper: () => broken });
    await assert.rejects(
      () => custody.seal(base(), 'OPENAI_API_KEY', SECRET),
      (error: unknown) => {
        assert.ok(isGatewayError(error) && error.kind === 'Configuration');
        // The message must name the tier problem WITHOUT echoing the credential.
        assert.equal((error as Error).message.includes(SECRET), false, 'the custody error echoed the credential it failed to seal');
        return true;
      }
    );
  });
});

describe('credential custody: credentialVersion actually versions', () => {
  it('a REPLACED binding cannot be reopened from its OLD envelope', async () => {
    // THE ANTI-RESURRECTION PROPERTY in spec/credential-envelopes.md requires
    // the authoritative version to advance after replacement. Previously
    // `credentialAad` returned a hard-coded 1 — so EVERY envelope for a binding shared one AAD and an old
    // one dropped back into the row opened exactly as well as the new one.
    //
    // The version has to live OUTSIDE the envelope to mean anything: an
    // attacker-supplied envelope carries its own AAD block, so a version read
    // from it would just be whatever the old envelope said. It is a store column
    // (`StoreState.credentialVersions`), reconstructed at open time like every
    // other AAD field.
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:resurrection' });
    const custody = createCredentialCustody({}, { keyWrapper: () => kek });

    const initial = base();
    const first = await custody.seal(initial, 'OPENAI_API_KEY', 'sk-compromised');
    assert.equal(first.credentialVersion, 1, 'a brand-new binding starts at version 1');
    const afterFirst = setSealedKey(initial, 'OPENAI_API_KEY', first.stored, first.credentialVersion);

    const second = await custody.seal(afterFirst, 'OPENAI_API_KEY', 'sk-rotated');
    assert.equal(second.credentialVersion, 2, 'REPLACING a binding must advance the version');
    const afterSecond = setSealedKey(afterFirst, 'OPENAI_API_KEY', second.stored, second.credentialVersion);
    assert.equal(afterSecond.credentialVersions?.['OPENAI_API_KEY'], 2);

    // THE ATTACK: paste the retired envelope back into the row. The version
    // column is what the gateway trusts, and it still says 2 — the attacker has
    // an old envelope, not the store's expectation of which one is current.
    const resurrected: StoreState = { ...afterSecond, sealedKeys: { OPENAI_API_KEY: first.stored } };
    await assert.rejects(
      () => createCredentialCustody({}, { keyWrapper: () => kek }).prime(resurrected),
      (error: unknown) => isGatewayError(error) && error.kind === 'Configuration',
      'a retired envelope was restored under a binding that had moved past it'
    );

    // …and the CURRENT envelope still opens, so the check above is not simply
    // "nothing opens any more".
    const healthy = createCredentialCustody({}, { keyWrapper: () => kek });
    await healthy.prime(afterSecond);
    assert.deepEqual(healthy.resolve(afterSecond), { OPENAI_API_KEY: 'sk-rotated' });
  });


  it('an install written before the version column existed still opens at version 1', async () => {
    // Backwards compatibility, and the reason the default is 1 rather than 0: an
    // existing store has `sealedKeys` sealed under the hard-coded 1 and no
    // `credentialVersions` map at all. Treating "absent" as anything else would
    // make every pre-existing credential unopenable on upgrade.
    const kek = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-kek:legacy-version' });
    const sealing = createCredentialCustody({}, { keyWrapper: () => kek });
    const staged = await sealing.seal(base(), 'OPENAI_API_KEY', SECRET);
    // An older store shape: the envelope, with NO version column beside it.
    const legacy: StoreState = { ...base(), sealedKeys: { OPENAI_API_KEY: staged.stored } };
    assert.equal(legacy.credentialVersions, undefined);

    const rebooted = createCredentialCustody({}, { keyWrapper: () => kek });
    await rebooted.prime(legacy);
    assert.deepEqual(rebooted.resolve(legacy), { OPENAI_API_KEY: SECRET });

    // …and the next write on top of it advances to 2 rather than re-using 1.
    assert.equal((await rebooted.seal(legacy, 'OPENAI_API_KEY', 'sk-next')).credentialVersion, 2);
  });

});

describe('credential custody: a seal is STAGED until the commit succeeds', () => {

  it('a staged value answers ONLY for the state that carries its own envelope', async () => {
    // Why staging is safe rather than merely brief. The candidate mid-commit must
    // resolve — `prepare` builds the data plane from it before anything is
    // persisted — but no OTHER state may see it, because no other state carries
    // that envelope. This is what makes the exposure window empty rather than
    // small, without relying on mutations being serialised.
    const custody = testCredentialCustody();
    const first = await custody.seal(base(), 'OPENAI_API_KEY', SECRET);
    first.commit();
    const durable = setSealedKey(base(), 'OPENAI_API_KEY', first.stored, first.credentialVersion);

    const staged = await custody.seal(durable, 'OPENAI_API_KEY', 'sk-in-flight');
    const candidate = setSealedKey(durable, 'OPENAI_API_KEY', staged.stored, staged.credentialVersion);

    assert.deepEqual(custody.resolve(candidate), { OPENAI_API_KEY: 'sk-in-flight' }, 'the candidate being prepared must resolve');
    assert.deepEqual(custody.resolve(durable), { OPENAI_API_KEY: SECRET }, 'a state built from what is durable must NOT see a staged value');
  });


  it('the handle whose envelope became durable promotes its plaintext even after a later seal of the same binding', async () => {
    // Two writers seal from the same base state; the FIRST one's envelope is
    // what the store actually kept. Its commit — the caller's statement that
    // exactly this envelope became durable — must put its plaintext in the
    // cache. Anything else leaves a durable row that either fails closed or
    // resolves to a value it was never sealed over.
    const custody = testCredentialCustody();
    const landed = await custody.seal(base(), 'OPENAI_API_KEY', 'sk-landed');
    const inFlight = await custody.seal(base(), 'OPENAI_API_KEY', 'sk-never-durable');
    const durable = setSealedKey(base(), 'OPENAI_API_KEY', landed.stored, landed.credentialVersion);

    landed.commit();
    inFlight.discard();
    assert.deepEqual(custody.resolve(durable), { OPENAI_API_KEY: 'sk-landed' });
  });

  it('forget() drops a staged seal too, so a deleted binding cannot be resurrected by a late commit', async () => {
    const custody = testCredentialCustody();
    const staged = await custody.seal(base(), 'OPENAI_API_KEY', SECRET);
    const state = setSealedKey(base(), 'OPENAI_API_KEY', staged.stored, staged.credentialVersion);
    custody.forget('OPENAI_API_KEY');
    staged.commit();
    assert.throws(() => custody.resolve(state), (error: unknown) => isGatewayError(error) && error.kind === 'Configuration');
  });
});
