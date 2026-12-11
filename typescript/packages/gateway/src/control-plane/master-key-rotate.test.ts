// `master-key rotate` — the escape hatch that makes a shown-once, verifier-only
// master key safe to ship.
//
// The invariant of `master-key-provisioning.ts` — NO PATH GENERATES A MASTER KEY
// AND THEN LOSES IT — has a second half here, and these tests exist to hold it:
//
//     NO PATH REPLACES A MASTER KEY THAT WAS NEVER CAPTURED, AND NO PATH THAT
//     FAILS LEAVES THE INSTALL WORSE THAN IT FOUND IT.
//
// Both follow from the ORDER, which is why the order lives in a module rather
// than in `cli.ts`: resolve → confirm → hash → transform, with the confirm
// strictly BEFORE anything exists to persist. A rotate that wrote first and
// confirmed second would replace a working key with one nobody holds — the
// unrecoverable state the whole feature exists to escape from, reached by the
// tool built to escape it.
//
// There is deliberately NO old-key challenge: rotate is authorized by possession
// of the store, not by the key being replaced. Requiring the old key would make
// the one case that matters — the operator who lost it — the one case that
// cannot be fixed.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { computeMasterKeyVerifier, verifyMasterKey } from '../auth/master-key.js';
import { computeVerifier } from '../auth/credential-verifier.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { isGatewayError } from '@tokedex/engine';
import { MASTER_KEY_CONFIRM_ATTEMPTS, MASTER_KEY_ENV } from './master-key-provisioning.js';
import { runMasterKeyRotate } from './master-key-rotate.js';
import type { PromptIo } from './wizard.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

// ONE env for the suite; the same root `hermeticEnv()` hands the rotate.
const ENV = testEnv();
const OLD_KEY = 'OLD-MASTER-SENTINEL-a1b2c3-0123456789';
const NEW_KEY = 'NEW-MASTER-SENTINEL-d4e5f6-0123456789';
const VK_1 = mintVirtualKey(undefined, ENV).entry.keyId;

/** A store as it exists on disk AFTER first-run init: credentials already sealed. */
function seededState(): StoreState {
  return {
    config: {

      server: { port: 4000, masterKeyVerifier: computeMasterKeyVerifier(OLD_KEY, ENV) },
      virtualKeys: [{ keyId: VK_1, verifier: computeVerifier('vk-token-1', ENV), allowedModels: ['fast'] }],
    },
    sealedKeys: {
      OPENAI_API_KEY: {
        schemaVersion: 1,
        ciphertext: 'Y3Q',
        nonce: 'bm9uY2U',
        algorithm: 'AES-256-GCM',
        wrappedDek: 'ZGVr',
        kekId: 'kek_test',
        kekVersion: 1,
        aad: { tenantId: 'local', credentialBindingId: 'OPENAI_API_KEY', providerSlot: 'openai/api-key', credentialVersion: 2, schemaVersion: 1 },
        createdAt: '2026-08-05T10:00:00.000Z',
        rewrappedAt: null,
      },
    },
    credentialVersions: { OPENAI_API_KEY: 2 },
  };
}

/**
 * THE FOURTH HERMETICITY GUARD, and worth stating outright because it bit while
 * these tests were being written: `runMasterKeyRotate` resolves the verifier
 * root from the env it is HANDED, not from `process.env`. So an `env: {}` here
 * does NOT inherit the root `test-setup.fixtures.ts` pins — it falls back to
 * `<homedir()>/.tokedex/auth/verifier-root.key`, i.e. the operator's real key
 * file, read on a machine that has one and CREATED on a machine that does not.
 * Same rule and same shape as `TOKEDEX_KEK_DIR` in the standalone suite: a
 * test must never touch the real `~/.tokedex`.
 *
 * The root is a REQUIRED argument everywhere, so this is just
 * `testEnv()` from `test-env.fixtures.ts` — the one place the suite's root lives.
 * Sharing it is what keeps `computeMasterKeyVerifier(key, ENV)` a valid oracle for
 * what these calls produce.
 */
function hermeticEnv(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return testEnv(extra);
}

/**
 * Scripted prompt I/O: answers in order, and a record of what was asked.
 *
 * `askHidden` is the SAME script — echo is a terminal concern, so a scripted run
 * must behave identically whichever reader the code under test reaches for.
 */
function scriptedIo(answers: ReadonlyArray<string>): PromptIo & { readonly asked: string[] } {
  const asked: string[] = [];
  const ask = async (question: string): Promise<string> => {
    const answer = answers[asked.length];
    asked.push(question);
    assert.ok(answer !== undefined, `unscripted prompt: ${question}`);
    return answer;
  };
  return { asked, ask, askHidden: ask };
}

/** A `PromptIo` that fails the test if it is ever asked anything, by either reader. */
const neverAsk: PromptIo = {
  ask: async (question: string) => assert.fail(`a run with no terminal reached a prompt it can never answer: ${question}`),
  askHidden: async (question: string) => assert.fail(`a run with no terminal reached a prompt it can never answer: ${question}`),
};

function neverGenerate(): string {
  assert.fail('a master key was generated even though one was supplied');
}

describe('runMasterKeyRotate: interactive with TOKEDEX_MASTER_KEY_SAVE=off', () => {
  it('refuses without the env var, generating and showing nothing', async () => {
    await assert.rejects(
      runMasterKeyRotate(neverAsk, seededState(), { env: hermeticEnv({ TOKEDEX_MASTER_KEY_SAVE: 'off' }), interactive: true, generate: neverGenerate, print: () => assert.fail('printed') }),
      /TOKEDEX_MASTER_KEY_SAVE is off, so `master-key rotate` requires TOKEDEX_MASTER_KEY.*Nothing was changed/su,
    );
  });

  it('takes the env var without showing it or asking for it again', async () => {
    const printed: string[] = [];
    const result = await runMasterKeyRotate(neverAsk, seededState(), {
      env: hermeticEnv({ TOKEDEX_MASTER_KEY_SAVE: 'off', [MASTER_KEY_ENV]: NEW_KEY }),
      interactive: true,
      generate: neverGenerate,
      print: (line) => printed.push(line),
    });
    assert.equal(result.masterKeyDisplayed, false);
    assert.equal(result.nextState.config.server.masterKeyVerifier, computeMasterKeyVerifier(NEW_KEY, ENV));
    assert.ok(!printed.join('\n').includes(NEW_KEY));
  });
});

describe('runMasterKeyRotate: interactive', () => {
  it('generates a key, shows it exactly once, and returns a rotated state only after the re-entry', async () => {
    const io = scriptedIo(['wrong-paste', NEW_KEY]);
    const printed: string[] = [];

    const result = await runMasterKeyRotate(io, seededState(), {
      env: hermeticEnv(),
      interactive: true,
      generate: () => NEW_KEY,
      print: (line) => printed.push(line),
    });

    assert.equal(result.masterKeyDisplayed, true);
    assert.equal(result.nextState.config.server.masterKeyVerifier, computeMasterKeyVerifier(NEW_KEY, ENV));
    assert.equal(io.asked.length, 2, 'the mismatch must have re-prompted');
    assert.equal(printed.join('\n').split(NEW_KEY).length - 1, 1, 'the key must be shown exactly once');
  });

  it('still requires the re-entry when the key came from the env var (parity with first run)', async () => {
    const io = scriptedIo([NEW_KEY]);
    const printed: string[] = [];

    const result = await runMasterKeyRotate(io, seededState(), {
      env: hermeticEnv({ [MASTER_KEY_ENV]: NEW_KEY }),
      interactive: true,
      generate: neverGenerate,
      print: (line) => printed.push(line),
    });

    assert.equal(result.masterKeyDisplayed, true, 'a confirmed key was displayed');
    assert.equal(io.asked.length, 1);
    assert.match(io.asked[0] ?? '', /Re-enter the master key/);
    assert.equal(result.nextState.config.server.masterKeyVerifier, computeMasterKeyVerifier(NEW_KEY, ENV));
  });

  it('a spent re-entry ABORTS THE ROTATION — there is no state to persist and the old key is still in force', async () => {
    const io = scriptedIo(Array.from({ length: MASTER_KEY_CONFIRM_ATTEMPTS }, () => 'nope'));
    const before = seededState();

    await assert.rejects(
      runMasterKeyRotate(io, before, { env: hermeticEnv(), interactive: true, generate: () => NEW_KEY, print: () => {} }),
      (error: unknown) => {
        assert.ok(isGatewayError(error), 'a typed gateway error, so the CLI exits 1 with a clean message');
        assert.equal(error.kind, 'Configuration');
        assert.match(error.message, /[Nn]othing was changed/);
        assert.match(error.message, /still authenticates/);
        return true;
      }
    );
    // The rejection is the guarantee: nothing came back, so the caller has
    // nothing to write and the store still holds the old verifier.
    assert.equal(before.config.server.masterKeyVerifier, computeMasterKeyVerifier(OLD_KEY, ENV), 'input state untouched');
  });
});

describe('runMasterKeyRotate: non-interactive', () => {
  it('with the env var: no prompts, the key is never printed, and the verifier is the supplied one', async () => {
    const printed: string[] = [];

    const result = await runMasterKeyRotate(neverAsk, seededState(), {
      env: hermeticEnv({ [MASTER_KEY_ENV]: NEW_KEY }),
      interactive: false,
      generate: neverGenerate,
      print: (line) => printed.push(line),
    });

    assert.equal(result.masterKeyDisplayed, false);
    assert.equal(result.nextState.config.server.masterKeyVerifier, computeMasterKeyVerifier(NEW_KEY, ENV));
    assert.ok(!printed.join('\n').includes(NEW_KEY), 'a supplied key was echoed into the log');
  });

  it('without the env var: refuses BEFORE prompting and before a key is even generated', async () => {
    let generated = false;

    await assert.rejects(
      runMasterKeyRotate(neverAsk, seededState(), {
        env: hermeticEnv(),
        interactive: false,
        generate: () => {
          generated = true;
          return NEW_KEY;
        },
        print: () => {},
      }),
      (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.match(error.message, /master-key rotate/);
        assert.match(error.message, /[Nn]othing was changed/);
        return true;
      }
    );
    assert.equal(generated, false, 'a key was generated for a run that could never have shown it to anyone');
  });
});

// ROTATING TO THE KEY ALREADY IN FORCE IS REFUSED — the one check in this module
// that looks at the OLD key rather than the new one.
//
// Without it the command is not merely useless, it LIES: the transform replaces
// the verifier with an identical one, the commit succeeds, and the CLI reports
// "The old key no longer authenticates." The operator who reaches this is the one
// who can least afford to be told that — someone responding to a disclosure, who
// re-exported the very key they are trying to revoke because it is the value
// already in their shell, their `.env`, or the ticket they are working from.
//
// The refusal therefore lands BEFORE the confirm: no notice, no re-entry, no
// ceremony for a rotation that was never going to change anything.
describe('runMasterKeyRotate: the key already in force', () => {
  it('non-interactive: refuses instead of committing a no-op that reports the old key revoked', async () => {
    const before = seededState();

    await assert.rejects(
      runMasterKeyRotate(neverAsk, before, {
        env: hermeticEnv({ [MASTER_KEY_ENV]: OLD_KEY }),
        interactive: false,
        generate: neverGenerate,
        print: () => assert.fail('a refused rotate printed something'),
      }),
      (error: unknown) => {
        assert.ok(isGatewayError(error), 'a typed gateway error, so the CLI exits 1 with a clean message');
        assert.equal(error.kind, 'Configuration');
        assert.match(error.message, new RegExp(`${MASTER_KEY_ENV} holds the CURRENT master key`));
        assert.match(error.message, /would change nothing while reporting the old key revoked/);
        assert.match(error.message, /[Nn]othing was changed/);
        assert.match(error.message, /remains in force/);
        // Actionable, and the action is a NEW key rather than a re-run.
        assert.match(error.message, /openssl rand -hex 32/);
        // THE VALUE IN HAND IS THE LIVE CREDENTIAL. A refusal that quoted it back
        // would disclose a working master key into a CI log to explain that it
        // was not replaced.
        assert.ok(!error.message.includes(OLD_KEY), 'the refusal echoed the live master key');
        return true;
      }
    );
    assert.equal(before.config.server.masterKeyVerifier, computeMasterKeyVerifier(OLD_KEY, ENV), 'input state untouched');
  });

  // The ordering half. `neverAsk` and a `print` that fails ARE the assertion:
  // reaching either means the operator was walked through a re-entry ceremony —
  // and shown a "shown once, save it now" notice — for a key they already hold.
  it('interactive: aborts BEFORE the notice and before the re-entry is ever asked for', async () => {
    await assert.rejects(
      runMasterKeyRotate(neverAsk, seededState(), {
        env: hermeticEnv({ [MASTER_KEY_ENV]: OLD_KEY }),
        interactive: true,
        generate: neverGenerate,
        print: (line) => assert.fail(`a refused rotate printed: ${line}`),
      }),
      (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.match(error.message, /holds the CURRENT master key/);
        return true;
      }
    );
  });

  // The guard must not have cost the feature. A different key still rotates, on
  // the same fixture and through the same arm.
  it('a genuinely new key still rotates', async () => {
    const result = await runMasterKeyRotate(neverAsk, seededState(), {
      env: hermeticEnv({ [MASTER_KEY_ENV]: NEW_KEY }),
      interactive: false,
      generate: neverGenerate,
      print: () => {},
    });

    assert.equal(result.nextState.config.server.masterKeyVerifier, computeMasterKeyVerifier(NEW_KEY, ENV));
    assert.equal(verifyMasterKey(OLD_KEY, result.nextState.config.server.masterKeyVerifier, ENV), false);
  });

  // A store whose verifier this build cannot match is exactly what a rotate is
  // FOR — recovering an install nobody can authenticate to. It must not be read
  // as "the same key" and refused.
  it('an unrecognised stored verifier does not read as a match — the rotate proceeds', async () => {
    const stranded = seededState();
    const state: StoreState = {
      ...stranded,
      config: { ...stranded.config, server: { ...stranded.config.server, masterKeyVerifier: 'legacy-plaintext-not-a-verifier' } },
    };

    const result = await runMasterKeyRotate(neverAsk, state, {
      env: hermeticEnv({ [MASTER_KEY_ENV]: NEW_KEY }),
      interactive: false,
      generate: neverGenerate,
      print: () => {},
    });

    assert.equal(result.nextState.config.server.masterKeyVerifier, computeMasterKeyVerifier(NEW_KEY, ENV));
  });
});

describe('runMasterKeyRotate: what a rotation must NOT disturb', () => {
  it('carries every credential and compiled authority through BY REFERENCE', async () => {
    const before = { ...seededState(), compiledAuthoring: defaultTestAuthority().authoring };
    const result = await runMasterKeyRotate(scriptedIo([NEW_KEY]), before, {
      env: hermeticEnv(),
      interactive: true,
      generate: () => NEW_KEY,
      print: () => {},
    });

    assert.equal(result.nextState.sealedKeys, before.sealedKeys);
    assert.equal(result.nextState.credentialVersions, before.credentialVersions);
    assert.equal(result.nextState.compiledAuthoring, before.compiledAuthoring);
    assert.equal(result.nextState.config.virtualKeys, before.config.virtualKeys);
    assert.equal(result.nextState.config.server.port, before.config.server.port);
  });

  it('the old key stops verifying and the new one starts — the unit half of old-401/new-200', async () => {
    const result = await runMasterKeyRotate(scriptedIo([NEW_KEY]), seededState(), {
      env: hermeticEnv(),
      interactive: true,
      generate: () => NEW_KEY,
      print: () => {},
    });

    const verifier = result.nextState.config.server.masterKeyVerifier;
    assert.equal(verifyMasterKey(OLD_KEY, verifier, ENV), false, 'the replaced key must no longer authenticate');
    assert.equal(verifyMasterKey(NEW_KEY, verifier, ENV), true, 'the new key must authenticate');
  });

  it('NEITHER key reaches the state the caller is about to persist', async () => {
    const result = await runMasterKeyRotate(scriptedIo([NEW_KEY]), seededState(), {
      env: hermeticEnv(),
      interactive: true,
      generate: () => NEW_KEY,
      print: () => {},
    });

    const serialized = JSON.stringify(result.nextState);
    assert.ok(!serialized.includes(NEW_KEY), 'the new master key reached the persistable state');
    assert.ok(!serialized.includes(OLD_KEY), 'the old master key reached the persistable state');
  });

  it('threads the env to the VERIFIER ROOT, not merely to the key lookup', async () => {
    // The failure this catches shipped once already: a caller
    // supplying an env got the key from their dict and the ROOT from the
    // process, which looked like injection and was not. A pinned root here must
    // therefore produce a digest the same pinned root reproduces — and a
    // different root must produce a different one.
    const pinned = { [MASTER_KEY_ENV]: NEW_KEY, TOKEDEX_VERIFIER_ROOT: 'b'.repeat(64) };
    const result = await runMasterKeyRotate(neverAsk, seededState(), {
      env: pinned,
      interactive: false,
      generate: neverGenerate,
      print: () => {},
    });

    const verifier = result.nextState.config.server.masterKeyVerifier;
    assert.equal(verifier, computeMasterKeyVerifier(NEW_KEY, pinned));
    assert.notEqual(verifier, computeMasterKeyVerifier(NEW_KEY, ENV), 'the suite-wide root must NOT have been used');
    assert.equal(verifyMasterKey(NEW_KEY, verifier, pinned), true);
  });
});
