// WHERE THE FIRST-RUN MASTER KEY COMES FROM, AND HOW WE KNOW IT SURVIVED THE
// TERMINAL.
//
// The master key is stored as a one-way VERIFIER: the gateway cannot
// read it back, so a key the operator did not capture is not recoverable and the
// install has to be re-made. That turns "we printed it, they'll see it" into a
// real failure mode, and it has two shapes:
//
//   - THE SCROLLBACK: a generated key printed into a `docker run` log, a CI step
//     or a supervisor's journal, ten thousand lines above where anyone looks.
//   - THE GLANCE: an operator on a terminal who reads the notice, means to save
//     it, and doesn't.
//
// So there is exactly one invariant here, and both arms below serve it:
//
//     NO PATH GENERATES A MASTER KEY AND THEN LOSES IT.
//
// The key is either SUPPLIED deliberately (`TOKEDEX_MASTER_KEY` — the operator
// already has it, wherever they got it from) or CONFIRMED BY RE-ENTRY on a real
// terminal. With no terminal and no supplied key there is no third option that
// is not "generate a secret and hope" — so that combination is a startup
// failure, the same house rule the custody tier follows in `kek-custody.ts`:
// never a silent degrade.
//
// CONFIRMATION RUNS BEFORE THE STORE IS WRITTEN. If it ran after, a failed
// confirmation would leave a persisted config whose master key nobody holds —
// and because a config now EXISTS, re-running the gateway would not re-run init.
// That is precisely the unrecoverable state this file is here to prevent, so the
// caller confirms first and persists second.

import { GatewayError } from '@tokedex/engine';
import { assertGatewayCredentialToken } from '@tokedex/ports/gateway-credentials';
import { assertMasterKeyLength, assertMasterKeyShapeAllowed } from '../auth/master-key.js';
import { formatBootstrapMasterKeyNotice } from '../cli-output.js';
import type { PromptIo } from './wizard.js';

/** The environment seam. Threaded explicitly, as in `kek-custody.ts`. */
export type Env = Readonly<Record<string, string | undefined>>;

/**
 * Supply the master key instead of having one generated. Read on first run in
 * EVERY mode: interactive runs use it in place of a generated key (and still
 * ask for the re-entry), non-interactive runs REQUIRE it.
 */
export const MASTER_KEY_ENV = 'TOKEDEX_MASTER_KEY';

export const MASTER_KEY_SAVE_ENV = 'TOKEDEX_MASTER_KEY_SAVE';

const SAVE_ON = new Set(['1', 'true', 'yes', 'on']);
const SAVE_OFF = new Set(['0', 'false', 'no', 'off']);

/**
 * Whether the gateway keeps its master key in the state directory's `master-key` file: on unless set to off, spelled
 * as `TOKEDEX_UPDATE_CHECK` is. A value it cannot read refuses, because guessing could write a key to disk.
 */
export function masterKeySaveEnabled(env: Env): boolean {
  const raw = env[MASTER_KEY_SAVE_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === '' || SAVE_ON.has(raw)) return true;
  if (SAVE_OFF.has(raw)) return false;
  throw new GatewayError('Configuration', `${MASTER_KEY_SAVE_ENV} must be on or off (or 1, true, yes; 0, false, no).`);
}

/**
 * Bounded, because an unbounded loop against a paste that will never match is
 * just a hang with extra steps. Three is enough for a fumbled paste and few
 * enough that a wedged terminal gives up quickly; Ctrl-C still works throughout.
 */
export const MASTER_KEY_CONFIRM_ATTEMPTS = 3;

/**
 * WHICH OPERATION IS PROVISIONING THE KEY.
 *
 * Both arms above are shared by first-run setup and `master-key rotate`. The
 * mechanics are identical (supply-or-generate, then confirm before anything is
 * persisted), but the two REFUSALS have to say opposite things:
 *
 *   - first-run: nothing was saved, there is no install yet, start setup over.
 *   - rotate:    nothing was CHANGED, the install is intact, and the OLD key
 *                still authenticates. A rotate that told an operator "nothing
 *                was saved — run setup again" would read as data loss.
 *
 * REQUIRED rather than defaulted, so the compiler names every call site when a
 * third purpose appears; a default is how the rotate path would quietly inherit
 * first-run copy. And an ENUM rather than caller-supplied message strings: both
 * variants stay in this file, next to the invariant they serve, where a reviewer
 * reads them side by side instead of hunting them across modules.
 */
export type ProvisioningPurpose = 'first-run' | 'rotate';

export interface MasterKeyProvisioning {
  /** The plaintext key. Held only long enough to show, confirm and hash it. */
  readonly masterKey: string;
  readonly source: 'env' | 'generated';
  /** True when the caller must run `confirmMasterKeyRetained` before persisting. */
  readonly requiresConfirmation: boolean;
}

export interface MasterKeyProvisioningOptions {
  /** `canShowMasterKey(process)` at the call site — see that function. */
  readonly interactive: boolean;
  readonly purpose: ProvisioningPurpose;
  generate(): string;
}

/**
 * Structural view of `process` — the two `isTTY` flags and nothing else, so this
 * module stays runtime-portable and a test can pass plain objects.
 */
export interface MasterKeyIoStreams {
  readonly stdin: { readonly isTTY?: boolean | undefined };
  readonly stdout: { readonly isTTY?: boolean | undefined };
}

/**
 * IS THERE AN OPERATOR HERE TO SHOW A KEY TO? — the `interactive` input every
 * caller of `resolveBootstrapMasterKey` has to compute, and the one decision
 * that cannot be made inside it: it is a fact about this process's streams, not
 * about the store.
 *
 * BOTH ENDS OF THE TERMINAL ARE REQUIRED, and the second half is a disclosure
 * fix rather than pedantry. `stdin.isTTY` alone answers only "can somebody type
 * the re-entry?" — it says nothing about WHERE the shown-once notice lands. With
 * stdout redirected or piped (`master-key rotate > rotate.log`, `| tee`,
 * `| less` — a plausible reflex for a command that shows a secret once) a
 * stdin-only gate took the interactive arm and wrote a freshly generated master
 * key into that file; meanwhile the re-entry was echoed on screen by the tty
 * driver, because readline is only in terminal mode when its OUTPUT is a
 * terminal and so never suppressed anything. One command, two copies of the key,
 * neither of them where the operator meant to put one.
 *
 * So the display half is checked too, and a run with a terminal on stdin but not
 * on stdout takes the NON-INTERACTIVE arm: it uses `TOKEDEX_MASTER_KEY` if the
 * operator supplied one, and otherwise refuses loudly. That is the same house
 * rule as everywhere else in this file — never generate a secret and hope — and
 * it is what keeps `createTerminalPromptIo`'s readline `terminal:` flag and this
 * decision from disagreeing: no hidden read is ever reached on a stream that
 * cannot hide it.
 */
export function canShowMasterKey(streams: MasterKeyIoStreams): boolean {
  return streams.stdin.isTTY === true && streams.stdout.isTTY === true;
}

/**
 * Resolve the master key for a first run or a rotation. PURE (no I/O, no
 * prompting) so the non-interactive refusal below happens BEFORE the wizard asks
 * its first question — a container that is going to fail should fail in a
 * second, not after blocking forever on a provider prompt nobody can answer
 * either. For a rotate the same property matters for a different reason: the
 * refusal lands before a new key has been generated, let alone displayed.
 */
export function resolveBootstrapMasterKey(env: Env, opts: MasterKeyProvisioningOptions): MasterKeyProvisioning {
  const supplied = nonEmpty(env[MASTER_KEY_ENV]);

  // With saving off the key lives only where the operator keeps it, so nothing here generates or shows one: the
  // operator supplies it, and having chosen it, needs no re-entry.
  if (!masterKeySaveEnabled(env)) {
    if (supplied === undefined) throw new GatewayError('Configuration', unsavedRefusal(opts.purpose));
    return { masterKey: supplied, source: 'env', requiresConfirmation: false };
  }

  if (!opts.interactive) {
    if (supplied === undefined) {
      throw new GatewayError('Configuration', nonInteractiveRefusal(opts.purpose));
    }
    // Nothing to confirm and nobody to confirm it: the operator chose this value
    // and already has it. It is deliberately NOT printed — a key echoed into
    // container logs is a disclosure that buys nothing here.
    return { masterKey: supplied, source: 'env', requiresConfirmation: false };
  }

  // Interactive. The re-entry is required even for a supplied key — the product
  // call, and it catches the shell that expanded the variable to something other
  // than what is in the operator's password manager.
  if (supplied !== undefined) return { masterKey: supplied, source: 'env', requiresConfirmation: true };
  const generated = opts.generate();
  assertValidMasterKey(generated);
  return { masterKey: generated, source: 'generated', requiresConfirmation: true };
}

/**
 * Refuse a supplied master key spelled like an access token, before the store
 * opens. A bearer is routed by its `tokedex_<type>_` prefix before any verifier
 * runs, so such a key would never be checked. The plaintext is at hand only
 * where the operator supplies it. Only the prefix is judged here: whether the
 * value is a usable key at all is checked where it is read, so a boot that
 * does not read it is not stopped by it.
 */
/** The master key the deployment sets, checked as startup checks it; undefined when none is set. */
export function suppliedMasterKey(env: Env): string | undefined {
  assertSuppliedMasterKeyShape(env);
  return nonEmpty(env[MASTER_KEY_ENV]);
}

export function assertSuppliedMasterKeyShape(env: Env): void {
  assertMasterKeyShapeAllowed(presentValue(env[MASTER_KEY_ENV]));
}

export interface ConfirmMasterKeyDeps {
  readonly io: PromptIo;
  readonly masterKey: string;
  readonly purpose: ProvisioningPurpose;
  print(line: string): void;
  readonly attempts?: number;
}

/**
 * Show the key once, then make the operator prove they captured it.
 *
 * The re-entered value is COMPARED AND DROPPED — never stored, never echoed,
 * never logged. Rejects (rather than looping) once the attempts are spent; the
 * caller has not written anything yet, so a rejection costs a re-run and no key.
 *
 * READ WITHOUT ECHO, and this is the ONLY prompt in the CLI that is. The notice
 * above prints the key once because there is no other way to hand it over; the
 * re-entry has no such excuse, and an echoed re-entry puts a SECOND copy in a
 * scrollback that is routinely a container log, a CI step or a shared screen.
 * The prompt text is unchanged — what the operator sees is identical, and only
 * their own keystrokes stop appearing.
 */
export async function confirmMasterKeyRetained(deps: ConfirmMasterKeyDeps): Promise<void> {
  const attempts = deps.attempts ?? MASTER_KEY_CONFIRM_ATTEMPTS;
  deps.print(formatBootstrapMasterKeyNotice(deps.masterKey));

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const pasted = (await deps.io.askHidden('Re-enter the master key to confirm you’ve saved it: ')).trim();
    if (pasted === deps.masterKey) return;
    const left = attempts - attempt;
    // The mismatch is reported WITHOUT the value the operator typed: a wrong
    // paste is very often a right paste of a different secret.
    if (left > 0) deps.print(`That did not match. Try again (${String(left)} attempt${left === 1 ? '' : 's'} left).`);
  }

  throw new GatewayError('Configuration', confirmRefusal(deps.purpose, attempts));
}

// ── The two purpose-specific refusals ────────────────────────────────────────
//
// Kept adjacent, and adjacent to the invariant block at the top of this file, so
// the pair is reviewed as a pair. Both name `MASTER_KEY_ENV` and both end with
// something the operator can DO; they differ only in what they promise about the
// state of the install, which is the whole reason the purpose exists.

function nonInteractiveRefusal(purpose: ProvisioningPurpose): string {
  if (purpose === 'rotate') {
    return (
      `Non-interactive \`master-key rotate\` requires ${MASTER_KEY_ENV} to be set. There is no terminal ` +
      `to display a generated master key on — and the key is stored as a one-way verifier, so the gateway ` +
      `can never show it to you later. Nothing was changed: the current master key remains in force. ` +
      `Generate one (e.g. \`openssl rand -hex 32\`), save it in a password manager or secret store, and ` +
      `pass it as ${MASTER_KEY_ENV} — or run \`master-key rotate\` on a terminal.`
    );
  }
  return (
    `Non-interactive setup requires ${MASTER_KEY_ENV} to be set. This is a first run with no ` +
    `config and no terminal to display a generated master key on — and the key is stored as a ` +
    `one-way verifier, so the gateway can never show it to you later. Generate one (e.g. ` +
    `\`openssl rand -hex 32\`), save it in a password manager or secret store, and pass it as ` +
    `${MASTER_KEY_ENV}. Or run the gateway once on a terminal to be walked through setup.`
  );
}

function unsavedRefusal(purpose: ProvisioningPurpose): string {
  const nothing = purpose === 'rotate' ? 'Nothing was changed: the current master key remains in force. ' : '';
  return (
    `${MASTER_KEY_SAVE_ENV} is off, so ${purpose === 'rotate' ? '`master-key rotate`' : 'setup'} requires ${MASTER_KEY_ENV}, because ` +
    `the gateway neither generates nor shows a master key it does not save. ${nothing}Generate one (e.g. ` +
    `\`openssl rand -hex 32\`), save it in a password manager or secret store, and pass it as ${MASTER_KEY_ENV}.`
  );
}

function confirmRefusal(purpose: ProvisioningPurpose, attempts: number): string {
  if (purpose === 'rotate') {
    return (
      `Master key not confirmed after ${String(attempts)} attempts — aborting the rotation. Nothing was ` +
      `changed: the existing master key still authenticates and this new key is discarded. Run ` +
      `\`master-key rotate\` again, or set ${MASTER_KEY_ENV} to a key you already hold.`
    );
  }
  // Deliberately NOT "nothing was saved": a failed first run still leaves
  // `auth/verifier-root.key` behind, created on first use. That is benign — it
  // discloses nothing about any key and the install is genuinely un-provisioned
  // — but a blanket claim the filesystem contradicts is the kind of prose this
  // repo does not ship. The narrower statement is exactly true.
  return (
    `Master key not confirmed after ${String(attempts)} attempts — refusing to start. No config was ` +
    `written and this key is now discarded. Run the gateway again to start setup over, ` +
    `or set ${MASTER_KEY_ENV} to a key you already hold.`
  );
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = presentValue(value);
  if (trimmed !== undefined) {
    assertValidMasterKey(trimmed);
    assertMasterKeyLength(trimmed);
  }
  return trimmed;
}

function presentValue(value: string | undefined): string | undefined {
  // Trimmed for the same reason every other TOKEDEX_* variable is: an empty or
  // whitespace-only value is an unexpanded `${VAR}` rather than a key, and a
  // trailing newline is what `--env-file` and `$(cat secret)` produce. Trimming
  // here is what makes the value the operator believes they set the value we hash.
  const trimmed = value?.trim();
  return trimmed === '' ? undefined : trimmed;
}

function assertValidMasterKey(value: string): void {
  try {
    assertGatewayCredentialToken(value);
  } catch {
    throw new GatewayError(
      'Configuration',
      `${MASTER_KEY_ENV} must be 1..512 visible ASCII characters, excluding comma`
    );
  }
}
