// Master-key provisioning at first run.
//
// The invariant these tests exist to hold: THERE IS NO PATH WHERE A MASTER KEY
// IS GENERATED AND THEN LOST. The key is stored as a verifier, so a
// key the operator never captured is unrecoverable — the install has to be
// re-created. So the key is either supplied deliberately (`TOKEDEX_MASTER_KEY`)
// or confirmed by re-entry, and a non-interactive first run fails fast rather
// than printing a generated key into a log nobody reads.

import { beforeAll, describe, it, onTestFinished } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { BUILT_CLI, assertBuiltCliIsCurrent } from '../built-cli.fixtures.js';
import { isGatewayError } from '@tokedex/engine';
import { createCredentialCustody } from './credential-custody.js';
import type { StoreState } from '../config/store-state.js';
import {
  MASTER_KEY_CONFIRM_ATTEMPTS,
  MASTER_KEY_ENV,
  assertSuppliedMasterKeyShape,
  canShowMasterKey,
  confirmMasterKeyRetained,
  resolveBootstrapMasterKey,
} from './master-key-provisioning.js';
import { buildCompiledStateFromAnswers, compiledCredentials, runFirstRunInit, runCompiledWizard, type PromptIo } from './wizard.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { ROOT_ENV, testEnv } from '../test-env.fixtures.js';

const SUPPLIED_KEY = `operator-supplied-key-${'x'.repeat(16)}`;

/** A `generate` that fails the test if the resolver ever falls back to it. */
function neverGenerate(): string {
  assert.fail('a master key was generated even though one was supplied');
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

// IS THERE AN OPERATOR HERE TO SHOW A KEY TO? — the gate in front of every arm
// below, and the one input to `resolveBootstrapMasterKey` that is a fact about
// the process rather than about the store.
//
// The case these tests exist for is the SECOND flag. A stdin-only gate answered
// "can somebody type the re-entry?" and called that interactive — so
// `master-key rotate > rotate.log` generated a key and wrote it into the log,
// while the operator's re-entry was echoed on screen by the tty driver (readline
// only suppresses echo when its OUTPUT is a terminal). Requiring both flags
// routes that invocation to the non-interactive arm instead, where it either
// uses a supplied key or refuses loudly.
describe('canShowMasterKey: both ends of the terminal, or no reveal', () => {
  const tty = { isTTY: true };
  const notTty = { isTTY: false };
  // A pipe/file handle: `isTTY` is absent entirely rather than false.
  const redirected = {};



  it('is false with no terminal on stdin, however stdout is wired', () => {
    assert.equal(canShowMasterKey({ stdin: redirected, stdout: tty }), false);
    assert.equal(canShowMasterKey({ stdin: notTty, stdout: tty }), false);
    assert.equal(canShowMasterKey({ stdin: redirected, stdout: redirected }), false);
  });

  it('demands the literal `true`, never a truthy stand-in', () => {
    // `isTTY` is optional on a plain stream, so an accidental `!= undefined`
    // reading of it would call every pipe a terminal.
    const truthy = { isTTY: 1 as unknown as boolean };
    assert.equal(canShowMasterKey({ stdin: truthy, stdout: truthy }), false);
  });

  it('routes the redirected-stdout run to the SAME arm a run with no terminal takes', () => {
    // The property that makes the gate load-bearing rather than cosmetic: what
    // it returns is exactly `resolveBootstrapMasterKey`'s `interactive`, so a
    // false here means "supply a key or be refused" — never "generate one and
    // hope somebody reads the log".
    const interactive = canShowMasterKey({ stdin: tty, stdout: redirected });
    assert.throws(
      () => resolveBootstrapMasterKey({}, { interactive, generate: () => 'never-shown', purpose: 'rotate' }),
      (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.match(error.message, new RegExp(MASTER_KEY_ENV));
        return true;
      }
    );
    // And with a supplied key it proceeds without displaying anything.
    const supplied = resolveBootstrapMasterKey(
      { [MASTER_KEY_ENV]: SUPPLIED_KEY },
      { interactive, generate: neverGenerate, purpose: 'rotate' }
    );
    assert.equal(supplied.masterKey, SUPPLIED_KEY);
    assert.equal(supplied.requiresConfirmation, false, 'nothing may be shown on a stream the operator is not watching');
  });
});

describe('resolveBootstrapMasterKey: where the first-run master key comes from', () => {

  it('uses TOKEDEX_MASTER_KEY verbatim instead of generating one', () => {
    const provisioning = resolveBootstrapMasterKey(
      { [MASTER_KEY_ENV]: SUPPLIED_KEY },
      { interactive: true, generate: neverGenerate, purpose: 'first-run' }
    );

    assert.equal(provisioning.masterKey, SUPPLIED_KEY);
    assert.equal(provisioning.source, 'env');
  });


  it('trims a supplied value, so a trailing newline from an env-file is not part of the key', () => {
    const provisioning = resolveBootstrapMasterKey(
      { [MASTER_KEY_ENV]: `  ${SUPPLIED_KEY}\n` },
      { interactive: true, generate: neverGenerate, purpose: 'first-run' }
    );
    assert.equal(provisioning.masterKey, SUPPLIED_KEY);
  });

  it('refuses a custom master key outside the public gateway credential grammar without echoing it', () => {
    const invalid = `bad key,${'x'.repeat(513)}`;
    assert.throws(() => resolveBootstrapMasterKey({ [MASTER_KEY_ENV]: invalid }, { interactive: false, generate: neverGenerate, purpose: 'first-run' }), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.kind, 'Configuration');
      assert.match(error.message, /1\.\.512 visible ASCII/);
      assert.ok(!error.message.includes(invalid));
      return true;
    });
  });

  it('refuses a short supplied key on every path that would set it, judged on the trimmed value, without echoing it', () => {
    const short = 'x'.repeat(31);
    for (const supplied of ['short-key', short, `  ${short}\n`]) {
      for (const purpose of ['first-run', 'rotate'] as const) {
        for (const interactive of [true, false]) {
          assert.throws(() => resolveBootstrapMasterKey({ [MASTER_KEY_ENV]: supplied }, { interactive, generate: neverGenerate, purpose }), (error: unknown) => {
            assert.ok(isGatewayError(error));
            assert.equal(error.kind, 'Configuration');
            assert.match(error.message, /at least 32 characters/);
            assert.ok(!error.message.includes(supplied.trim()), 'the message never echoes the key');
            return true;
          });
        }
      }
    }
  });


  it('non-interactive with the env var set proceeds WITHOUT a confirmation prompt', () => {
    const provisioning = resolveBootstrapMasterKey(
      { [MASTER_KEY_ENV]: SUPPLIED_KEY },
      { interactive: false, generate: neverGenerate, purpose: 'first-run' }
    );

    assert.equal(provisioning.masterKey, SUPPLIED_KEY);
    assert.equal(provisioning.source, 'env');
    assert.equal(provisioning.requiresConfirmation, false, 'there is no terminal to prompt on');
  });


  it('treats an empty or whitespace-only env var as unset (an unexpanded ${VAR} is not a key)', () => {
    for (const blank of ['', '   ', '\n']) {
      assert.throws(
        () => resolveBootstrapMasterKey({ [MASTER_KEY_ENV]: blank }, { interactive: false, generate: neverGenerate, purpose: 'first-run' }),
        /Non-interactive setup requires TOKEDEX_MASTER_KEY/
      );
    }
  });
});

// The store-mode roots run this before the store opens: a bearer is routed by
// its `tokedex_<type>_` prefix before any verifier runs, so a master key spelled
// like an access token would never be checked.
describe('assertSuppliedMasterKeyShape: no supplied master key spelled like an access token', () => {
  it('refuses an access-token prefix, judged on the trimmed value, without echoing the key', () => {
    for (const supplied of [`tokedex_ik_${'0'.repeat(26)}_x`, `  tokedex_mk_${'0'.repeat(26)}_x\n`]) {
      assert.throws(() => assertSuppliedMasterKeyShape({ [MASTER_KEY_ENV]: supplied }), (error: unknown) => {
        assert.ok(isGatewayError(error) && error.kind === 'Configuration', String(error));
        assert.match(error.message, /must not start with/);
        assert.doesNotMatch(error.message, new RegExp('0'.repeat(26)), 'the message never echoes the key');
        return true;
      });
    }
  });


  it('judges only the prefix: a value that is no key at all is refused where it is read', () => {
    const unusable = { [MASTER_KEY_ENV]: 'not,a key' };
    assert.doesNotThrow(() => assertSuppliedMasterKeyShape(unusable));
    assert.throws(() => resolveBootstrapMasterKey(unusable, { interactive: false, generate: neverGenerate, purpose: 'first-run' }), /must be 1\.\.512 visible ASCII/);
    // A process that only holds the variable, on a store it will not re-key, is not stopped by its length.
    assert.doesNotThrow(() => assertSuppliedMasterKeyShape({ [MASTER_KEY_ENV]: 'short-key' }));
  });
});

// Both arms of this file are now shared with `master-key rotate`, and
// the two refusals must not read the same. A first-run refusal ends with
// "nothing was saved, start setup over"; the rotate refusal has to say the
// OPPOSITE — the install is intact and the OLD key still authenticates. Telling
// an operator mid-rotate that nothing was saved is technically true about the
// write and alarming about the install.
describe('provisioning purpose: the rotate copy says the opposite of the first-run copy', () => {
  it('a non-interactive rotate without the env var refuses in ROTATE terms, not setup terms', () => {
    assert.throws(
      () => resolveBootstrapMasterKey({}, { interactive: false, generate: neverGenerate, purpose: 'rotate' }),
      (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.equal(error.kind, 'Configuration');
        assert.match(error.message, /master-key rotate/, 'names the command the operator ran');
        assert.match(error.message, new RegExp(MASTER_KEY_ENV), 'names the variable to set');
        assert.match(error.message, /[Nn]othing was changed/, 'the install is intact');
        assert.match(error.message, /remains in force|still authenticates/, 'the OLD key still works');
        assert.doesNotMatch(error.message, /refusing to start|first run|setup over/i, 'this is not a first run');
        return true;
      }
    );
  });

  it('a failed re-entry during a rotate aborts the ROTATION, leaving the old key in force', async () => {
    const io = scriptedIo(Array.from({ length: MASTER_KEY_CONFIRM_ATTEMPTS }, () => 'nope'));

    await assert.rejects(
      confirmMasterKeyRetained({ io, masterKey: 'new-key', print: () => {}, purpose: 'rotate' }),
      (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.match(error.message, /[Nn]othing was changed/);
        assert.match(error.message, /still authenticates/, 'the existing key is explicitly still good');
        assert.match(error.message, /discarded/, 'and the unconfirmed new key is gone');
        assert.doesNotMatch(error.message, /refusing to start|nothing was saved|setup over/i);
        return true;
      }
    );
  });

});

describe('confirmMasterKeyRetained: shown once, then proved saved', () => {
  it('shows the key with a record-it-now warning and accepts an exact re-entry', async () => {
    const io = scriptedIo(['shown-once-key']);
    const printed: string[] = [];

    await confirmMasterKeyRetained({ io, masterKey: 'shown-once-key', print: (line) => printed.push(line), purpose: 'first-run' });

    const output = printed.join('\n');
    assert.equal(output.split('shown-once-key').length - 1, 1, 'the key must be displayed exactly once');
    assert.match(output, /password manager/i);
    assert.match(output, /shown ONCE and cannot be recovered/);
    assert.equal(io.asked.length, 1);
    assert.match(io.asked[0] ?? '', /Re-enter the master key/);
  });

  // THE RE-ENTRY IS READ WITHOUT ECHO, and this is the seam-level proof of it.
  //
  // The notice above prints the key once because there is no other way to hand it
  // over. The re-entry has no such excuse: typing it back echoes a SECOND copy
  // into a scrollback that is routinely a `docker run` log, a CI step, or a
  // screen someone is sharing. This asserts WHICH reader is used rather than
  // driving a real terminal — the muting itself is a readline detail, but "the
  // confirm must never reach the echoing reader" is the rule worth pinning.
  //
  // The prompt TEXT is pinned here too, in full and including its U+2019
  // apostrophe: it is what the end-to-end expect(1) coverage matches on.
  it('reads the re-entry through the HIDDEN reader, with the prompt text unchanged', async () => {
    const asked: Array<{ readonly via: string; readonly question: string }> = [];
    const io: PromptIo = {
      ask: async (question: string) => {
        asked.push({ via: 'ask', question });
        return 'shown-once-key';
      },
      askHidden: async (question: string) => {
        asked.push({ via: 'askHidden', question });
        return 'shown-once-key';
      },
    };

    await confirmMasterKeyRetained({ io, masterKey: 'shown-once-key', print: () => {}, purpose: 'first-run' });

    assert.deepEqual(
      asked.map((entry) => entry.via),
      ['askHidden'],
      'the master-key re-entry reached the ECHOING reader'
    );
    assert.equal(asked[0]?.question, 'Re-enter the master key to confirm you’ve saved it: ');
  });

  it('re-prompts on a mismatch and proceeds only on an exact match', async () => {
    const io = scriptedIo(['wrong-paste', 'shown-once-key']);
    const printed: string[] = [];

    await confirmMasterKeyRetained({ io, masterKey: 'shown-once-key', print: (line) => printed.push(line), purpose: 'first-run' });

    assert.equal(io.asked.length, 2, 'a mismatch must re-prompt');
    assert.match(printed.join('\n'), /did not match/i);
  });

  it('rejects a near-miss — the comparison is equality, not a prefix', async () => {
    const io = scriptedIo(['shown-once-ke', 'shown-once-keys', 'shown-once-key']);
    await confirmMasterKeyRetained({ io, masterKey: 'shown-once-key', print: () => {}, purpose: 'first-run' });
    assert.equal(io.asked.length, 3);
  });


  it('gives up after a bounded number of attempts rather than looping forever', async () => {
    const io = scriptedIo(Array.from({ length: MASTER_KEY_CONFIRM_ATTEMPTS }, () => 'nope'));

    await assert.rejects(
      confirmMasterKeyRetained({ io, masterKey: 'shown-once-key', print: () => {}, purpose: 'first-run' }),
      (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.equal(error.kind, 'Configuration');
        assert.match(error.message, /not confirmed/i);
        return true;
      }
    );
    assert.equal(io.asked.length, MASTER_KEY_CONFIRM_ATTEMPTS, 'the retry loop must be bounded');
  });

  it('never echoes the pasted confirmation back', async () => {
    const io = scriptedIo(['CONFIRM-SENTINEL-1', 'shown-once-key']);
    const printed: string[] = [];
    await confirmMasterKeyRetained({ io, masterKey: 'shown-once-key', print: (line) => printed.push(line), purpose: 'first-run' });
    assert.ok(!printed.join('\n').includes('CONFIRM-SENTINEL-1'), 'the wrong paste was echoed back');
  });
});

describe('first-run wiring: the supplied key reaches the config only as a verifier', () => {
  it('an env-supplied key produces its verifier, and neither it nor the confirmation is stored', async () => {
    const envKey = 'MASTER-SENTINEL-c0ffee-0123456789abcdef';
    const confirmation = `${envKey}`;
    const provisioning = resolveBootstrapMasterKey({ [MASTER_KEY_ENV]: envKey }, { interactive: true, generate: neverGenerate, purpose: 'first-run' });

    const wizardIo = scriptedIo(['KEY-SENTINEL-1234', '4000']);
    const answers = await runCompiledWizard(wizardIo, { credentials: [{ name: 'OPENAI_API_KEY', kind: 'key', providers: ['openai'] }], generateMasterKey: () => provisioning.masterKey, defaultPort: 4000 });
    const state = buildCompiledStateFromAnswers(answers, ROOT_ENV);

    await confirmMasterKeyRetained({ io: scriptedIo([confirmation]), masterKey: provisioning.masterKey, print: () => {}, purpose: 'first-run' });

    assert.equal(state.config.server.masterKeyVerifier, computeMasterKeyVerifier(envKey, ROOT_ENV));
    const serialized = JSON.stringify(state);
    assert.ok(!serialized.includes(envKey), 'the raw master key reached the persisted state');
    assert.ok(!serialized.includes(confirmation), 'the pasted confirmation reached the persisted state');
  });
});

// `runFirstRunInit` is the whole shipped first run minus the terminal, so these
// hold the ORDER — which is the actual security property. `cli.ts` only supplies
// readline and `process.stdin.isTTY`.
describe('runFirstRunInit: interactive with TOKEDEX_MASTER_KEY_SAVE=off', () => {
  const credentials = [{ name: 'OPENAI_API_KEY', kind: 'key', providers: ['openai'] }] as const;
  const neverAsk: PromptIo = {
    ask: async (question) => assert.fail(`asked before refusing: ${question}`),
    askHidden: async (question) => assert.fail(`asked before refusing: ${question}`),
  };

  it('refuses without the env var before asking anything, generating and showing nothing', async () => {
    await assert.rejects(
      runFirstRunInit(neverAsk, { compiledCredentials: credentials, env: testEnv({ TOKEDEX_MASTER_KEY_SAVE: 'off' }), interactive: true,
        generateMasterKey: neverGenerate, defaultPort: 4000, print: () => assert.fail('printed') }),
      /TOKEDEX_MASTER_KEY_SAVE is off, so setup requires TOKEDEX_MASTER_KEY/u,
    );
  });

  it('takes the env var without showing it or asking for it again', async () => {
    const io = scriptedIo(['sk-provider', '4000']);
    const printed: string[] = [];
    const result = await runFirstRunInit(io, { compiledCredentials: credentials,
      env: testEnv({ TOKEDEX_MASTER_KEY_SAVE: 'off', [MASTER_KEY_ENV]: SUPPLIED_KEY }),
      interactive: true, generateMasterKey: neverGenerate, defaultPort: 4000, print: (line) => printed.push(line) });
    assert.equal(result.masterKeyDisplayed, false);
    assert.equal(result.state.config.server.masterKeyVerifier, computeMasterKeyVerifier(SUPPLIED_KEY, ROOT_ENV));
    assert.equal(io.asked.length, 2, 'no re-entry prompt');
    assert.ok(!printed.join('\n').includes(SUPPLIED_KEY));
  });
});

describe('runFirstRunInit: the order the shipped first run happens in', () => {
  const WIZARD_ANSWERS: ReadonlyArray<string> = ['sk-provider', '4000'];

  it('interactive: generates, shows, and returns a persistable state only after the re-entry', async () => {
    const io = scriptedIo([...WIZARD_ANSWERS, 'wrong-paste', 'generated-key']);
    const printed: string[] = [];

    const result = await runFirstRunInit(io, { compiledCredentials: [{ name: 'OPENAI_API_KEY', kind: 'key', providers: ['openai'] }],
      env: testEnv(),
      interactive: true,
      generateMasterKey: () => 'generated-key',
      defaultPort: 4000,
      print: (line) => printed.push(line),
    });

    assert.equal(result.masterKeyDisplayed, true);
    assert.equal(result.state.config.server.masterKeyVerifier, computeMasterKeyVerifier('generated-key', ROOT_ENV));
    assert.equal(io.asked.length, WIZARD_ANSWERS.length + 2, 'the mismatch must have re-prompted');
    assert.equal(printed.join('\n').split('generated-key').length - 1, 1, 'the key must be shown exactly once');
  });

  it('interactive: an unconfirmed key yields NO state — there is nothing for the caller to persist', async () => {
    const io = scriptedIo([...WIZARD_ANSWERS, ...Array.from({ length: MASTER_KEY_CONFIRM_ATTEMPTS }, () => 'nope')]);

    // The whole reason confirmation precedes the store write: this rejection has
    // to leave the install with no config at all, so a re-run starts over with a
    // fresh key. A saved config whose master key nobody holds is unrecoverable.
    await assert.rejects(
      runFirstRunInit(io, { compiledCredentials: [{ name: 'OPENAI_API_KEY', kind: 'key', providers: ['openai'] }], env: testEnv(), interactive: true, generateMasterKey: () => 'generated-key', defaultPort: 4000, print: () => {} }),
      /not confirmed/i
    );
  });

  it('non-interactive with the env var: no confirmation prompt, and the key is never displayed', async () => {
    const io = scriptedIo([...WIZARD_ANSWERS]);
    const printed: string[] = [];

    const result = await runFirstRunInit(io, { compiledCredentials: [{ name: 'OPENAI_API_KEY', kind: 'key', providers: ['openai'] }],
      env: testEnv({ [MASTER_KEY_ENV]: 'supplied-key-0123456789abcdef-0123' }),
      interactive: false,
      generateMasterKey: neverGenerate,
      defaultPort: 4000,
      print: (line) => printed.push(line),
    });

    assert.equal(result.masterKeyDisplayed, false);
    assert.equal(result.state.config.server.masterKeyVerifier, computeMasterKeyVerifier('supplied-key-0123456789abcdef-0123', ROOT_ENV));
    assert.equal(io.asked.length, WIZARD_ANSWERS.length, 'a run with no terminal must not prompt for a re-entry');
    assert.ok(!printed.join('\n').includes('supplied-key-0123456789abcdef-0123'), 'a supplied key was echoed into the log');
  });

  it('compiled: asks for the bound provider keys instead of a model', async () => {
    const io = scriptedIo(['', 'sk-provider', '4000']);

    const result = await runFirstRunInit(io, {
      env: testEnv({ [MASTER_KEY_ENV]: 'supplied-key-0123456789abcdef-0123' }),
      interactive: false,
      generateMasterKey: neverGenerate,
      defaultPort: 4000,
      print: () => {},
      compiledCredentials: [
        { name: 'ANTHROPIC_API_KEY', kind: 'key', providers: ['anthropic'] },
        { name: 'OPENAI_API_KEY', kind: 'key', providers: ['openai'] },
      ],
    });

    assert.equal(io.asked.length, 3);
    assert.ok(!io.asked.some((question) => /model/i.test(question)), 'a compiled install never asks for a model');
    assert.deepEqual(result.credentials, { OPENAI_API_KEY: 'sk-provider' });
  });

  it('non-interactive without the env var: refuses BEFORE asking the first question', async () => {
    const refuse = async (question: string): Promise<string> => {
      assert.fail(`a run with no terminal reached a prompt it can never answer: ${question}`);
    };
    const io: PromptIo = { ask: refuse, askHidden: refuse };

    await assert.rejects(
      runFirstRunInit(io, { compiledCredentials: [{ name: 'OPENAI_API_KEY', kind: 'key', providers: ['openai'] }], env: testEnv(), interactive: false, generateMasterKey: neverGenerate, defaultPort: 4000, print: () => {} }),
      /Non-interactive setup requires TOKEDEX_MASTER_KEY/
    );
  });
});

// The unit tests above prove the resolver refuses; this proves the SHIPPED CLI
// does — that a first run with no terminal exits, rather than blocking forever on
// a prompt nobody can answer (a container that hangs at boot is the failure this
// whole feature exists to prevent).
describe('shipped CLI: non-interactive first run', () => {
  beforeAll(() => assertBuiltCliIsCurrent());
  it('exits non-zero with an actionable error instead of hanging on a prompt', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aa-gw-master-key-'));
    try {
      const result = await runCli(home);

      assert.equal(result.code, 1, `expected a non-zero exit\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.match(result.stderr, /Non-interactive setup requires TOKEDEX_MASTER_KEY/);
      // Actionable: it must say what to do, not just what is missing.
      assert.match(result.stderr, /password manager|secret store/i);
      // Nothing was written, so a re-run with the variable set is a clean first run.
      assert.deepEqual(await readdir(home), [], 'the failed first run left state behind');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('a fresh compiled install asks for provider keys and never claims a wizard model is served', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aa-gw-piped-compiled-wizard-'));
    try {
      let served: readonly string[] = [];
      // One answer per provider credential the installed catalogue binds, in
      // the wizard's order, then the port: a provider or host joining the
      // catalogue adds its question here too.
      const credentials = compiledCredentials(createInstalledCompiledGatewayAuthority().authoring);
      const answers = [...credentials.map(({ name }) => (name === 'OPENAI_API_KEY' ? 'test-provider-key' : '')), '0'];
      const result = await runPipedWizard(home, answers, true, {}, async (port) => {
        // `/v1` takes inference keys, never the master key, so the master key
        // mints one first.
        const minted = await fetch(`http://127.0.0.1:${port}/control/v1/inference-keys`, {
          method: 'POST',
          headers: { authorization: 'Bearer piped-master-key-0123456789abcdef', 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'wizard', allowedModels: null }),
        });
        assert.equal(minted.status, 201, await minted.clone().text());
        const { token } = (await minted.json()) as { token: string };
        const models = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(models.status, 200);
        served = ((await models.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id);
      });

      // Discovery lists a Group only once its credential is ready, so this
      // proves the running gateway serves with the stored OpenAI key.
      assert.ok(served.includes('openai/gpt-5.6-luna'), `served: ${served.join(', ')}`);
      assert.ok(!served.some((id) => /^(anthropic|google)\//.test(id)), `served: ${served.join(', ')}`);
      assert.doesNotMatch(result.stdout, /Model id|Serving models?:/);
      assert.match(result.stdout, /Serving the reviewed model catalogue/);
      const keys = credentials.filter(({ kind }) => kind === 'key').map(({ name }) => `${name} ${name === 'OPENAI_API_KEY' ? 'stored' : 'not set'}`);
      assert.ok(result.stdout.includes(`Provider keys: ${keys.join(', ')}`), result.stdout);
      assert.match(result.stdout, /tokedex-gateway listening/);
      assert.doesNotMatch(result.stderr, /gateway:/);
      const saved = JSON.parse(await readFile(join(home, '.tokedex', 'config.json'), 'utf8')) as StoreState;
      assert.ok(saved.adminConfiguration, 'the wizard persists operator intent');
      assert.equal(saved.compiledAuthoring, undefined, 'reviewed authority is separate from operator state');
      const catalogue = JSON.parse(await readFile(join(home, '.tokedex', 'catalogue.json'), 'utf8'));
      assert.ok(catalogue.authoring, 'the wizard persists reviewed catalogue authority');
      assert.equal(Object.hasOwn(saved.config, 'model_list'), false);
      const custody = createCredentialCustody({ ...process.env, TOKEDEX_KEK_DIR: join(home, 'auth') });
      await custody.prime(saved);
      assert.equal(custody.resolve(saved).OPENAI_API_KEY, 'test-provider-key', 'the answers became misaligned');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });


  it('refuses a truncated wizard script without writing a store', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aa-gw-truncated-wizard-'));
    try {
      const result = await runPipedWizard(home, ['', '', 'test-provider-key'], false);

      assert.equal(result.code, 1);
      assert.match(result.stderr, /setup input ended before all wizard questions were answered/);
      assert.deepEqual(await readdir(home), [], 'a truncated wizard wrote state');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

const CLI_TIMEOUT_MS = 30_000;

/** Boot the real CLI with NO terminal on stdin, and resolve when it exits. */
function runCli(home: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    // Explicitly cleared: a developer running the suite with a real master key
    // exported would otherwise silently skip the arm under test.
    delete env[MASTER_KEY_ENV];

    // `ignore` gives the child /dev/null on stdin — not a TTY, which is exactly
    // what `docker run` without `-it`, a CI step and a piped invocation all look
    // like.
    const child = spawn(process.execPath, [BUILT_CLI], { env, stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the CLI hung for ${CLI_TIMEOUT_MS}ms on a non-interactive first run\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, CLI_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(deadline);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Pipe a complete first-run script in one write and stop once the server boots. */
function runPipedWizard(
  home: string,
  answers: ReadonlyArray<string>,
  expectBoot = true,
  overrides: NodeJS.ProcessEnv = {},
  whileListening?: (port: number) => Promise<void>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TOKEDEX_KEK_DIR: join(home, 'auth'),
      // The password pepper a served store creates goes beside the KEK, not
      // into the suite's poisoned verifier-root directory.
      TOKEDEX_VERIFIER_ROOT_DIR: join(home, 'auth'),
      [MASTER_KEY_ENV]: 'piped-master-key-0123456789abcdef',
      ...overrides,
    };
    for (const name of ['ANTHROPIC_API_KEY', 'DEEPINFRA_API_KEY', 'DEEPSEEK_API_KEY', 'FIREWORKS_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_AI_API_KEY', 'OPENAI_API_KEY', 'STEPFUN_API_KEY', 'XAI_API_KEY']) {
      if (overrides[name] === undefined) delete env[name];
    }
    const child = spawn(process.execPath, [BUILT_CLI], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    onTestFinished(() => terminate(child));
    let stdout = '';
    let stderr = '';
    let stopping = false;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const listening = /tokedex-gateway listening on http:\/\/[^:]+:(\d+)/.exec(stdout);
      if (expectBoot && !stopping && listening !== null) {
        stopping = true;
        const probe = whileListening?.(Number(listening[1])) ?? Promise.resolve();
        void probe
          .then(() => terminate(child), async (error: unknown) => { await terminate(child); throw error; })
          .then(() => resolve({ code: child.exitCode, stdout, stderr }), reject);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (!expectBoot) resolve({ code, stdout, stderr });
      else if (!stopping) reject(new Error(`the CLI exited before boot (code ${String(code)})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
    child.stdin.on('error', (error) => reject(error));
    child.stdin.end(`${answers.join('\n')}\n`);
  });
}

const TERMINATE_GRACE_MS = 5_000;

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  if (await raceExit(exited)) return;
  child.kill('SIGKILL');
  if (!(await raceExit(exited))) throw new Error(`gateway process ${String(child.pid)} survived SIGKILL`);
}

async function raceExit(exited: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), TERMINATE_GRACE_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
