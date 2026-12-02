// Which key each pepper version is, recorded in the access store, so every
// replica that shares the store is held to the same pepper.
//
// A replica loads or creates its own pepper (`password-pepper.ts`), and a
// password hash records only the version it was made under. Two replicas
// with different version-1 peppers cannot tell from a hash which of them is
// wrong: a password set on one is a wrong password on the other, and its
// failures count in the shared sign-in throttle. So the store keeps a check
// value per version, HMAC-SHA-256(key, a fixed label), as an ephemeral record
// that never expires. It names the key without disclosing it: a 256-bit key is
// no easier to guess for having it.
//
// At boot, for each version this replica holds, the store's check value is:
// - absent: this replica's is recorded, and a replica booting beside it reads
//   the one that won;
// - the same: nothing to do;
// - different, once the store holds any password, or the value is pinned
//   (below): the boot is refused. Under that version every password would be
//   wrong here; under another, the replicas that made them hold the recorded
//   key and would lose it;
// - different otherwise: this replica's replaces it, so a pepper changed
//   before anyone set a password (a lost file, a variable set later) is not
//   held to the first one for ever.
// Every version is judged before anything is written, and the writes are the
// boot's last step (`commit`, which the control plane runs once nothing else
// can refuse the boot), so a refused boot leaves the check values as it found
// them.
//
// A replacement can take the pepper from a replica that is still serving
// with the old key. So the check is made again, one read per version, before
// every hash and every verify, and before a password attempt is admitted to
// the throttle: a replica whose key the store no longer binds answers 503
// rather than call a right password wrong, hash a new one the others cannot
// verify, or count an attempt against anyone, until it is given the pepper
// they use.
//
// Before every hash the check value is also PINNED (`pin`): marked, by a
// compare-and-set, as the one a password is made under. A pinned value is
// never replaced, nor put back by a refused boot, so the key a password is
// hashed under stays the one the store binds whatever boots meanwhile: a
// replacement that lands first leaves the hashing replica unbound (503,
// nothing hashed), and a boot that comes after is refused. Pinned before the
// hash rather than after the commit, it holds while a password is in flight,
// so no two replicas ever hash under one version with different keys; and it
// holds after a password set that never commits, so a pepper changed after
// that goes under a new version, as one lost for good does.
//
// A version this replica does not hold is not judged: it may be a rotation
// that has reached some replicas only, or a pepper lost for good and replaced
// by a higher version. Passwords hashed under one are warned about at boot,
// since this replica cannot verify them.

import { createHmac } from 'node:crypto';
import { GatewayError } from '@tokedex/engine';
import type { AccessStore, EphemeralDraft, EphemeralRecord, EphemeralStore } from '@tokedex/ports';
import { AccessApiError, describeError, isRecord, iso } from '../contract/index.js';
import { PASSWORD_PEPPER_ENV, type PepperRing } from './password-pepper.js';
import type { PasswordHasher } from './passwords.js';
import { IDENTITY_KINDS, IDENTITY_NAMESPACE } from './records.js';

/** One record per pepper version, its id the version. */
export const PEPPER_CHECK_KIND = 'pepper_check';
const CHECK_LABEL = 'tokedex password pepper check';
/** The check value never expires: losing it lets the next replica to boot, or to check or hash a password, record its own. */
const NEVER = '9999-12-31T23:59:59.999Z';
const PAGE = 500;

/** The check value a pepper key is recorded as. */
export function pepperCheck(key: Buffer): string {
  return createHmac('sha256', key).update(CHECK_LABEL, 'utf8').digest('base64url');
}

/** How many stored passwords are hashed under each pepper version, read page by page. */
export async function storedPepperVersions(store: AccessStore): Promise<ReadonlyMap<number, number>> {
  const versions = new Map<number, number>();
  let afterId: string | undefined;
  for (;;) {
    const page = await store.listEntities(IDENTITY_NAMESPACE, IDENTITY_KINDS.credential, { limit: PAGE, ...(afterId === undefined ? {} : { afterId }) });
    for (const entity of page) {
      const password = entity.body['password'];
      if (entity.deletedAt !== null || !isRecord(password)) continue;
      const version = password['pepperVersion'];
      if (typeof version === 'number' && Number.isSafeInteger(version) && version > 0) versions.set(version, (versions.get(version) ?? 0) + 1);
    }
    if (page.length < PAGE) return versions;
    afterId = page[page.length - 1]!.id;
  }
}

export interface PepperBinding {
  /**
   * Record this replica's check values, or refuse the boot when one became
   * different, or was pinned, since it was judged. The boot's last step: a
   * boot refused for any reason leaves the check values as it found them.
   */
  commit(): Promise<void>;
  /** Refuses with 503 `pepper_mismatch` while the store binds a version this replica holds to another key. */
  assertBound(): Promise<void>;
  /**
   * `assertBound`, pinning each version's check value, before a password is
   * hashed: from then on no boot replaces the key it is made under.
   */
  pin(): Promise<void>;
}

export interface PepperBindingOptions {
  readonly store: AccessStore;
  readonly ring: PepperRing;
  /** Stored passwords per pepper version (`storedPepperVersions`), as this boot counted them. */
  readonly stored: ReadonlyMap<number, number>;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

/** What `claim` did to one version's check value. */
interface Claim {
  /** Whether the store now binds this replica's key. */
  readonly bound: boolean;
  /** Set when this call recorded it: the record it replaced, or null where there was none. */
  readonly replaced?: EphemeralRecord | null;
}

/** Whether a password has been hashed under this check value, or is being: it is never replaced. */
function isPinned(record: EphemeralRecord): boolean {
  return record.body['pinned'] === true;
}

function passwordsUnder(count: number): string {
  return count === 1 ? '1 stored password is' : `${count} stored passwords are`;
}

function total(stored: ReadonlyMap<number, number>): number {
  let count = 0;
  for (const under of stored.values()) count += under;
  return count;
}

/**
 * The boot refusal for a version the store binds to another key while it
 * holds passwords, or while that key is pinned by a password being set.
 */
function mismatch(version: number, ring: PepperRing, stored: ReadonlyMap<number, number>): GatewayError {
  const hashed = stored.get(version) ?? 0;
  const others = [...stored.keys()].filter((other) => other !== version).sort((a, b) => a - b);
  const next = `${Math.max(...stored.keys(), ...ring.versions) + 1}:<64 hex characters> (openssl rand -hex 32)`;
  const differs = `The access store binds password pepper version ${version} to a different key than this replica's (${ring.source})`;
  const same = `Give this replica the pepper the other replicas use: the same ${PASSWORD_PEPPER_ENV}, or the auth directory (TOKEDEX_VERIFIER_ROOT_DIR) they share.`;
  if (hashed > 0) {
    return new GatewayError(
      'Configuration',
      `${differs}, and ${passwordsUnder(hashed)} hashed under it: every one of them would be a wrong password here. ${same} ` +
        `If the pepper those passwords were made with is lost for good, replace version ${version} with a new version above every one in use, ${next}: those passwords then stop working, and each person needs a reset link from the master key's session.`,
    );
  }
  const why = others.length > 0
    ? `No password is hashed under it, but ${passwordsUnder(total(stored))} hashed under ${others.length === 1 ? 'version' : 'versions'} ${others.join(', ')}, and a version's key is replaced only while the store holds no password: the replicas holding the recorded one would stop checking passwords.`
    : 'No password is stored yet, but a replica has started to set one under the recorded key, and from then on a version\'s key is not replaced.';
  return new GatewayError('Configuration', `${differs}. ${why} ${same} A new pepper goes under a new version above every one in use, ${next}.`);
}

function checkDraft(version: number, check: string, pinned: boolean): EphemeralDraft {
  return { namespace: IDENTITY_NAMESPACE, kind: PEPPER_CHECK_KIND, id: String(version), parentId: null, body: pinned ? { check, pinned: true } : { check }, expiresAt: NEVER };
}

/**
 * Make the store's check value for `version` this replica's: record it when
 * there is none, pin it when `pin` is set, and replace a different one only
 * while it is unpinned and `replace` allows.
 */
async function claim(ephemeral: EphemeralStore, version: number, check: string, at: string, options: { readonly pin?: boolean; readonly replace?: () => boolean } = {}): Promise<Claim> {
  const id = String(version);
  const pin = options.pin === true;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await ephemeral.get(IDENTITY_NAMESPACE, PEPPER_CHECK_KIND, id, at);
    if (current?.body['check'] === check) {
      if (!pin || isPinned(current)) return { bound: true };
      if (await ephemeral.compareAndSet(IDENTITY_NAMESPACE, PEPPER_CHECK_KIND, id, current.version, checkDraft(version, check, true))) return { bound: true };
      continue;
    }
    if (current !== undefined && (isPinned(current) || options.replace?.() !== true)) return { bound: false };
    const draft = checkDraft(version, check, pin);
    const written = current === undefined
      ? (await ephemeral.putIfAbsent(draft)) !== undefined
      : await ephemeral.compareAndSet(IDENTITY_NAMESPACE, PEPPER_CHECK_KIND, id, current.version, draft);
    if (written) return { bound: true, replaced: current ?? null };
    // Another replica wrote it first: judge what it wrote.
  }
  throw new Error(`the check value of password pepper version ${version} could not be recorded: it kept changing under this replica`);
}

/**
 * Put back what `claim` replaced, while the store still holds `check` there,
 * unpinned: once a password is made under it, it stays.
 */
async function restore(ephemeral: EphemeralStore, version: number, check: string, replaced: EphemeralRecord | null, at: string): Promise<void> {
  const id = String(version);
  const current = await ephemeral.get(IDENTITY_NAMESPACE, PEPPER_CHECK_KIND, id, at);
  if (current?.body['check'] !== check || isPinned(current)) return;
  let previous: EphemeralDraft | null = null;
  if (replaced !== null) {
    const { version: _version, ...draft } = replaced;
    previous = draft;
  }
  await ephemeral.compareAndSet(IDENTITY_NAMESPACE, PEPPER_CHECK_KIND, id, current.version, previous);
}

/**
 * Judge every version of this replica's pepper against the store's check
 * values, refusing the boot on a mismatch (see the header). Nothing is
 * written until `commit`.
 */
export async function bindPepper(options: PepperBindingOptions): Promise<PepperBinding> {
  const { store, ring, stored, now, warn } = options;
  const { ephemeral } = store;
  const checks = new Map(ring.versions.map((version) => [version, pepperCheck(ring.key(version)!)] as const));
  const passwords = total(stored);
  const bootAt = iso(now());
  for (const [version, check] of checks) {
    const current = await ephemeral.get(IDENTITY_NAMESPACE, PEPPER_CHECK_KIND, String(version), bootAt);
    if (current !== undefined && current.body['check'] !== check && (passwords > 0 || isPinned(current))) throw mismatch(version, ring, stored);
  }
  for (const [version, count] of stored) {
    if (checks.has(version)) continue;
    warn(`[tokedex] ${passwordsUnder(count)} hashed under password pepper version ${version}, which this replica's pepper (${ring.source}) does not hold, so those people cannot sign in by password here. If a pepper rotation is being rolled out, give this replica version ${version} too; if that pepper is lost for good, each of them needs a reset link.`);
  }

  let stale = false;
  /** Refuses unless the store binds every version to this replica's key, pinning each when `pin` is set. */
  async function bound(pin: boolean): Promise<void> {
    const at = iso(now());
    const lost: number[] = [];
    for (const [version, check] of checks) {
      if (!(await claim(ephemeral, version, check, at, { pin })).bound) lost.push(version);
    }
    if (lost.length === 0) {
      stale = false;
      return;
    }
    if (!stale) {
      warn(`[tokedex] the access store now binds password pepper version ${lost.join(', ')} to a different key than this replica's (${ring.source}): another replica replaced it before any password was stored. This replica refuses to check or set passwords until it is given the pepper the others use, the same ${PASSWORD_PEPPER_ENV} or auth directory.`);
    }
    stale = true;
    throw new AccessApiError('pepper_mismatch', 'passwords cannot be checked on this replica: its password pepper differs from the other replicas\'; its operator needs to correct that');
  }

  return {
    async commit() {
      const at = iso(now());
      const written: (readonly [number, EphemeralRecord | null])[] = [];
      try {
        for (const [version, check] of checks) {
          // Judged again: another replica may have recorded, or pinned, its own since.
          const claimed = await claim(ephemeral, version, check, at, { replace: () => passwords === 0 });
          // Refused on a pin, a password may have been stored since the boot
          // counted none: counted again, for the message.
          if (!claimed.bound) throw mismatch(version, ring, passwords > 0 ? stored : await storedPepperVersions(store));
          if (claimed.replaced !== undefined) written.push([version, claimed.replaced]);
        }
      } catch (error) {
        for (const [version, previous] of written.reverse()) {
          await restore(ephemeral, version, checks.get(version)!, previous, at)
            .catch((undo: unknown) => warn(`[tokedex] the check value of password pepper version ${version} could not be put back after this boot was refused: ${describeError(undo)}`));
        }
        throw error;
      }
      const replaced = written.filter(([, previous]) => previous !== null).map(([version]) => version);
      if (replaced.length > 0) {
        warn(`[tokedex] the access store bound password pepper version ${replaced.join(', ')} to a different key, but it holds no password yet, so this replica's (${ring.source}) replaces it. A replica still serving with the other key now refuses to check or set passwords until it is given this one: give every replica the same ${PASSWORD_PEPPER_ENV}, or one auth directory.`);
      }
    },

    assertBound: () => bound(false),
    pin: () => bound(true),
  };
}

/** `hasher`, checking the binding before every verify and pinning it before every hash. */
export function boundHasher(hasher: PasswordHasher, binding: PepperBinding): PasswordHasher {
  return {
    params: hasher.params,
    pepperVersion: hasher.pepperVersion,
    async hash(password, options) {
      await binding.pin();
      return hasher.hash(password, options);
    },
    async verify(password, phc, options) {
      await binding.assertBound();
      return hasher.verify(password, phc, options);
    },
    needsRehash: (phc) => hasher.needsRehash(phc),
  };
}
