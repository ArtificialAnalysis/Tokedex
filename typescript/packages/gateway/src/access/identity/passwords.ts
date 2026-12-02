// Password hashing: scrypt at 64 MiB per hash, peppered, in PHC form.
//
//   input = HMAC-SHA-256(pepper[v], utf8(NFKC(password)))
//   hash  = scrypt(input, salt16, 32, N = 2^ln, r, p)
//   PHC   = $scrypt$v=<pepper version>$ln=16,r=8,p=2$<salt b64u>$<hash b64u>
//
// Pepper first, so a copy of the store cannot be attacked without the pepper
// file too; NFKC first, so a password typed on another keyboard is the same
// password. `ln=16, r=8` is 64 MiB of memory per hash, the OWASP equivalent.
//
// At most two hashes run at once. Waiting is in two lanes of at most 64 each:
// `known` (a known device, a person's own session, a password being set with
// a single-use link) is served first, and `unknown` (any other sign-in) after
// it, so strangers' guesses never keep the people who belong out. Beyond a
// lane's queue the answer is 503 `busy`, never an unbounded queue a flood
// could grow. The throttle runs BEFORE any of this, so a guessed password
// costs the guesser a delay first, and caps what one address has in flight.
//
// An unknown user, one without a password, or a disabled one still pays one
// hash against a dummy, so the timing never says which it was. That dummy
// work is bounded apart from the real lanes: one dummy hash at a time, and
// while it runs another such attempt waits as long as a hash has been taking
// instead of queueing. A flood of made-up addresses costs one hash of memory
// and CPU at a time, and takes no place from anyone with a password.
//
// The parser refuses anything weaker than `ln=16` unless the hasher was built
// for tests, so a stored hash can never talk the gateway down to cheap work.

import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { AccessApiError } from '../contract/index.js';
import type { PepperRing } from './password-pepper.js';

export interface ScryptParams {
  readonly ln: number;
  readonly r: number;
  readonly p: number;
}

export const PASSWORD_SCRYPT_PARAMS: ScryptParams = { ln: 16, r: 8, p: 2 };

/** Scrypt's working memory is 128 · N · r bytes; the ceiling leaves headroom above 64 MiB. */
const MAX_MEMORY = 96 * 1024 * 1024;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
export const MAX_CONCURRENT_HASHES = 2;
export const MAX_QUEUED_HASHES = 64;

export interface ParsedPhc {
  readonly pepperVersion: number;
  readonly params: ScryptParams;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

const PHC_PATTERN = /^\$scrypt\$v=(\d{1,4})\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9_-]{16,64})\$([A-Za-z0-9_-]{32,128})$/;

export function parsePhc(phc: string, minLn: number): ParsedPhc | undefined {
  const match = PHC_PATTERN.exec(phc);
  if (match === null) return undefined;
  const [, version, ln, r, p, salt, hash] = match;
  const params = { ln: Number(ln), r: Number(r), p: Number(p) };
  if (params.ln < minLn || params.ln > 20 || params.r < 1 || params.r > 32 || params.p < 1 || params.p > 16) return undefined;
  return { pepperVersion: Number(version), params, salt: Buffer.from(salt!, 'base64url'), hash: Buffer.from(hash!, 'base64url') };
}

export function formatPhc(parsed: ParsedPhc): string {
  const { ln, r, p } = parsed.params;
  return `$scrypt$v=${parsed.pepperVersion}$ln=${ln},r=${r},p=${p}$${parsed.salt.toString('base64url')}$${parsed.hash.toString('base64url')}`;
}

/** Whose hash it is: someone who belongs (served first), or anyone else. */
export type HashLane = 'known' | 'unknown';

export interface PasswordHasher {
  readonly params: ScryptParams;
  /** The pepper version new hashes are made under. */
  readonly pepperVersion: number;
  /** A password being set: by its owner, or with a single-use link; `known` unless said otherwise. */
  hash(password: string, options?: { readonly lane?: HashLane }): Promise<{ readonly phc: string; readonly pepperVersion: number }>;
  /** `phc: null` verifies against a dummy, so an absent password costs what a wrong one does; `unknown` unless said otherwise. */
  verify(password: string, phc: string | null, options?: { readonly lane?: HashLane }): Promise<boolean>;
  /** A weaker hash or an older pepper, upgraded at the next successful sign-in. */
  needsRehash(phc: string): boolean;
}

export interface PasswordHasherOptions {
  readonly pepper: PepperRing;
  /** Tests pass a cheap `ln`; nothing else may. */
  readonly params?: ScryptParams;
  readonly forTests?: boolean;
  readonly maxConcurrent?: number;
  readonly maxQueued?: number;
  /** Test seam: how a dummy attempt waits while the dummy hash is busy. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** What a hash is assumed to take before one has been timed: the order of `ln=16` on a server core. */
const FIRST_HASH_ESTIMATE_MS = 150;

function derive(input: Buffer, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(input, salt, HASH_BYTES, { N: 2 ** params.ln, r: params.r, p: params.p, maxmem: MAX_MEMORY }, (error, key) => (error === null ? resolve(key) : reject(error)));
  });
}

export function createPasswordHasher(options: PasswordHasherOptions): PasswordHasher {
  const params = options.params ?? PASSWORD_SCRYPT_PARAMS;
  const minLn = options.forTests === true ? 1 : PASSWORD_SCRYPT_PARAMS.ln;
  if (params.ln < minLn) throw new Error(`scrypt ln=${params.ln} is below the floor of ${PASSWORD_SCRYPT_PARAMS.ln}`);
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_HASHES;
  const maxQueued = options.maxQueued ?? MAX_QUEUED_HASHES;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pepper = options.pepper;
  let running = 0;
  const waiting: Record<HashLane, (() => void)[]> = { known: [], unknown: [] };
  let dummyRunning = false;
  let typicalMs = FIRST_HASH_ESTIMATE_MS;
  // A fixed dummy under the same parameters: verifying against it costs a real hash.
  const dummy = parsePhc(formatPhc({ pepperVersion: pepper.current, params, salt: Buffer.alloc(SALT_BYTES, 7), hash: Buffer.alloc(HASH_BYTES, 7) }), minLn) as ParsedPhc;

  /** A hash, timed, so a dummy attempt that cannot run one waits about as long. */
  async function timed(input: Buffer, salt: Buffer, cost: ScryptParams): Promise<Buffer> {
    const started = performance.now();
    const derived = await derive(input, salt, cost);
    typicalMs = 0.8 * typicalMs + 0.2 * (performance.now() - started);
    return derived;
  }

  /** Run `work` in one of the running slots; a freed slot is handed to the known lane first. */
  async function slot<T>(lane: HashLane, work: () => Promise<T>): Promise<T> {
    if (running < maxConcurrent) {
      running += 1;
    } else {
      const queue = waiting[lane];
      if (queue.length >= maxQueued) throw new AccessApiError('busy', 'password checks are saturated; try again in a moment');
      // Woken with a slot already counted as running: it is handed over, never raced for.
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    try {
      return await work();
    } finally {
      const next = waiting.known.shift() ?? waiting.unknown.shift();
      if (next === undefined) running -= 1;
      else next();
    }
  }

  /** The work an attempt without a usable hash pays, outside the real lanes. */
  async function dummyWork(password: string): Promise<void> {
    if (dummyRunning) {
      await sleep(typicalMs);
      return;
    }
    dummyRunning = true;
    try {
      await timed(peppered(password, pepper.current), dummy.salt, dummy.params);
    } finally {
      dummyRunning = false;
    }
  }

  function peppered(password: string, version: number): Buffer {
    const key = pepper.key(version);
    if (key === undefined) throw new Error(`password pepper version ${version} is not configured`);
    return createHmac('sha256', key).update(password.normalize('NFKC'), 'utf8').digest();
  }

  return {
    params,
    pepperVersion: pepper.current,
    async hash(password, hashOptions = {}) {
      const salt = randomBytes(SALT_BYTES);
      const hash = await slot(hashOptions.lane ?? 'known', () => timed(peppered(password, pepper.current), salt, params));
      return { phc: formatPhc({ pepperVersion: pepper.current, params, salt, hash }), pepperVersion: pepper.current };
    },
    async verify(password, phc, verifyOptions = {}) {
      const stored = phc === null ? undefined : parsePhc(phc, minLn);
      if (stored === undefined || pepper.key(stored.pepperVersion) === undefined) {
        await dummyWork(password);
        return false;
      }
      const derived = await slot(verifyOptions.lane ?? 'unknown', () => timed(peppered(password, stored.pepperVersion), stored.salt, stored.params));
      return derived.length === stored.hash.length && timingSafeEqual(derived, stored.hash);
    },
    needsRehash(phc) {
      const stored = parsePhc(phc, minLn);
      if (stored === undefined) return true;
      return stored.pepperVersion !== pepper.current || stored.params.ln !== params.ln || stored.params.r !== params.r || stored.params.p !== params.p;
    },
  };
}
