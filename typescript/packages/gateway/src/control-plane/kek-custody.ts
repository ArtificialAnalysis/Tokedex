// WHICH KEK CUSTODY TIER THIS INSTALL IS ON — resolved explicitly, printed at
// startup, and a hard error when it is configured wrong.
//
// WHY THIS LIVES IN THE CONTROL PLANE, AND ONLY HERE. Per the credential
// architecture: the data plane asks, the
// control plane decrypts, and the KEK never leaves the control plane. If one
// component held both the ciphertext and the key that opens it, encryption at
// rest would buy nothing against that component's compromise. So nothing under
// `src/egress/`, `src/ingress/` or `src/router/` may import this module — the
// tier is not a data-plane concern and the data plane never sees the KEK.
//
// THE LADDER, in the order an install grows through it:
//
//   file        DEFAULT, zero config. 32 random bytes in a `0600` file. Defends
//               a stolen DB / leaked backup / snapshot / logs. Does NOT defend
//               an attacker who can read the filesystem as this user.
//   passphrase  argon2id at boot — the key is never on disk, so a stolen disk is
//               useless. NOT BUILT: needs a product ruling (a startup prompt is a
//               real operational cost) before it can be implemented.
//   keychain    macOS Keychain / libsecret / DPAPI. NOT BUILT.
//   kms         AWS KMS via `@tokedex/credential-envelope-aws`. The key never
//               leaves the HSM and every unwrap is audited.
//
// THE HOUSE RULE, RESTATED BECAUSE THIS IS WHERE IT WOULD BE BROKEN: NEVER A
// SILENT DEGRADE. A tier that is named but unavailable is a startup failure, not
// a quiet fall back to `file`. The failure mode being prevented is specific and
// nasty: a deployment that believes it is on KMS while writing envelopes under a
// local key (or vice versa) looks completely healthy right up until the day
// somebody needs the other key. `KMS_MODE=aws` without a key id has hard-errored
// in the BYOK spike since the AWS adapter landed for exactly this reason, and
// every arm below matches it.

import { dirname, join } from 'node:path';
import { FileKeyWrapper, KEK_FILE_NAME } from '@tokedex/credential-envelope-file';
import { AwsKmsKeyWrapper } from '@tokedex/credential-envelope-aws';
import type { KeyWrapper } from '@tokedex/credential-envelope';
import { defaultStorePath } from '../config/store-path.js';

/** The environment seam. Threaded explicitly so injection is real, not apparent. */
export type Env = Readonly<Record<string, string | undefined>>;

export const KEK_CUSTODY_ENV = 'TOKEDEX_KEK_CUSTODY';
export const KEK_DIR_ENV = 'TOKEDEX_KEK_DIR';
export const KEK_KMS_KEY_ID_ENV = 'TOKEDEX_KEK_KMS_KEY_ID';
export const KEK_KMS_REGION_ENV = 'TOKEDEX_KEK_KMS_REGION';
export const KEK_KMS_ENDPOINT_ENV = 'TOKEDEX_KEK_KMS_ENDPOINT';
/** OUR rotation generation, not AWS's internal key rotation. See the AWS adapter. */
export const KEK_KMS_VERSION_ENV = 'TOKEDEX_KEK_KMS_VERSION';

export const KEK_CUSTODY_TIERS = ['file', 'passphrase', 'keychain', 'kms'] as const;
export type KekCustodyTier = (typeof KEK_CUSTODY_TIERS)[number];

export const DEFAULT_KEK_CUSTODY_TIER: KekCustodyTier = 'file';

/**
 * Misconfiguration. ALWAYS fatal — see the header. Never caught to substitute a
 * working tier; the only correct response is to fix the configuration.
 */
export class KekCustodyConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(
      `${message} BYOK key custody is refusing to start rather than quietly using a different ` +
        `tier than the one configured — an install that believes it is on one key and is writing ` +
        `envelopes under another looks healthy until the day the other key is needed. ` +
        `Set ${KEK_CUSTODY_ENV} to one of: ${KEK_CUSTODY_TIERS.join(', ')}.`,
      options
    );
    this.name = 'KekCustodyConfigError';
  }
}

export interface KekCustodyResolution {
  readonly tier: KekCustodyTier;
  /** Where the tier came from, so the startup line can say "(default)" honestly. */
  readonly source: 'default' | 'env';
  /** Non-secret pointer to custody — a file path or a key ARN. Safe to print. */
  readonly location: string;
  /** One line each, per the task: no tier is described without its limits. */
  readonly defends: string;
  readonly doesNotDefend: string;
}

/**
 * Resolve the tier WITHOUT touching the filesystem or the network.
 *
 * Pure on purpose: startup can print and validate the tier before any key
 * material is created, and a misconfiguration is reported as configuration
 * rather than as an I/O failure three layers down. Establishing the key itself
 * is `createKekKeyWrapper`, which runs on first BYOK use — an install that never
 * stores a provider key never has a KEK file created for it.
 */
export function resolveKekCustody(env: Env): KekCustodyResolution {
  const tier = tierFrom(env);
  switch (tier.tier) {
    case 'file':
      return {
        tier: 'file',
        source: tier.source,
        location: kekFilePath(env),
        defends: 'a stolen database, a leaked backup or volume snapshot, credentials pasted into an issue or captured in logs',
        doesNotDefend: 'an attacker who can already read the filesystem as this user — the key file sits beside the database it opens',
      };
    case 'kms':
      return {
        tier: 'kms',
        source: tier.source,
        location: requiredKmsKeyId(env),
        defends: 'everything the file tier does, plus a filesystem-level compromise: the KEK never leaves the HSM and every unwrap is audited',
        doesNotDefend: 'an attacker holding IAM credentials that are allowed to call Decrypt for this key',
      };
    case 'passphrase':
    case 'keychain':
      // NOT a degrade to `file`. An operator who asked for a key that is not on
      // disk must not be given one that is, silently.
      throw new KekCustodyConfigError(
        `${KEK_CUSTODY_ENV}=${tier.tier} is not implemented yet, and will NOT fall back to "${DEFAULT_KEK_CUSTODY_TIER}".`
      );
  }
}

/**
 * Build the wrapper for the resolved tier. Does I/O — creates or reads the KEK
 * file — so callers invoke it when BYOK is actually used, not at boot.
 */
export function createKekKeyWrapper(env: Env): KeyWrapper {
  const resolution = resolveKekCustody(env);
  if (resolution.tier === 'file') {
    return new FileKeyWrapper({ dir: kekDir(env) });
  }
  // `resolveKekCustody` has already thrown for every tier but `file` and `kms`.
  return new AwsKmsKeyWrapper({
    region: nonEmpty(env[KEK_KMS_REGION_ENV]) ?? 'us-east-1',
    kekId: resolution.location,
    kekVersion: kmsKekVersion(env),
    credentials: requiredAwsCredentials(env),
    ...(nonEmpty(env[KEK_KMS_ENDPOINT_ENV]) === undefined ? {} : { endpoint: env[KEK_KMS_ENDPOINT_ENV] as string }),
  });
}

/** `<configDir>/auth/`, beside the verifier root and the store it protects. */
export function kekDir(env: Env): string {
  return nonEmpty(env[KEK_DIR_ENV]) ?? join(dirname(defaultStorePath()), 'auth');
}

export function kekFilePath(env: Env): string {
  return join(kekDir(env), KEK_FILE_NAME);
}

function tierFrom(env: Env): { readonly tier: KekCustodyTier; readonly source: 'default' | 'env' } {
  const raw = env[KEK_CUSTODY_ENV];
  // An UNSET or EMPTY variable is "not configured", not a misconfiguration: an
  // empty value is almost always an unexpanded `${VAR}` in a compose file, and
  // failing there would break installs that never asked for BYOK at all. A
  // NON-EMPTY value that is not a tier is always a mistake, and always fatal.
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { tier: DEFAULT_KEK_CUSTODY_TIER, source: 'default' };
  const normalized = trimmed.toLowerCase();
  const match = KEK_CUSTODY_TIERS.find((tier) => tier === normalized);
  if (match === undefined) {
    throw new KekCustodyConfigError(`${KEK_CUSTODY_ENV}=${JSON.stringify(trimmed)} is not a known custody tier.`);
  }
  return { tier: match, source: 'env' };
}

function requiredKmsKeyId(env: Env): string {
  const keyId = nonEmpty(env[KEK_KMS_KEY_ID_ENV]);
  if (keyId === undefined) {
    // The same shape as the spike's `KMS_MODE=aws requires KMS_KEY_ID`, and for
    // the same reason: a deployment that thinks it is on KMS and is not would
    // store envelopes nobody can decrypt, and would look fine doing it.
    throw new KekCustodyConfigError(`${KEK_CUSTODY_ENV}=kms requires ${KEK_KMS_KEY_ID_ENV} (prefer a full key ARN, never an alias).`);
  }
  return keyId;
}

function kmsKekVersion(env: Env): number {
  const raw = nonEmpty(env[KEK_KMS_VERSION_ENV]);
  if (raw === undefined) return 1;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new KekCustodyConfigError(`${KEK_KMS_VERSION_ENV}=${JSON.stringify(raw)} is not a positive integer.`);
  }
  return parsed;
}

/**
 * The ambient AWS names KMS custody reads: the access key id, the secret and an
 * optional session token. Provider serving never reads these (Bedrock has its own).
 */
export const KMS_AWS_CREDENTIAL_ENV = Object.freeze(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'] as const);

function requiredAwsCredentials(env: Env): { accessKeyId: string; secretAccessKey: string; sessionToken?: string } {
  const [accessKeyIdName, secretAccessKeyName, sessionTokenName] = KMS_AWS_CREDENTIAL_ENV;
  const accessKeyId = nonEmpty(env[accessKeyIdName]);
  const secretAccessKey = nonEmpty(env[secretAccessKeyName]);
  if (accessKeyId === undefined || secretAccessKey === undefined) {
    // Refused here rather than at the first SigV4 call: an unsigned request
    // surfaces as an opaque 403 during a credential write, which reads like a
    // permissions problem in the KMS policy instead of a missing env var.
    throw new KekCustodyConfigError(`${KEK_CUSTODY_ENV}=kms requires AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.`);
  }
  const sessionToken = nonEmpty(env[sessionTokenName]);
  return { accessKeyId, secretAccessKey, ...(sessionToken === undefined ? {} : { sessionToken }) };
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}
