// The virtual-key VERIFIER ROOT.
//
// Custody is the same shape as `fingerprint.key`: 32 random bytes, hex, in a
// `0600` file inside a `0700` directory, load-or-create on first use.
//
// IT IS A SEPARATE FILE, AND THAT IS THE POINT. `fingerprint.key` exists to
// pseudonymise identifiers in telemetry; this key decides whether a bearer token
// is accepted. Same primitive, different authority. Sharing one key would mean a
// component that only ever needed to fingerprint could mint verifiers, and a
// telemetry-key rotation would silently invalidate every credential in the
// store. The wave already established key separation by PURPOSE (the console
// verifier keeps its own file for the same reason); this follows it.
//
// ────────────────────────────────────────────────────────────────────────────
// THE ONE DELIBERATE DIVERGENCE FROM `fingerprint.key`: NO EPHEMERAL FALLBACK.
//
// When the state directory is unwritable, `installFingerprintKey()` falls back
// to a random per-process key and warns. That is right for telemetry: the loss
// is that hashes stop being stable across restarts, and the alternative — an
// unkeyed digest of a live API key — is worse.
//
// The same fallback here would be a catastrophe. A per-process verifier root
// means every stored verifier stops matching the moment the process restarts:
// every virtual key in the install is silently rejected, an outage that looks
// like mass credential revocation and would very reasonably be diagnosed as a
// breach. And a fallback that generates a NEW root also means a mint performed
// during that window writes a verifier nothing can ever check again.
//
// So an unavailable root is a HARD ERROR. Refusing to start is a loud, correct
// failure; authenticating against a key that cannot be the right one is not a
// failure mode we are willing to have. Same rule as the console verifier and
// the KMS wrapper: fail closed, never degrade quietly.
// ────────────────────────────────────────────────────────────────────────────

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { durablePublishSync, restrictSecretPath } from '@tokedex/credential-envelope-file';
import { defaultStorePath } from '../config/store-path.js';
import { VERIFIER_ROOT_ENV, VERIFIER_ROOT_DIR_ENV } from './verifier-root-env.js';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const KEY_BYTES = 32;
const KEY_PATTERN = /^[0-9a-f]{64}$/;

// ────────────────────────────────────────────────────────────────────────────
// ROOT NORMALISATION. READ THIS BEFORE CHANGING ANY OF IT.
//
// THE RULE, stated once so three languages can implement the same thing:
//
//   1. Strip leading and trailing U+0009 TAB, U+000A LF, U+000D CR and
//      U+0020 SPACE — and nothing else. That is exactly what real plumbing
//      appends: `echo` adds an LF, a Windows editor adds CRLF, a YAML block
//      scalar and a shell heredoc add indentation.
//   2. Whatever survives must contain NO whitespace and NO control character
//      of any kind. If it does, REJECT it. Do not normalise it away.
//   3. Only then apply the format check.
//
// WHY REJECT RATHER THAN TRIM HARDER. Silent normalisation is precisely what
// lets two languages disagree about what ONE configured value means. A root
// carrying a BOM was trimmed by `String.prototype.trim()` and NOT trimmed by
// Rust's `str::trim` or Python's `str.strip()`; U+0085 NEL went the other way.
// Same configured root, three different HMAC keys, and tokens minted on one
// gateway silently rejected by the next — the identical failure a trailing
// newline already caused once in this codebase. A rejected root cannot do that.
//
// THIS COMMENT IS THE CANON, NOT THE INCUMBENT `.trim()`. TypeScript is
// conformance canon for this repo, but on U+0085 and U+FEFF the behaviour it
// had was an artefact of the ECMAScript WhiteSpace/LineTerminator production —
// nobody chose it, and it is not defensible as an intentional rule for
// credential material. So the ports are not matching what TS did; all three are
// matching the SPEC above, which TS now implements too. The enumerated set
// below is deliberately hard-coded rather than delegated to any language's
// Unicode tables, because delegating is how the three drifted apart.
// ────────────────────────────────────────────────────────────────────────────

/** The four codepoints stripped from the ends of a configured root. */
const TRIMMED_CODEPOINTS: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0d, 0x20]);

/**
 * True for every codepoint a normalised root may not contain: all C0 controls
 * and SPACE (`<= 0x20`), DEL, the C1 controls (which include U+0085 NEL), the
 * Unicode space separators, LINE/PARAGRAPH SEPARATOR, and U+FEFF (BOM).
 *
 * Enumerated, not inherited from a Unicode property table — the three languages
 * must agree by construction, and their built-in whitespace sets do not.
 */
function isForbiddenInRoot(codepoint: number): boolean {
  if (codepoint <= 0x20) return true; // C0 controls and SPACE
  if (codepoint === 0x7f) return true; // DEL
  if (codepoint >= 0x80 && codepoint <= 0x9f) return true; // C1 controls, incl. U+0085 NEL
  if (codepoint === 0xa0) return true; // NO-BREAK SPACE
  if (codepoint === 0x1680) return true; // OGHAM SPACE MARK
  if (codepoint >= 0x2000 && codepoint <= 0x200a) return true; // EN QUAD … HAIR SPACE
  if (codepoint === 0x2028 || codepoint === 0x2029) return true; // LINE / PARAGRAPH SEPARATOR
  if (codepoint === 0x202f) return true; // NARROW NO-BREAK SPACE
  if (codepoint === 0x205f) return true; // MEDIUM MATHEMATICAL SPACE
  if (codepoint === 0x3000) return true; // IDEOGRAPHIC SPACE
  if (codepoint === 0xfeff) return true; // ZERO WIDTH NO-BREAK SPACE / BOM
  return false;
}

/**
 * Apply the rule above to raw root material. `source` names WHERE the material
 * came from (a path, or the env var) so the operator can find it.
 *
 * Returns the trimmed value, which may be empty — an empty root means "not
 * configured here", and the caller decides what that means for its source.
 *
 * The error NEVER echoes the value: this is key material, and the offending
 * codepoint plus its position is everything a human needs to fix it.
 */
export function normalizeVerifierRoot(raw: string, source: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && TRIMMED_CODEPOINTS.has(raw.charCodeAt(start))) start += 1;
  while (end > start && TRIMMED_CODEPOINTS.has(raw.charCodeAt(end - 1))) end -= 1;
  const trimmed = raw.slice(start, end);

  let index = 0;
  for (const character of trimmed) {
    const codepoint = character.codePointAt(0) ?? 0;
    if (isForbiddenInRoot(codepoint)) {
      throw new VerifierRootUnavailableError(
        `${source} contains ${describeCodepoint(codepoint)} at position ${index}. ` +
          `A verifier root is trimmed of ASCII space, tab, CR and LF only; any other ` +
          `whitespace or control character is REJECTED rather than silently removed, ` +
          `because three languages that normalise differently would disagree about what ` +
          `one configured root means and mint verifiers each other cannot check.`
      );
    }
    index += 1;
  }
  return trimmed;
}

function describeCodepoint(codepoint: number): string {
  return `the forbidden character U+${codepoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * The format check, applied to BOTH root sources.
 *
 * WHY THE ENV OVERRIDE IS VALIDATED TOO — the deliberate decision, recorded.
 * It supplies the SAME THING the file supplies: the HMAC key every stored
 * verifier in the install is computed under. A value acceptable from one source
 * and refused from the other is an inconsistency an operator meets at exactly
 * the wrong moment — while copying a root between nodes to make replicas agree.
 * Unvalidated, `TOKEDEX_VERIFIER_ROOT=changeme` is accepted as 256-bit key
 * material, and `TOKEDEX_VERIFIER_ROOT=$(cat root.key)` that silently caught a
 * shell truncation is accepted as a DIFFERENT namespace from the file it came
 * from. Uppercase hex is the sharpest case: `A…A` and `a…a` are distinct HMAC
 * keys, so accepting either spelling quietly creates two verifier namespaces
 * out of what an operator typed as one value.
 *
 * The cost is that a non-hex override is now a hard startup error. Pre-public,
 * with no install holding a verifier minted under a non-hex root, that is the
 * same reject-don't-migrate posture the wave already took for D3 and D5.
 */
function assertHexRoot(value: string, source: string): void {
  if (!KEY_PATTERN.test(value)) {
    // Never echo the value — it is key material.
    throw new VerifierRootUnavailableError(`${source} does not contain a 256-bit hex key.`);
  }
}

export const VERIFIER_ROOT_FILE = 'verifier-root.key';

/** The environment seam. Threaded explicitly so injection is real, not apparent. */
export type Env = Readonly<Record<string, string | undefined>>;

export { VERIFIER_ROOT_ENV, VERIFIER_ROOT_DIR_ENV };

export class VerifierRootUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(
      `${message} The virtual-key verifier root is required to authenticate any request; ` +
        `refusing to continue rather than reject every key or mint a verifier nothing can check. ` +
        `Set ${VERIFIER_ROOT_ENV} to supply it explicitly.`,
      options
    );
    this.name = 'VerifierRootUnavailableError';
  }
}

export function defaultVerifierRootDir(env: Env): string {
  const override = env[VERIFIER_ROOT_DIR_ENV];
  if (override !== undefined && override !== '') return override;
  return join(dirname(defaultStorePath()), 'auth');
}

/**
 * Load-or-create the root in `dir`, as hex. Idempotent: the first caller writes
 * it, every later caller reads the same bytes back.
 */
export function ensureVerifierRootIn(dir: string): string {
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  } catch (error) {
    throw new VerifierRootUnavailableError(`Could not create ${dir}.`, { cause: error });
  }
  // VERIFY AND TIGHTEN ON EVERY OPEN, not only where the path is created.
  // `mkdirSync(.., { recursive: true, mode })` leaves an existing
  // directory's mode untouched, and a root that was restored, unpacked or copied
  // arrives with whatever mode it had. A world-readable `verifier-root.key` is
  // the HMAC key every stored verifier is computed under: anyone who can read it
  // can mint a token this gateway will accept. See `restrictSecretPath` for why
  // this tightens rather than merely refusing.
  restrictRoot(dir, DIR_MODE);

  const path = join(dir, VERIFIER_ROOT_FILE);
  try {
    const existing = normalizeVerifierRoot(readFileSync(path, 'utf8'), path);
    // AFTER the read: tightening first would quietly repair a `0000` file whose
    // unreadability is a custody failure to report, not to fix.
    restrictRoot(path, FILE_MODE);
    if (existing !== '') {
      // A malformed root is NOT something to overwrite: the existing verifiers
      // were computed under whatever was there. Overwriting would destroy the
      // only thing that can check them, so stop and let a human look.
      assertHexRoot(existing, path);
      return existing;
    }
  } catch (error) {
    if (error instanceof VerifierRootUnavailableError) throw error;
    // ENOENT — fall through and create it.
  }
  const created = randomBytes(KEY_BYTES).toString('hex');
  try {
    // ATOMIC + DURABLE publish, the same writer the KEK uses: a
    // temp file, fsync, then an atomic no-clobber link into place. The old
    // `writeFileSync(path, .., { flag: 'wx' })` created the final inode and THEN
    // wrote it — a concurrent reader could observe an EMPTY verifier root, and a
    // crash could persist a verifier-bearing store without its root, leaving every
    // stored verifier uncheckable. `no-clobber` still throws EEXIST on a lost race,
    // so the recovery below (adopt the winner's key) is unchanged.
    durablePublishSync(path, created, { mode: 'no-clobber', fileMode: FILE_MODE });
  } catch (error) {
    if (isAlreadyExists(error)) {
      // Lost a creation race — read the winner's key rather than clobbering it.
      const raced = normalizeVerifierRoot(readFileSync(path, 'utf8'), path);
      if (KEY_PATTERN.test(raced)) return raced;
    }
    throw new VerifierRootUnavailableError(`Could not write ${path}.`, { cause: error });
  }
  return created;
}

/**
 * Read the root already in `dir`, with the same verify-and-tighten as
 * `ensureVerifierRootIn`, but never create one: undefined when there is none.
 */
export function readVerifierRootIn(dir: string): string | undefined {
  const path = join(dir, VERIFIER_ROOT_FILE);
  if (!existsSync(path)) return undefined;
  restrictRoot(dir, DIR_MODE);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new VerifierRootUnavailableError(`Could not read ${path}.`, { cause: error });
  }
  restrictRoot(path, FILE_MODE);
  const existing = normalizeVerifierRoot(raw, path);
  if (existing === '') return undefined;
  assertHexRoot(existing, path);
  return existing;
}

// THE MEMO IS KEYED ON THE RESOLVED INPUTS, NOT PROCESS-WIDE.
//
// It used to be a single `cached` value checked BEFORE `env` was consulted, so
// the first caller's root won for the life of the process and every later `env`
// was silently ignored. That is the same trap this file exists to remove: a seam
// that looks injected and is not. Threading `env` through the callers without
// fixing this would have produced a seam that is honest on the first call and
// stale on every one after — a NEW instance of the same defect, harder to see
// than the original because the signature would now promise otherwise.
//
// So: an explicit override is returned DIRECTLY and never memoised. It is a pure,
// cheap function of its input, and memoising a pure function of an argument is
// exactly what created the staleness. Only the FILE path is memoised, keyed by
// directory, because that is the part that does I/O and two directories are
// genuinely two different roots.
//
// AND `env` IS REQUIRED, not defaulted to `process.env`. A default is
// the third shape of the same trap: the signature says the root is a function of
// the caller's env, and the caller that omits it silently gets the process's —
// which is exactly the disagreement (mint under one root, verify under another)
// that produces verifiers nothing can check. Required means an omission is a
// compile error, so the type checker enumerates the callers instead of a human
// grepping for them. Only genuine entry points (`cli.ts`, the compiled Node composition root,
// and the standalone runtime) name `process.env`, and each plane threads ONE env from
// there.
const byDirectory = new Map<string, string>();

/** The verifier root for `env`. Throws rather than degrading. */
export function verifierRoot(env: Env): string {
  const override = env[VERIFIER_ROOT_ENV];
  if (override !== undefined) {
    // Normalise BEFORE the emptiness test: a value that is nothing but exotic
    // whitespace is a misconfiguration to report, not a value to skip past.
    const normalized = normalizeVerifierRoot(override, VERIFIER_ROOT_ENV);
    if (normalized !== '') {
      assertHexRoot(normalized, VERIFIER_ROOT_ENV);
      return normalized;
    }
  }

  const dir = defaultVerifierRootDir(env);
  const memoised = byDirectory.get(dir);
  if (memoised !== undefined) return memoised;
  const resolved = ensureVerifierRootIn(dir);
  byDirectory.set(dir, resolved);
  return resolved;
}

/**
 * Test hook: forget memoised roots so a different directory takes effect.
 *
 * OPERATIONAL NOTE — ROTATION REQUIRES A RESTART. Nothing invalidates this memo
 * in a running process, so replacing `verifier-root.key` on a live install has
 * no effect until restart: the gateway keeps verifying against the root it read
 * first. That is deliberate under D2 (every replica must agree on one root, so a
 * root that changed underneath a running process would reject keys minted by its
 * peers), but it is not discoverable — an operator who rotates and sees nothing
 * happen has no signal. Rotating the root is a restart-the-fleet operation, and
 * and there is NO zero-downtime alternative today.
 *
 * This comment used to end "the migration is the supported way to re-key without
 * one." VERIFIED FALSE 2026-08-04 while documenting the root for operators: no
 * `migrate` verb is shipped in any language, and the MIG0–MIG5 sequence it
 * pointed at was an unimplemented plan in the since-removed `docs-staging/`. A comment promising a
 * capability that does not exist is the same defect as a comment asserting a bug
 * that no longer does — prose the suite cannot contradict, because prose is not
 * part of what runs. Rotation is documented for operators in
 * `docs/virtual-keys.md` §8 as the restart-the-fleet + re-mint operation it
 * actually is.
 */
export function resetVerifierRootForTests(): void {
  byDirectory.clear();
}

/** Verify-and-tighten, re-raised as this file's hard custody error. */
function restrictRoot(path: string, allowed: number): void {
  try {
    restrictSecretPath(path, allowed);
  } catch (error) {
    throw new VerifierRootUnavailableError(`Could not restrict permissions on ${path}.`, { cause: error });
  }
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'EEXIST';
}
