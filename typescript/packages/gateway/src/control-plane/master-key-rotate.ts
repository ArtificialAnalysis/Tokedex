// `master-key rotate`. The escape hatch that makes a shown-once,
// verifier-only master key safe to ship.
//
// WHY THIS EXISTS. The master key is stored as a one-way
// verifier, so it cannot be read back out of the config: an operator who loses
// it is locked out of their own control plane with no recovery but re-creating
// the install. `master-key-provisioning.ts` closes half of that ("no path
// generates a master key and then loses it"); this closes the other half — a
// key that WAS lost, or shared, or pasted into a ticket, can be replaced.
//
// NO OLD-KEY CHALLENGE, DELIBERATELY. Rotate is authorized by POSSESSION OF THE
// STORE — the operator is running the binary on the machine that owns the
// config file. Demanding the old key would make the one case this command
// exists for, the operator who no longer has it, the one case it cannot serve;
// and it would buy nothing against an attacker who already has local read/write
// on `~/.tokedex`. That is also the property that keeps the master key safe
// to expose remotely: rotation is not a remote capability, so a stolen key
// cannot be used to lock the owner out.
//
// THE ORDER IS THE SECURITY PROPERTY, which is why it lives in this module and
// not in `cli.ts` — an order that only exists inside a `#!/usr/bin/env node`
// file is an order no test can hold (the same reasoning as `runFirstRunInit`):
//
//   1. RESOLVE FIRST — before a prompt, and before a key is even generated. A
//      run with no terminal and no `TOKEDEX_MASTER_KEY` fails immediately
//      rather than blocking on a question nobody can answer.
//   2. CONFIRM BEFORE THERE IS ANYTHING TO PERSIST. This returns a state to
//      write only after the operator has re-entered the key. A failed
//      confirmation throws, so the caller has nothing to save and the EXISTING
//      key stays in force. Confirming after the write would replace a working
//      master key with one nobody holds — the exact unrecoverable state this
//      command exists to escape, reached by the tool built to escape it.
//
// The plaintext never leaves this function: what comes back carries only the
// verifier, so the caller cannot persist a key by accident.

import { computeMasterKeyVerifier, verifyMasterKey } from '../auth/master-key.js';
import { GatewayError } from '@tokedex/engine';
import { MASTER_KEY_ENV, confirmMasterKeyRetained, resolveBootstrapMasterKey, type Env } from './master-key-provisioning.js';
import { rotateMasterKeyVerifier } from './operations.js';
import type { StoreState } from '../config/store-state.js';
import type { PromptIo } from './wizard.js';

export interface MasterKeyRotateOptions {
  readonly env: Env;
  /** `canShowMasterKey(process)` at the call site — is there anyone to show a key to? */
  readonly interactive: boolean;
  generate(): string;
  print(line: string): void;
  /** Retain the confirmed key privately until the caller commits its verifier. */
  confirmedMasterKey?(masterKey: string): void;
}

export interface MasterKeyRotateResult {
  /** The state to persist. Differs from the input in `server.masterKeyVerifier` ONLY. */
  readonly nextState: StoreState;
  /** True when the key was shown on a terminal; false when it was supplied. */
  readonly masterKeyDisplayed: boolean;
}

/**
 * THE WHOLE ROTATION, minus the terminal. Pure over injected I/O — no fs, no
 * `process`, no clock — so the order above is a property the suite holds rather
 * than a comment.
 *
 * NOTHING IS RE-DERIVED. `rotateMasterKeyVerifier` replaces one field and
 * carries `keys`, `sealedKeys`, `credentialVersions`, compiled authoring and
 * `virtualKeys` through by reference. An operator recovering a lost master key
 * must not discover that their provider credentials were re-sealed, their
 * virtual keys re-minted, or their credential versions advanced as a side
 * effect: the whole point of rotating one credential is that it is ONE
 * credential.
 */
export async function runMasterKeyRotate(
  io: PromptIo,
  state: StoreState,
  opts: MasterKeyRotateOptions
): Promise<MasterKeyRotateResult> {
  const provisioning = resolveBootstrapMasterKey(opts.env, {
    interactive: opts.interactive,
    generate: opts.generate,
    purpose: 'rotate',
  });

  // A ROTATION TO THE KEY ALREADY IN FORCE IS REFUSED, and this is the one
  // check here that is about the OLD key rather than the new one.
  //
  // The failure it prevents is a lie, not a wasted write. `rotateMasterKeyVerifier`
  // would happily replace the verifier with an identical one, the commit would
  // succeed, and the CLI would print "The old key no longer authenticates." —
  // which is false. The invocation that reaches this is exactly the dangerous
  // one: an operator responding to a disclosure, who exports the key they are
  // trying to revoke (it is the value already in their shell, their `.env`, the
  // ticket they are working from) and re-runs. They walk away believing a leaked
  // credential is dead while it still opens the control plane.
  //
  // BEFORE THE CONFIRM, deliberately — the same "fail before anything is shown"
  // rule as the non-interactive refusal above. An env-supplied current key aborts
  // here, so no notice is printed and no re-entry ceremony runs for a rotation
  // that was never going to change anything.
  //
  // For the GENERATED arm this is dead weight by construction (a fresh UUID
  // colliding with the key in force is not a case anyone need plan for), but the
  // check is not conditioned on the source: a guard that only runs down one path
  // is a guard the next caller has to remember.
  //
  // `verifyMasterKey` rather than comparing the two verifier strings: it is
  // constant-time and it answers the question actually being asked ("does this
  // key authenticate today?") without assuming the stored form is a digest this
  // process can reproduce. A store with no verifier, or one in a form this build
  // does not recognise, simply does not match — and a rotate is precisely what
  // fixes that, so it proceeds.
  if (verifyMasterKey(provisioning.masterKey, state.config.server.masterKeyVerifier, opts.env)) {
    throw new GatewayError('Configuration', sameKeyRefusal());
  }

  if (provisioning.requiresConfirmation) {
    await confirmMasterKeyRetained({ io, masterKey: provisioning.masterKey, print: opts.print, purpose: 'rotate' });
  }

  // `env` reaches the VERIFIER ROOT here, not merely the key lookup — the
  // `authenticate(header, config, env)` convention. The root
  // itself is UNCHANGED by a rotate: replacing it would invalidate every
  // virtual key at the same time, which is a fleet-restart operation and not
  // what an operator asked for by rotating one credential.
  const verifier = computeMasterKeyVerifier(provisioning.masterKey, opts.env);
  opts.confirmedMasterKey?.(provisioning.masterKey);

  return { nextState: rotateMasterKeyVerifier(state, verifier), masterKeyDisplayed: provisioning.requiresConfirmation };
}

/**
 * The refusal for a rotation to the key already in force.
 *
 * It NEVER echoes the key, for the same reason no other message here does — and
 * with more force, because the value in hand is by definition the live
 * credential. It names the variable instead, which is the thing the operator has
 * to change, and it ends the way the other rotate refusals end: with what is
 * still true about the install, then with something to DO.
 */
function sameKeyRefusal(): string {
  return (
    `${MASTER_KEY_ENV} holds the CURRENT master key — rotating to the same key would change ` +
    `nothing while reporting the old key revoked. Nothing was changed: the current master key ` +
    `remains in force. Generate a NEW key (e.g. \`openssl rand -hex 32\`), save it, and re-run ` +
    '`master-key rotate`.'
  );
}
