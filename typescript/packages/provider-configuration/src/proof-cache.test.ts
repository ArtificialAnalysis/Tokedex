import assert from 'node:assert/strict';
import { test } from 'vitest';

import { assertArtifactDigestThenSecretFree, assertSecretFreeSealedArtifacts, sealArtifact } from './artifact-digests.js';
import { compileProviderConfiguration, validateCompiledProviderConfiguration } from './compiler.js';
import { provenInFull, secretScansRun } from './proof-cache.js';
import { createUpstreamCapabilityAuthority } from './upstream-capabilities.js';
import {
  fixtureAdapterRegistry,
  fixtureBehaviorContractRegistry,
  fixtureCatalogue,
  fixtureProjectionContractRegistry,
  fixtureRoutingStrategyRegistry,
  fixtureTenant,
} from './provider-configuration.fixtures.js';

const sources = () => ({
  catalogue: fixtureCatalogue(),
  tenantConfiguration: fixtureTenant(),
  adapterRegistry: fixtureAdapterRegistry(),
  behaviorContractRegistry: fixtureBehaviorContractRegistry(),
  projectionContractRegistry: fixtureProjectionContractRegistry(),
  routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
});

// A gateway store reads its sealed closure from disk on every operation, so
// each read hands the compiler an equal but fresh copy.
const reread = <Value>(value: Value): Value => JSON.parse(JSON.stringify(value)) as Value;

test('an unchanged catalogue is compiled once across store reads, and a changed byte is proved afresh', () => {
  const stored = sources();
  const before = provenInFull();
  const first = compileProviderConfiguration(reread(stored));
  const proofsForFirst = provenInFull() - before;
  assert.ok(proofsForFirst > 0);

  for (let read = 0; read < 3; read += 1) {
    const again = compileProviderConfiguration(reread(stored));
    assert.deepEqual(again, first);
    assert.notEqual(again, first, 'every caller gets its own copy');
  }
  assert.equal(provenInFull() - before, proofsForFirst, 'three more reads of the same bytes ran no proof');

  // A caller altering the copy it was served cannot alter the next caller's.
  for (const served of [first, compileProviderConfiguration(reread(stored))]) {
    (served.deployments as { deploymentId: string }[]).splice(0);
    assert.notEqual(compileProviderConfiguration(reread(stored)).deployments.length, 0);
  }

  // Editing the catalogue without resealing it keeps the declared digest, so
  // a cache trusting the digest would accept it; this one re-proves and refuses.
  const tampered = reread(stored);
  const provider = (tampered.catalogue as { providers: { displayName: string }[] }).providers[0]!;
  provider.displayName = `${provider.displayName} (edited)`;
  const beforeTampered = provenInFull();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.throws(() => compileProviderConfiguration(tampered), /catalogue\.v1 (revision|content digest) does not match/);
  }
  assert.equal(provenInFull() - beforeTampered, 2, 'a refused proof is never kept');
});


// The cases below each pin one safety property of the kept proofs and scans.
// Labels are unique per run so no case meets a digest another case remembered.

const FAKE_SECRET = 'Bearer abcdefghijklmnop';
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests edit sealed documents as plain JSON
type Loose = any;
const looseSources = (): Loose => reread(sources());
const reseal = (domain: string, document: Loose): Loose => {
  const { revision: _revision, contentDigest: _digest, ...body } = document as Record<string, unknown>;
  return sealArtifact(domain, body as { revisionInputs: Record<string, string> });
};
const unique = () => `case-${String(Math.random())}`;
const trustedAuthority = () => createUpstreamCapabilityAuthority(fixtureBehaviorContractRegistry(), { adapterRegistry: fixtureAdapterRegistry() });

test('a clean forgery under a secret document\'s digest never clears that digest', () => {
  for (const check of [
    (document: Loose) => { assertSecretFreeSealedArtifacts([['probe.v1', document]]); },
    (document: Loose) => { assertArtifactDigestThenSecretFree('probe.v1', document); },
  ]) {
    const secret = sealArtifact('probe.v1', { revisionInputs: { label: unique() }, note: FAKE_SECRET });
    const forgery = { ...secret, note: 'ordinary text' };
    assert.throws(() => check(forgery), /content digest does not match/);
    assert.throws(() => check(forgery), /content digest does not match/);
    assert.throws(() => check(secret), /Secret-like value rejected/);
    assert.throws(() => check(secret), /Secret-like value rejected/);
  }
});

test('a batch with one failing document remembers none of its digests as clean', () => {
  const label = unique();
  const clean = sealArtifact('probe.v1', { revisionInputs: { label: `${label}-clean` }, note: 'ordinary text' });
  const secret = sealArtifact('probe.v1', { revisionInputs: { label }, note: FAKE_SECRET });
  const forgery = { ...secret, note: 'ordinary text' };
  assert.throws(() => { assertSecretFreeSealedArtifacts([['probe.v1', clean], ['probe.v1', forgery]]); }, /content digest does not match/);
  assert.throws(() => { assertSecretFreeSealedArtifacts([['probe.v1', secret]]); }, /Secret-like value rejected/);
  const before = secretScansRun();
  assertSecretFreeSealedArtifacts([['probe.v1', clean]]);
  assert.equal(secretScansRun() - before, 1, 'the clean neighbour was not remembered from the failed batch');
  // The same document under another domain is a different digest.
  assert.throws(() => { assertSecretFreeSealedArtifacts([['other.v1', clean]]); }, /does not match/);
});

test('a remembered clean digest never covers a document whose bytes changed', () => {
  const clean = sealArtifact('probe.v1', { revisionInputs: { label: unique() }, note: 'ordinary text' });
  for (let run = 0; run < 3; run += 1) assertSecretFreeSealedArtifacts([['probe.v1', clean]]);
  assertArtifactDigestThenSecretFree('probe.v1', clean);
  assert.throws(() => { assertSecretFreeSealedArtifacts([['probe.v1', { ...clean, note: FAKE_SECRET } as Loose]]); }, /Secret-like value rejected/);
  assert.throws(() => { assertArtifactDigestThenSecretFree('probe.v1', { ...clean, note: FAKE_SECRET } as Loose); }, /content digest does not match/);
  assert.throws(() => { assertSecretFreeSealedArtifacts([['probe.v1', { ...clean, apiKey: 'x' } as Loose]]); }, /Secret-bearing key rejected/);
});

test('the digest-then-scan check scans a verified digest once and a new one every time', () => {
  const document = sealArtifact('probe.v1', { revisionInputs: { label: unique() }, note: 'ordinary text' });
  const before = secretScansRun();
  assertArtifactDigestThenSecretFree('probe.v1', document);
  assertArtifactDigestThenSecretFree('probe.v1', reread(document));
  assert.equal(secretScansRun() - before, 1);
  const secret = sealArtifact('probe.v1', { revisionInputs: { label: unique() }, note: FAKE_SECRET });
  assert.throws(() => { assertArtifactDigestThenSecretFree('probe.v1', secret); }, /Secret-like value rejected/);
  assert.throws(() => { assertArtifactDigestThenSecretFree('probe.v1', secret); }, /Secret-like value rejected/);
});

test('a secret is still reported ahead of a document canonical JSON refuses', () => {
  const sealed = sealArtifact('probe.v1', { revisionInputs: { label: unique() }, note: 'ordinary text' });
  const both = { ...sealed, note: `${FAKE_SECRET} \uD800` };
  assert.throws(() => { assertSecretFreeSealedArtifacts([['probe.v1', both]]); }, /Secret-like value rejected/);
  assert.throws(() => { assertSecretFreeSealedArtifacts([['probe.v1', { ...sealed, note: '\uD800' } as Loose]]); }, /unpaired surrogate/);
});


test('a proof is kept per immutable authority identity and never for a caller-built authority', () => {
  const compiled = compileProviderConfiguration(looseSources());
  const trusted = trustedAuthority();
  validateCompiledProviderConfiguration(reread(compiled), trusted);
  const before = provenInFull();
  validateCompiledProviderConfiguration(reread(compiled), trusted);
  assert.equal(provenInFull(), before, 'the same immutable authority reuses its proof');

  validateCompiledProviderConfiguration(reread(compiled), trustedAuthority());
  assert.equal(provenInFull(), before + 1, 'another authority built from the same bytes proves in full');

  const other = reread(fixtureBehaviorContractRegistry()) as Loose;
  other.revisionInputs.authorityRevision += '-other';
  const foreign = createUpstreamCapabilityAuthority(reseal('behavior-contract-registry-snapshot.v1', other), { adapterRegistry: fixtureAdapterRegistry() });
  assert.throws(() => validateCompiledProviderConfiguration(reread(compiled), foreign), /behavior registry digest does not match/);

  let revoke = false;
  const mutable = { ...trusted, getBehaviorContract: (id: string) => revoke ? undefined : trusted.getBehaviorContract(id) };
  validateCompiledProviderConfiguration(reread(compiled), mutable);
  revoke = true;
  assert.throws(() => validateCompiledProviderConfiguration(reread(compiled), mutable), /contract|Untrusted/);
});




test('a value that cannot be snapshotted is proved in full every time and never kept', () => {
  const stored = looseSources();
  const proxied = new Proxy(stored, {});
  const before = provenInFull();
  const first = compileProviderConfiguration(proxied);
  const perCompile = provenInFull() - before;
  assert.ok(perCompile > 0);
  compileProviderConfiguration(proxied);
  assert.equal(provenInFull() - before, 2 * perCompile, 'the second compile proved in full again');
  assert.deepEqual(first, compileProviderConfiguration(reread(stored)));
});
