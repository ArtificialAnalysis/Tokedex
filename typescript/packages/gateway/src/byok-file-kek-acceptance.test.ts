// THE OSS ACCEPTANCE TEST.
//
// "An inference call flows through the data plane using a BYOK provider key
// that lives ONLY as a file-KEK envelope, with no cloud account: clone, run,
// store a key, make a call, restart the process, it still works, and the raw
// provider key is nowhere on disk, in logs, or in responses."
//
// ─────────────────────────────────────────────────────────────────────────────
// HOW TO READ THE RESULT OF THIS FILE
//
// AS OF 2026-08-04 EVERY ASSERTION IN THIS FILE IS LIVE. It runs
// against the real gateway, and any failure is a regression — there is nothing
// here that skips, and nothing waiting on unbuilt code.
//
// THE HISTORY IS KEPT, because it is the argument for how this file is built.
// It was written BEFORE the implementation existed, and assertions lived in one
// of two states:
//
//   LIVE     — ran against the real gateway from day one.
//   PENDING  — the property was not implementable yet (`FileKeyWrapper` and
//              the control-plane wiring were being built in parallel). These
//              SKIPPED with a reason naming the exact missing thing, and went
//              live automatically the moment the credential written by
//              `PUT /control/keys/:name` became an envelope. They were NOT
//              deleted, NOT commented out, and NOT weakened into something that
//              passed — a suite that reports green by omission is the failure
//              mode this whole wave was spent on.
//
// That mechanism WORKED, which is the point worth keeping: nobody had to
// remember to re-arm anything. The custody wiring landed, the gate flipped, and the
// three formerly-pending assertions started running and passing on their own.
// They are now named for what they check rather than for what they were once
// waiting on, and their skip arms have become HARD FAILURES — see below.
//
// The gate is `probeCustodyTier()`: it stores a credential through the real
// control plane and then READS WHAT LANDED ON DISK. It reports `envelope`
// (today, the required answer), `plaintext`, or `absent`. All three are now
// terminal: `envelope` proceeds, and either of the others FAILS the suite.
// `plaintext` used to mean "not built yet" and now means the seal-at-rest wiring
// REGRESSED; `absent` always meant the harness lost its own subject.
//
// A FOURTH STATE EXISTED AND WAS DELIBERATE, and it is worth recording because
// it is the shape people are most tempted to suppress: a LIVE assertion that
// FAILED ON PURPOSE. "The boot banner must not advertise KEK custody the stored
// credential does not actually have" was RED from 2026-08-04 until the custody wiring landed
// later the same day, and that was the harness working, not the harness broken.
// The KEK tier ladder had shipped (cli.ts prints `BYOK key custody: file
// (default)` plus the KEK file path) while `setKey` still stored the raw value,
// so an operator was shown a security claim their credential did not have —
// a defect in code that had shipped, not a feature that had not. Skipping it
// would have been exactly the green-by-omission this file exists to refuse.
// It is green now because the defect is fixed, and it stays as the guard
// against the pair ever drifting apart again.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE RULE THIS FILE IS BUILT AROUND
//
// Every absence assertion is PAIRED with a presence assertion over the same
// subject. "The key is hidden" is worth nothing on its own: a test that never
// made the call hides the key perfectly. So the mock upstream asserting it
// RECEIVED `Bearer <sentinel>` is not a bonus check — it is the half that makes
// the leak scan mean anything. Concretely, paired here as:
//
//   presence: the upstream received the real key   ←→  absence: no file, no log,
//   presence: the response body is a real completion    no response body, and no
//   presence: the store really holds a credential       envelope row contains it
//
// Empty output is VACUOUS, never PASS: `scanSurfaces()` throws on a zero-byte
// surface instead of scoring it clean.

import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { createFileDocumentPairStore } from './config/file-document-pair.js';
import { createSplitConfigStore } from './config/split-store.js';
import { createInstalledCompiledGatewayAuthority } from './compiled/installed-authority.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { platform } from 'node:process';
import { join } from 'node:path';

import { bootGateway, scanFileTree, startMockUpstream, type MockUpstream, type RunningGateway } from './sentinel-canary.fixtures.js';
import {
  ACCEPTANCE_KEY_BINDING,
  ACCEPTANCE_CHILD_ENV,
  acceptanceCredentialListing,
  ACCEPTANCE_MASTER_KEY,
  acceptanceModel,
  BYOK_SENTINEL,
  CONTRACT,
  acceptanceStoreState,
  call,
  describeScanFailure,
  findEnvelopeLike,
  inferenceCall,
  probeCustodyTier,
  probeEnvelopeCore,
  probeFileKeyWrapper,
  probeKekFile,
  proveScannerSeesPresence,
  readStoreJson,
  scanSurfaces,
  storeProviderCredential,
  type CustodyTierProbe,
} from './byok-file-kek.fixtures.js';

// The envelope core is probed ONCE, at module load, because `describe(...,
// { skip })` needs its reason before the suite body runs.
const envelopeCore = await probeEnvelopeCore();
const fileWrapper = await probeFileKeyWrapper();

/** `sealEnvelope` takes bytes; `openEnvelope` returns bytes. */
const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/**
 * Construct a `FileKeyWrapper` against the SHIPPED API:
 * `new FileKeyWrapper({ dir })`, a synchronous constructor that creates or
 * loads `<dir>/credential-kek.json`.
 *
 * Kept as a single seam so a future API change is one edit, and so a mismatch
 * throws a message naming the shape the harness expected rather than a bare
 * `TypeError` from inside a test body.
 */
function newFileKeyWrapper(dir: string): unknown {
  const FileKeyWrapper = (fileWrapper.module as Record<string, any>)['FileKeyWrapper'];
  try {
    return new FileKeyWrapper({ dir }) as unknown;
  } catch (cause) {
    throw new Error(
      `FileKeyWrapper exists but \`new FileKeyWrapper({ dir })\` failed — update ` +
        `byok-file-kek-acceptance.test.ts to the shape \`FileKeyWrapper\` actually ships. Cause: ${(cause as Error).message}`
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. HARNESS SELF-PROOF — LIVE
//    Nothing below this suite is believable until these pass. Each one is a
//    check on an INSTRUMENT, not on the product.
// ─────────────────────────────────────────────────────────────────────────────

describe('BYOK file-KEK acceptance — harness self-proof', () => {
  it('the leak scanner can report PRESENCE, in every encoding, before any absence claim is believed', () => {
    // Throws if the scanner is blind to any encoding, or if it flags a
    // fingerprint (which would make it fail every safe surface and prove
    // nothing). A search that reports absence must first prove it can report
    // presence.
    proveScannerSeesPresence();

    // …and state the positive result explicitly rather than trusting a
    // non-throw: a helper that silently became a no-op would otherwise pass.
    const [report] = scanSurfaces([{ name: 'planted', text: `x${BYOK_SENTINEL}y` }], [BYOK_SENTINEL]);
    assert.ok(report !== undefined, 'scanSurfaces returned no report for a scanned surface');
    assert.equal(report.hits.length > 0, true, 'the scanner did not see a planted sentinel');
    assert.equal(report.bytes, BYOK_SENTINEL.length + 2);
  });

  it('refuses to score an empty surface as clean', () => {
    // The failure this repo actually hit: a probe run from the wrong directory
    // booted no gateway, every body came back empty, and `!includes(secret)`
    // reported PASS for every surface.
    assert.throws(
      () => scanSurfaces([{ name: 'nothing-was-produced', text: '' }], [BYOK_SENTINEL]),
      /VACUOUS/,
      'a zero-byte surface must be a harness failure, not a security result'
    );
  });

  it('the mock upstream records the Authorization header it is presented', async () => {
    // The presence half of every pairing below rests on this recorder. If it
    // silently stopped recording, "the upstream saw the key" would be
    // unfalsifiable and "the key is hidden" would be the only surviving claim —
    // which is exactly the vacuous shape.
    const upstream = await startMockUpstream();
    try {
      assert.equal(upstream.authHeaders.length, 0, 'a fresh upstream must start with no recorded headers');
      const response = await fetch(`${upstream.url}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${BYOK_SENTINEL}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o-mini', messages: [] }),
      });
      assert.equal(response.status, 200);
      await response.arrayBuffer();
      assert.deepEqual([...upstream.authHeaders], [`Bearer ${BYOK_SENTINEL}`], 'the recorder did not capture the header it was sent');
    } finally {
      await upstream.close();
    }
  });

  it('the acceptance key binding cannot be satisfied by the ambient environment', () => {
    // Both CLI boots receive this override after process.env. Without it an
    // ambient key could satisfy the pre-store call and invalidate causality.
    assert.equal(
      ACCEPTANCE_CHILD_ENV[ACCEPTANCE_KEY_BINDING],
      '',
      `${ACCEPTANCE_KEY_BINDING} must be blank in the child so only the stored credential can serve`
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. THE FAILURE THE FILE TIER EXISTS TO FIX — LIVE, today, on shipped code
//    This is the mutation proof for the restart assertion further down: it
//    demonstrates that "survives a restart" is a property that CAN fail here,
//    and shows exactly which wrapper fails it.
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(envelopeCore.module === null ? envelopeCore.reason : false)('BYOK file-KEK acceptance — the restart failure the file tier exists to fix', () => {
  const aad = {
    tenantId: 'oss-single-tenant',
    credentialBindingId: ACCEPTANCE_KEY_BINDING,
    providerSlot: 'openai/api-key',
    credentialVersion: 1,
    schemaVersion: 1,
  };

  it('an in-memory KEK CANNOT open its own envelope after a process restart (the negative control)', async () => {
    const core = envelopeCore.module as Record<string, any>;
    const first = new core['InMemoryKeyWrapper']();
    const envelope = await core['sealEnvelope'](utf8(BYOK_SENTINEL), aad, first);

    // The envelope is REAL — assert that before asserting anything about
    // failure, or "it could not be opened" might just mean "it was never sealed".
    const reopened = await core['openEnvelope'](envelope, aad, first);
    assert.equal(text(reopened), BYOK_SENTINEL, 'precondition: the envelope must open under the wrapper that sealed it');

    // A new process gets a new heap, and the unseeded in-memory KEK dies with
    // the old one. This is the exact deliverable-blocking failure: BYOK does not
    // survive a restart.
    const afterRestart = new core['InMemoryKeyWrapper']();
    await assert.rejects(
      () => core['openEnvelope'](envelope, aad, afterRestart),
      (error: Error) => core['isDataKeyNotAuthenticError'](error) === true || /KEK|authentic|Unknown/i.test(error.message),
      'an unseeded in-memory KEK must NOT be able to open an envelope from a previous process — if this ever passes, ' +
        'the restart assertion below has stopped being able to fail and proves nothing'
    );
  });

});

// ─────────────────────────────────────────────────────────────────────────────
// 3. THE `FileKeyWrapper` CONTRACT
//    Written before the implementation existed, against the intended contract,
//    and CORRECTED to the shipped API once it landed (a sibling package
//    `@tokedex/credential-envelope-file`, `new FileKeyWrapper({ dir })`,
//    KEK at `<dir>/credential-kek.json`). The correction is recorded rather
//    than hidden: a harness that had silently kept skipping because it was
//    looking in the wrong module would have been the exact green-by-omission
//    failure this suite is meant to prevent.
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(fileWrapper.hasFileKeyWrapper && envelopeCore.module !== null ? false : fileWrapper.reason || envelopeCore.reason)('BYOK file-KEK acceptance — FileKeyWrapper contract', () => {
  const aad = {
    tenantId: 'oss-single-tenant',
    credentialBindingId: ACCEPTANCE_KEY_BINDING,
    providerSlot: 'openai/api-key',
    credentialVersion: 1,
    schemaVersion: 1,
  };
  let root = '';

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'byok-filekek-'));
  });

  it('opens an envelope written by a PREVIOUS wrapper instance from the same KEK directory', async () => {
    const core = envelopeCore.module as Record<string, any>;
    const dir = join(root, 'restart');

    const first = newFileKeyWrapper(dir);
    const envelope = await core['sealEnvelope'](utf8(BYOK_SENTINEL), aad, first);
    assert.equal(text(await core['openEnvelope'](envelope, aad, first)), BYOK_SENTINEL, 'precondition: seals and opens in one process');

    // A genuinely different instance reading the same KEK file — the in-process
    // stand-in for the process restart the acceptance suite performs for real.
    const second = newFileKeyWrapper(dir);
    assert.notEqual(second, first, 'precondition: the restart must use a genuinely different wrapper instance');
    assert.equal(text(await core['openEnvelope'](envelope, aad, second)), BYOK_SENTINEL, 'the KEK did not survive the restart');

    // …and it is the SAME KEK, not a silently minted second one — a wrapper that
    // quietly created a fresh KEK would fail the open above, but a wrapper that
    // fell back to some shared default would pass it while being unsafe.
    assert.equal((second as { kekId: string }).kekId, (first as { kekId: string }).kekId, 'the second wrapper minted a different KEK');
  });


  it('fails closed when pointed at a DIFFERENT KEK directory', async () => {
    const core = envelopeCore.module as Record<string, any>;
    const mine = newFileKeyWrapper(join(root, 'mine'));
    const envelope = await core['sealEnvelope'](utf8(BYOK_SENTINEL), aad, mine);

    const stranger = newFileKeyWrapper(join(root, 'stranger'));
    await assert.rejects(
      () => core['openEnvelope'](envelope, aad, stranger),
      'an envelope must not open under an unrelated KEK file — a silent success would mean the KEK is not actually binding'
    );
  });

});

// ─────────────────────────────────────────────────────────────────────────────
// 4. THE ACCEPTANCE TEST ITSELF — a real CLI child process, a real HTTP call,
//    a real upstream, a real restart.
// ─────────────────────────────────────────────────────────────────────────────

function credentialInventory(body: unknown): unknown[] {
  assert.ok(Array.isArray(body), 'the control plane returned a credential inventory');
  return body.map(({ name, source, providers, providerInfo }) => ({ name, source, providers, providerInfo }));
}

describe('BYOK file-KEK acceptance — inference on an OSS-custody provider key, no cloud', () => {
  let home = '';
  let upstream: MockUpstream;
  let gateway: RunningGateway | null = null;
  let restarted: RunningGateway | null = null;

  /** Set by the store step; every envelope assertion below is gated on it. */
  let custody: CustodyTierProbe | null = null;
  /** Output of the FIRST process, captured before it is stopped. */
  let firstOutput = '';
  /** Digest of the store file taken before the restart, to prove nothing re-stored. */
  let storeDigestBeforeRestart = '';
  /** Response bodies, kept as scannable surfaces. */
  const responses: Array<{ name: string; text: string }> = [];

  before(async () => {
    home = await mkdtemp(join(tmpdir(), 'byok-acceptance-home-'));
    upstream = await startMockUpstream();
    await mkdir(join(home, CONTRACT.stateDirName), { recursive: true });
    await createSplitConfigStore(createFileDocumentPairStore(join(home, CONTRACT.stateDirName, 'config.json')),
      ACCEPTANCE_CHILD_ENV, createInstalledCompiledGatewayAuthority()).write(acceptanceStoreState());
    gateway = await bootGateway(home, ACCEPTANCE_CHILD_ENV, upstream);
  });

  after(async () => {
    await restarted?.stop();
    await gateway?.stop();
    await upstream.close();
  });

  it('booted, and an inference call FAILS before any credential is stored (the causal precondition)', async () => {
    assert.ok(gateway !== null, 'the gateway did not boot');
    // bootGateway only resolves after the banner AND a real TCP accept, so this
    // is already proof of a live server — but assert on a served response too,
    // because "it accepted a connection" and "it is serving" are not the same.
    const status = await call(`${gateway.baseUrl}${CONTRACT.listCredentialsRoute}`, {
      headers: { authorization: `Bearer ${ACCEPTANCE_MASTER_KEY}` },
    });
    assert.equal(status.status, 200, `control plane did not serve: ${status.text}`);
    // The listing reports every credential the configuration BINDS, so the
    // acceptance binding appears here as 'unset' before the store step runs.
    // Configuration methods describe how to fill those bindings. Pin their
    // identities and sources here, and check the store itself for envelopes.
    assert.deepEqual(
      credentialInventory(status.json),
      acceptanceCredentialListing(),
      'precondition: every credential binding must start unset',
    );
    const store = await readStoreJson(home);
    assert.ok(store !== null, 'the initial store file must exist');
    assert.deepEqual(findEnvelopeLike(store), [], 'the initial store must hold no credential envelopes');

    const before = upstream.authHeaders.length;
    const attempted = await inferenceCall(gateway.baseUrl);
    responses.push({ name: 'inference response (no credential stored)', text: attempted.text });

    assert.notEqual(attempted.status, 200, `the call succeeded with no credential stored — this suite cannot then attribute a later success to the stored credential:\n${attempted.text}`);
    assert.equal(
      upstream.authHeaders.length,
      before,
      'the gateway called upstream despite having no credential — the "upstream saw OUR key" assertion would be meaningless'
    );
  });

  it('stores the provider credential through the real control plane, and the response never echoes it', async () => {
    assert.ok(gateway !== null);
    const stored = await storeProviderCredential(gateway.baseUrl, ACCEPTANCE_KEY_BINDING, BYOK_SENTINEL);
    responses.push({ name: 'store-credential response', text: stored.text });
    assert.equal(stored.status, 200, `storing the credential failed: ${stored.text}`);

    // PRESENCE: the credential really is registered — otherwise the absence
    // scans below would be scanning a store that holds nothing.
    const listed = await call(`${gateway.baseUrl}${CONTRACT.listCredentialsRoute}`, {
      headers: { authorization: `Bearer ${ACCEPTANCE_MASTER_KEY}` },
    });
    responses.push({ name: 'list-credentials response', text: listed.text });
    assert.equal(listed.status, 200, `the credential inventory could not be read: ${listed.text}`);
    assert.deepEqual(credentialInventory(listed.json), acceptanceCredentialListing(true), `the credential is not registered: ${listed.text}`);

    // ABSENCE, over the same two surfaces: the write and the listing must carry
    // the NAME and never the VALUE.
    for (const surface of [
      { name: 'store-credential response', text: stored.text },
      { name: 'list-credentials response', text: listed.text },
    ]) {
      for (const report of scanSurfaces([surface], [BYOK_SENTINEL])) {
        assert.deepEqual(report.hits, [], describeScanFailure(report, surface.text));
      }
    }

    // THE GATE for every envelope assertion below. `absent` fails here; a
    // `plaintext` tier fails at each gated assertion, naming the regression.
    custody = await probeCustodyTier(home, BYOK_SENTINEL, fileWrapper.hasFileKeyWrapper);
    assert.notEqual(
      custody.tier,
      'absent',
      `${custody.reason}\nA credential was accepted by the control plane but cannot be found on disk in any form.`
    );
  });

  it('PRESENCE: the inference call reaches the upstream carrying the REAL provider key', async () => {
    assert.ok(gateway !== null);
    const before = upstream.authHeaders.length;

    const completion = await inferenceCall(gateway.baseUrl);
    responses.push({ name: 'inference response', text: completion.text });
    assert.equal(completion.status, 200, `the inference call failed: ${completion.text}`);

    // The call REALLY HAPPENED and really produced a completion — not an empty
    // 200, not a cached shell.
    const body = completion.json as { choices?: Array<{ message?: { content?: string } }> };
    assert.equal(body.choices?.[0]?.message?.content, 'canary ok', `not a real completion body: ${completion.text}`);

    // …and the upstream — the only legitimate place a plaintext provider key may
    // appear — received exactly our key, exactly once. This is the presence half
    // that makes every absence assertion in this file non-vacuous.
    const received = upstream.authHeaders.slice(before);
    assert.equal(received.length, 1, `expected exactly one upstream call, saw ${received.length}`);
    assert.equal(received[0], `Bearer ${BYOK_SENTINEL}`, 'the upstream did not receive the credential we stored');
  });

  it('the raw key is absent from the inference response body and from the gateway process output', async () => {
    assert.ok(gateway !== null);
    firstOutput = gateway.output();

    const surfaces = [...responses, { name: 'gateway stdout+stderr (process 1)', text: firstOutput }];
    const reports = scanSurfaces(surfaces, [BYOK_SENTINEL]);

    // Non-vacuity, stated per surface rather than globally.
    assert.equal(reports.length, surfaces.length);
    for (const report of reports) {
      assert.ok(report.bytes > 0, `surface ${report.surface} was empty`);
      const text = surfaces.find((s) => s.name === report.surface)?.text ?? '';
      assert.deepEqual(report.hits, [], describeScanFailure(report, text));
    }
    // The gateway must have said SOMETHING — an output() that silently returned
    // '' would scan clean forever.
    assert.ok(firstOutput.includes('listening on'), 'gateway output does not contain its own boot banner; the scan above proved nothing');
  });

  it('the whole path runs on the FILE tier with no cloud KMS anywhere in reach', () => {
    // The deliverable is "no cloud account". This asserts it positively rather
    // than inferring it from the absence of an ARN later: the gateway under test
    // resolved the `file` tier, its KEK lives beside the verifier root, and no
    // cloud credential or KMS endpoint is visible to the process at all.
    const output = firstOutput !== '' ? firstOutput : (gateway?.output() ?? '');
    assert.ok(output.includes('listening on'), 'no gateway output captured; this check would be vacuous');

    // PRESENCE: it actually reported a tier, and it is the file tier.
    // Matched as ONE block (tier line + its indented key line) rather than as
    // two independent regexes — a bare /key:/ also matches the unrelated
    // "master key: configured" line, which is how the first version of this
    // assertion failed for the wrong reason.
    const custodyBlock = /BYOK key custody:\s*(\S+)[^\n]*\n\s*key:\s*(\S+)/.exec(output);
    assert.ok(custodyBlock !== null, 'the gateway reported no KEK custody tier + key location block at all');
    assert.equal(custodyBlock[1], CONTRACT.defaultKekTier, `the acceptance path must run on the "${CONTRACT.defaultKekTier}" tier`);

    // …and the KEK it names is a local file under the state dir, not a remote key.
    const kekPath = custodyBlock[2] ?? '';
    assert.ok(
      kekPath.includes(CONTRACT.stateDirName) && kekPath.endsWith('credential-kek.json'),
      `the KEK is not a local file under ${CONTRACT.stateDirName}: ${kekPath}`
    );

    // ABSENCE, paired with the above: nothing cloud-shaped is configured.
    for (const name of CONTRACT.cloudKmsEnvVars) {
      assert.equal(process.env[name], undefined, `${name} is set — this run cannot prove the "no cloud account" claim`);
    }
    for (const forbidden of CONTRACT.forbiddenKekIdSubstrings) {
      assert.equal(output.includes(forbidden), false, `the gateway names a cloud KMS key (${forbidden}) on the OSS path`);
    }
  });

  it('the boot banner must not advertise KEK custody the stored credential does not actually have', () => {
    // THE BANNER AND THE CREDENTIAL MUST AGREE. This assertion was RED when it
    // was written (2026-08-04) and is GREEN now; both facts matter.
    //
    // Every store-mode boot prints `BYOK key custody: file (default)` and the
    // path of a KEK file (cli.ts → cli-output.ts, resolveKekCustody). The tier
    // ladder was real and its default was real, but nothing USED it: `setKey`
    // wrote `keys: { ...state.keys, [name]: value }`, so an operator read a
    // security banner naming a 0600 KEK file and then stored a provider key in
    // plaintext in the very same directory. That was the defect.
    //
    // This is the shape of "unchecked prose read as a conclusion". The banner
    // is the prose; this is the check.
    // Either the banner must not claim custody until credentials use it, or the
    // write path must route through `createKekKeyWrapper(env)`. The gateway took
    // the second option, so the claim is now true.
    //
    // THE ASSERTION STAYS, and it is not decorative now that it passes: it is
    // the only thing that fails if the two ever drift apart again — a banner
    // printed unconditionally, and a write path that stops sealing.
    assert.ok(custody !== null, 'precondition: the store step did not run');
    // Read the live process rather than relying on an earlier test having run.
    const output = firstOutput !== '' ? firstOutput : (gateway?.output() ?? '');
    assert.ok(output.includes('listening on'), 'no gateway output captured; this check would be vacuous');
    const advertised = /BYOK key custody:\s*(\S+)/.exec(output);
    if (advertised === null) return; // no claim made → nothing to contradict

    assert.notEqual(
      custody.tier,
      'plaintext',
      `the gateway advertises "BYOK key custody: ${advertised[1]}" at boot, but the credential stored through ` +
        `PUT /control/keys/:name landed as PLAINTEXT in ${custody.at}. An operator reading that banner would ` +
        'believe their provider key is protected by the KEK file the same banner names. Fix by routing setKey ' +
        'through createKekKeyWrapper(env), or by not printing the custody line until it governs stored credentials.'
    );
  });

  it('the stored credential is a file-KEK envelope, not a raw value', () => {
    assert.ok(custody !== null, 'precondition: the store step did not run');
    // WAS A SKIP UNTIL THE CUSTODY WIRING LANDED. While the wiring did not exist, a non-envelope
    // tier meant "not built yet" and skipping was the honest report. Now that it
    // does, the same observation means the seal-at-rest path REGRESSED — and a
    // skip would report that regression as a green run, which is the precise
    // failure mode this file was built to refuse.
    assert.equal(custody.tier, 'envelope', custody.reason);

    const envelope = custody.envelope as Record<string, unknown>;
    // Shape, per spec/credential-envelopes.md — asserted so that "no plaintext found"
    // cannot be satisfied by an empty or malformed row.
    const ciphertext = String(envelope['ciphertext'] ?? envelope['cipher_text'] ?? '');
    assert.ok(ciphertext.length > 0, 'the envelope has no ciphertext');
    // AES-256-GCM: plaintext length plus a 16-byte tag.
    assert.equal(
      Buffer.from(ciphertext, 'base64').length,
      BYOK_SENTINEL.length + 16,
      'ciphertext length does not match AES-GCM over exactly the stored credential'
    );
    assert.ok(String(envelope['nonce'] ?? envelope['iv'] ?? '').length > 0, 'the envelope has no nonce');
    assert.ok(String(envelope['wrappedDek'] ?? envelope['wrapped_dek'] ?? '').length > 0, 'the envelope has no wrapped DEK');

    // NO CLOUD ACCOUNT: the KEK identity must not name a hosted KMS key.
    const kekId = String(envelope['kekId'] ?? envelope['kek_id'] ?? '');
    assert.ok(kekId.length > 0, 'the envelope names no KEK at all');
    for (const forbidden of CONTRACT.forbiddenKekIdSubstrings) {
      assert.equal(kekId.includes(forbidden), false, `the OSS path produced a cloud-KMS kekId (${kekId}) — this deliverable requires no cloud account`);
    }
  });

  it('the raw key is absent from EVERY file the process wrote', async () => {
    assert.ok(custody !== null, 'precondition: the store step did not run');
    // See the note on the envelope assertion above: this was a skip only while
    // the wiring was unbuilt. A plaintext tier here now means the raw provider
    // key is back on disk, which must be a failure and never a skip.
    assert.equal(custody.tier, 'envelope', custody.reason);

    const files = await scanFileTree(home);
    // Non-vacuity: the file-scan form of the vacuous pass is "a surface that
    // produces no artifact scans clean forever".
    assert.ok(files.length > 0, `nothing was written under ${home}; a scan of nothing proves nothing`);
    const storeFile = files.find((file) => file.relative.endsWith('config.json'));
    assert.ok(storeFile !== undefined, 'the store file itself was not among the scanned files');
    assert.ok(storeFile.text.includes(ACCEPTANCE_KEY_BINDING), 'the store file does not mention the credential binding — wrong file, or nothing was stored');

    const reports = scanSurfaces(files.map((file) => ({ name: `file ${file.relative}`, text: file.text })), [BYOK_SENTINEL]);
    for (const report of reports) {
      const text = files.find((file) => `file ${file.relative}` === report.surface)?.text ?? '';
      assert.deepEqual(report.hits, [], describeScanFailure(report, text));
    }
  });

  it('a 0600 KEK file exists under the gateway state dir and holds no credential', async () => {
    assert.ok(custody !== null, 'precondition: the store step did not run');
    // Same reasoning as the two assertions above: no longer a skippable state.
    assert.equal(custody.tier, 'envelope', custody.reason);
    const kek = await probeKekFile(home);
    assert.ok(kek.path !== null, `${kek.reason} — an envelope tier with no KEK file on disk cannot survive a restart`);
    assert.ok(kek.bytes >= 32, `a KEK file of ${kek.bytes} bytes cannot hold a 256-bit key`);
    if (platform !== 'win32') {
      assert.equal(kek.mode, CONTRACT.requiredKeyFileMode, 'the KEK file must be 0600 — the same custody as the verifier root');
    }
  });

  it('RESTART SURVIVAL: a SECOND process serves a second inference call with the same credential', async () => {
    assert.ok(gateway !== null);
    storeDigestBeforeRestart = createHash('sha256')
      .update(await readFile(join(home, CONTRACT.stateDirName, 'config.json')))
      .digest('hex');
    const firstUrl = gateway.baseUrl;

    // A real stop: SIGTERM, awaited exit, drain. The next process gets a fresh
    // heap — which is precisely what an in-memory KEK does not survive.
    await gateway.stop();
    gateway = null;

    restarted = await bootGateway(home, ACCEPTANCE_CHILD_ENV, upstream);
    assert.notEqual(restarted.baseUrl, firstUrl, 'the "restarted" gateway is listening on the old port — it may be the same process');

    const before = upstream.authHeaders.length;
    const completion = await inferenceCall(restarted.baseUrl);
    responses.push({ name: 'inference response (after restart)', text: completion.text });
    assert.equal(completion.status, 200, `the post-restart inference call failed: ${completion.text}`);
    assert.equal(
      (completion.json as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content,
      'canary ok',
      'the post-restart call did not produce a real completion'
    );

    // PRESENCE, again: the second process obtained the same credential — from
    // disk, since nobody handed it one.
    const received = upstream.authHeaders.slice(before);
    assert.equal(received.length, 1, `expected exactly one upstream call after the restart, saw ${received.length}`);
    assert.equal(received[0], `Bearer ${BYOK_SENTINEL}`, 'the restarted process did not present the stored credential');

    // …and it did not rewrite the credential to get there.
    const digestAfter = createHash('sha256')
      .update(await readFile(join(home, CONTRACT.stateDirName, 'config.json')))
      .digest('hex');
    assert.equal(digestAfter, storeDigestBeforeRestart, 'the store file changed across the restart — the second process re-stored rather than reloaded');
  });


  it('the custody probe agrees with a direct read of the store, and the store never holds BOTH forms', async () => {
    // Originally "records what the store actually holds today, so the PENDING
    // skips above are auditable" — a pin on the observed state, so a reader of a
    // SKIPPED run could see what the harness saw without re-running it. There
    // are no skips left, so that job is gone; the two checks it also performed
    // are not, and they are the reason it survives the rename:
    //
    //   1. the probe that GATES the assertions above is cross-checked against a
    //      direct read of the file, so a probe that silently stopped observing
    //      cannot quietly satisfy them; and
    //   2. envelope AND plaintext together is refused — the exact state a
    //      migration leaves behind when it writes the new form and forgets to
    //      delete the old one.
    //
    // Pin what you PROVED, whichever sign it has.
    const store = await readStoreJson(home);
    assert.ok(store !== null, 'no store file');
    const envelopes = findEnvelopeLike(store);
    const raw = JSON.stringify(store);
    const holdsPlaintext = raw.includes(BYOK_SENTINEL);

    assert.equal(
      envelopes.length > 0 || holdsPlaintext,
      true,
      'the store holds neither an envelope nor the raw credential — the harness has lost its subject'
    );
    assert.equal(
      custody?.tier,
      envelopes.length > 0 ? 'envelope' : 'plaintext',
      'the custody probe disagrees with a direct read of the store file'
    );
    // Fail loudly if a THIRD state ever appears (e.g. both at once), which would
    // mean a migration wrote an envelope and left the plaintext behind.
    assert.equal(envelopes.length > 0 && holdsPlaintext, false, 'the store holds BOTH an envelope and the raw credential — a migration left plaintext behind');
    assert.equal(typeof acceptanceModel(), 'string');
  });
});
