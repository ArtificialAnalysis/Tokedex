// The file and Postgres stores share this document codec. Provider
// credentials are stored separately as file-KEK envelopes.

import type { StoredEnvelope } from '@tokedex/credential-envelope';
import type { ConfigDocumentCodec, ParsedDocument } from '@tokedex/ports';
import { ProviderIdSchema } from '@tokedex/provider-configuration';
import { validateConfig } from './validate-config.js';
import { isObject, narrowConfigShape } from './parse.js';
import { GatewayError } from '@tokedex/engine';
import { parsePublicModelId } from '../compiled/public-model-id.js';
import { narrowOperatorDeclaration, publicModelIdKey } from '../compiled/operator/declarations.js';
import { isDeepStrictEqual } from 'node:util';
import {
  assertStoredAuthoringIntegrity,
  narrowCompiledGatewayAuthoring,
  validateStoredAuthoring,
} from '../compiled/authoring.js';
import {
  narrowAdminConfiguration,
  verifyAdminPublication,
} from '../compiled/admin-configuration.js';
import {
  INITIAL_STORE_GENERATION,
  isStorePublicationId,
  storeGenerationOf,
  type StoreState,
} from './store-state.js';

export function createStoreDocumentCodec(): ConfigDocumentCodec<StoreState> {
  return {
    parse(text, location): ParsedDocument<StoreState> {
      return { state: parseState(text, location), rewrite: false, notices: [] };
    },
    serialize(state) {
      // Strictly stronger than the read path: this build never PERSISTS a
      // closure it cannot compile, even though it can still read one an older
      // build sealed.
      validateConfig(state.config);
      if (state.compiledAuthoring !== undefined) validateStoredAuthoring(state.compiledAuthoring);
      if (state.adminConfiguration !== undefined) {
        if (state.compiledAuthoring === undefined) throw new GatewayError('Configuration', 'admin configuration requires a generated compiled authoring snapshot');
        verifyAdminPublication(state.adminConfiguration, state.compiledAuthoring);
      }
      return `${JSON.stringify(serialize(state), null, 2)}\n`;
    },
    assertWrite(durable, incoming) {
      assertStoreGenerationSuccessor(durable, incoming);
      assertNoCredentialVersionRegression(durable, incoming);
      assertQualificationClaimsPreserved(durable, incoming);
      if (durable?.adminConfiguration !== undefined) {
        if (incoming.adminConfiguration === undefined) {
          throw new GatewayError('Configuration', 'refusing to remove admin configuration from an initialized store');
        }
      }
    },
  };
}

/** One binding whose version a refused write would have moved backwards. */
interface VersionRegression {
  readonly name: string;
  readonly durable: number;
  /** `undefined`: the incoming state does not carry the binding's version at all. */
  readonly incoming: number | undefined;
}

/** A refused whole-state write whose candidate was not the durable successor. */
export class StoreGenerationConflictError extends GatewayError {
  constructor(expected: number | undefined, incoming: number) {
    super(
      'Conflict',
      (expected === undefined
        ? 'refusing a store write: configuration documents changed after they were read. '
        : `refusing a store write with generation ${incoming}: the durable document requires exactly generation ${expected}. `) +
        'Nothing was changed; the configuration was written concurrently, so reload the current state and recompute the mutation. ' +
        'If the other writer is another process, restart the gateway onto the durable document.',
    );
    this.name = 'StoreGenerationConflictError';
  }
}

export function assertStoreGenerationSuccessor(durable: StoreState | undefined, incoming: StoreState): void {
  // The public store codec still accepts an unmarked historical document on an
  // empty backend so an upgrade/import can be materialized exactly once. The
  // gateway's own first-write path never uses this escape hatch: it calls
  // `initialStoreState` before recording an audited intent. Any replacement of
  // a durable document must carry the publication identity below.
  if (durable === undefined && incoming.storeGeneration === undefined && incoming.storePublicationId === undefined) return;
  const durableGeneration = durable === undefined ? undefined : storeGenerationOf(durable);
  const expected = durableGeneration === undefined ? INITIAL_STORE_GENERATION : durableGeneration + 1;
  const actual = storeGenerationOf(incoming);
  if (!Number.isSafeInteger(actual) || actual < INITIAL_STORE_GENERATION) {
    throw new GatewayError('Configuration', `refusing a store write with invalid generation ${actual}`);
  }
  if (actual !== expected) {
    throw new StoreGenerationConflictError(expected, actual);
  }
  if (!isStorePublicationId(incoming.storePublicationId)) {
    throw new GatewayError('Configuration', 'refusing a store write without a valid store publication identity');
  }
  if (durable?.storePublicationId === incoming.storePublicationId) {
    throw new GatewayError('Configuration', 'refusing a store write that reuses the durable publication identity');
  }
}

/**
 * A write refused by the store's monotonic floor: the state being published
 * would move a credential binding's version BACKWARDS relative to what is
 * durable. That can only mean the state was derived from a snapshot that
 * predates a concurrent credential mutation — publishing it would revert that
 * mutation, restoring the superseded envelope under an AAD it matches again.
 *
 * SECRET-FREE by construction: binding names are env-var names and versions are
 * small integers; no credential material can reach this message. The message is
 * the caller's whole recovery, so it says what is still true (nothing changed)
 * and what to DO for both conflict shapes — same-process (recompute and retry;
 * the HTTP control plane does this automatically) and cross-process (this
 * process cannot observe the other writer's state, so restart onto it).
 */
export class CredentialVersionRegressionError extends GatewayError {
  constructor(regressions: ReadonlyArray<VersionRegression>) {
    const detail = regressions
      .map((entry) => `"${entry.name}" (version ${entry.durable} → ${entry.incoming ?? 'none'})`)
      .join(', ');
    super(
      'Conflict',
      `refusing a store write that would regress the credential version of ${detail}: the state being written ` +
        'was derived from a snapshot that another write has since superseded. Nothing was changed — re-run the ' +
        'operation so it is computed against the current state, and if the conflicting write came from another ' +
        'process (a CLI beside a running gateway, or vice versa), restart the gateway so it loads what that ' +
        'process wrote.'
    );
    this.name = 'CredentialVersionRegressionError';
  }
}

/**
 * The store's own write precondition — the monotonic floor under EVERY publish.
 *
 * For each binding the DURABLE state records a version for, the incoming state
 * must record one at least as high. ABSENT COUNTS AS A REGRESSION, deliberately
 * departing from the read side's absent-means-1 rule: the column is monotone
 * per name and never pruned — not even by deleting the binding (see
 * `StoreState.credentialVersions`) — so a name durable records but the incoming
 * state omits can only mean the incoming state predates the recording. Treating
 * absence as an implicit 1 would leave every version-1 binding open to exactly
 * the revert this floor exists to stop.
 *
 * Names only the durable side records are checked; a version can never sit
 * below 1, so a binding with no recorded version has nothing to regress.
 */
export function assertNoCredentialVersionRegression(durable: StoreState | undefined, incoming: StoreState): void {
  const recorded = durable?.credentialVersions;
  if (recorded === undefined) return;
  const regressions: VersionRegression[] = [];
  for (const [name, version] of Object.entries(recorded)) {
    const next = incoming.credentialVersions?.[name];
    if (next === undefined || next < version) regressions.push({ name, durable: version, incoming: next });
  }
  if (regressions.length > 0) throw new CredentialVersionRegressionError(regressions);
}

function parseState(text: string, path: string): StoreState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new GatewayError('Configuration', `failed to parse store "${path}": ${messageOf(err)}`);
  }
  if (!isObject(raw)) {
    throw new GatewayError('Configuration', `store "${path}" did not resolve to an object`);
  }
  const sealedKeys = narrowSealedKeys(raw['sealedKeys'], path);
  const credentialVersions = narrowCredentialVersions(raw['credentialVersions'], path);
  const qualificationClaims = narrowQualificationClaims(raw['qualificationClaims']);
  const storeGeneration = narrowStoreGeneration(raw['storeGeneration'], path);
  const storePublicationId = narrowStorePublicationId(raw['storePublicationId'], path);
  const savedAuthoring = raw['compiledAuthoring'] === undefined ? undefined : narrowCompiledGatewayAuthoring(raw['compiledAuthoring']);
  const adminConfiguration = raw['adminConfiguration'] === undefined ? undefined : narrowAdminConfiguration(raw['adminConfiguration']);
  const compiledAuthoring = savedAuthoring;
  if (compiledAuthoring !== undefined) assertStoredAuthoringIntegrity(compiledAuthoring);
  if (adminConfiguration !== undefined) {
    if (compiledAuthoring === undefined) throw new GatewayError('Configuration', 'admin configuration requires a generated compiled authoring snapshot');
    verifyAdminPublication(adminConfiguration, compiledAuthoring);
  }
  const state: StoreState = {
    config: validateConfig(narrowConfigShape(storeConfig(raw['config']), path)),
    ...(storeGeneration === INITIAL_STORE_GENERATION ? {} : { storeGeneration }),
    ...(storePublicationId === undefined ? {} : { storePublicationId }),
    ...(compiledAuthoring === undefined ? {} : { compiledAuthoring }),
    ...(adminConfiguration === undefined ? {} : { adminConfiguration }),
    ...(sealedKeys === undefined ? {} : { sealedKeys }),
    ...(credentialVersions === undefined ? {} : { credentialVersions }),
    ...(qualificationClaims === undefined ? {} : { qualificationClaims }),
  };
  // Earlier builds always wrote an empty `keys` map; any entry would be a plaintext credential.
  const keys = raw['keys'];
  if (keys !== undefined && !(isObject(keys) && Object.keys(keys).length === 0)) {
    throw new GatewayError('Configuration', 'configuration document has an unexpected field');
  }
  return state;
}

// Virtual keys are declarative-file configuration; store mode authenticates
// through the access store, so a stored `virtualKeys` field is an unknown key.
function storeConfig(value: unknown): unknown {
  if (!isObject(value)) return value;
  const { virtualKeys: _unread, ...config } = value;
  return config;
}

function narrowStoreGeneration(value: unknown, path: string): number {
  if (value === undefined) return INITIAL_STORE_GENERATION;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < INITIAL_STORE_GENERATION) {
    throw new GatewayError('Configuration', `store "${path}": storeGeneration must be a non-negative safe integer`);
  }
  return value;
}

function narrowStorePublicationId(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isStorePublicationId(value)) {
    throw new GatewayError('Configuration', `store "${path}": storePublicationId must be a UUID`);
  }
  return value;
}

/**
 * The sealed-credential map, narrowed STRUCTURALLY and no further.
 *
 * Deliberately not run through `deserializeEnvelope` here: that is the crypto
 * core's job at open time (`credential-custody.prime`), and doing it in the
 * config parser would mean a store with one corrupt envelope refuses to parse
 * at all — including for `keys list` or any other operation
 * that has no business touching credentials. What IS enforced here is that the
 * row is an object rather than a bare string, because that is the shape mistake
 * a hand-edited store or a bad migration actually makes, and letting it through
 * would surface as an opaque crypto error much later.
 */
function narrowSealedKeys(value: unknown, path: string): Readonly<Record<string, StoredEnvelope>> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new GatewayError('Configuration', `store "${path}": sealedKeys must be an object`);
  const out: Record<string, StoredEnvelope> = {};
  for (const [name, envelope] of Object.entries(value)) {
    if (!isObject(envelope)) {
      throw new GatewayError('Configuration', `store "${path}": sealedKeys entry "${name}" must be an envelope object`);
    }
    out[name] = envelope as unknown as StoredEnvelope;
  }
  return out;
}

/**
 * The authoritative credential-version column.
 *
 * Validated STRICTLY, unlike `sealedKeys`: this is the number an envelope's AAD
 * is checked against, so a malformed entry does not degrade to "opens anyway" —
 * a non-integer or a zero would silently become `NaN`/`0` in the AAD and turn
 * every credential in the install unopenable with a crypto error rather than a
 * config one. Absent is fine and means "every binding is at version 1".
 */
function narrowCredentialVersions(value: unknown, path: string): Readonly<Record<string, number>> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new GatewayError('Configuration', `store "${path}": credentialVersions must be an object`);
  const out: Record<string, number> = {};
  for (const [name, version] of Object.entries(value)) {
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new GatewayError('Configuration', `store "${path}": credentialVersions entry "${name}" must be a positive integer`);
    }
    out[name] = version;
  }
  return out;
}

function serialize(state: StoreState): Record<string, unknown> {
  // `sealedKeys` is omitted when empty rather than written as `{}`: the
  // acceptance suite hashes this file before and after a restart to prove the
  // second process RELOADED rather than re-stored, and a field that appears or
  // disappears depending on which code path last wrote it would make that
  // digest a coin flip.
  return {
    config: validateConfig(storeConfig(state.config) as StoreState['config']),
    ...(storeGenerationOf(state) === INITIAL_STORE_GENERATION ? {} : { storeGeneration: storeGenerationOf(state) }),
    ...(state.storePublicationId === undefined ? {} : { storePublicationId: state.storePublicationId }),
    ...(state.qualificationClaims === undefined || state.qualificationClaims.length === 0 ? {} : { qualificationClaims: narrowQualificationClaims(state.qualificationClaims) }),
    ...(state.compiledAuthoring === undefined ? {} : { compiledAuthoring: state.compiledAuthoring }),
    ...(state.adminConfiguration === undefined ? {} : { adminConfiguration: state.adminConfiguration }),
    ...(state.sealedKeys === undefined || Object.keys(state.sealedKeys).length === 0 ? {} : { sealedKeys: state.sealedKeys }),
    // Same omit-when-empty rule as `sealedKeys`, and for the same reason: the
    // acceptance suite hashes this file across a restart, so a field that blinks
    // in and out depending on the writing path would make that digest a coin flip.
    ...(state.credentialVersions === undefined || Object.keys(state.credentialVersions).length === 0
      ? {}
      : { credentialVersions: state.credentialVersions }),
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function narrowQualificationClaims(value: unknown): StoreState['qualificationClaims'] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new GatewayError('Configuration', 'qualification claims must be a list');
  const keys = new Set<string>();
  return value.map((raw: unknown) => {
    if (!isObject(raw) || Object.keys(raw).length !== (raw['provider'] === undefined ? 7 : 8)
      || (raw['provider'] !== undefined && !ProviderIdSchema.safeParse(raw['provider']).success)
      || typeof raw['publicModelId'] !== 'string' || !parsePublicModelId(raw['publicModelId']).success
      || !isStorePublicationId(raw['runId']) || !isStorePublicationId(raw['ownerNonce'])
      || typeof raw['revision'] !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(raw['revision'])
      || typeof raw['credentialBinding'] !== 'string' || raw['credentialBinding'].length > 160
      || typeof raw['deadline'] !== 'number' || !Number.isSafeInteger(raw['deadline']) || raw['deadline'] < 0
      || typeof raw['keyId'] !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/u.test(raw['keyId'])) {
      throw new GatewayError('Configuration', 'invalid durable qualification claim');
    }
    const key = publicModelIdKey(raw['publicModelId']);
    if (keys.has(key)) throw new GatewayError('Configuration', 'duplicate canonical qualification claim');
    keys.add(key);
    return { publicModelId: raw['publicModelId'], ...(typeof raw['provider'] === 'string' ? { provider: raw['provider'] } : {}),
      runId: raw['runId'], ownerNonce: raw['ownerNonce'], revision: raw['revision'],
      credentialBinding: raw['credentialBinding'], deadline: raw['deadline'], keyId: raw['keyId'] };
  });
}

/** Whole-document writers may not discard a claim through edit, reset or re-add. */
export function assertQualificationClaimsPreserved(before: StoreState | undefined, next: StoreState): void {
  narrowQualificationClaims(next.qualificationClaims);
  for (const claim of before?.qualificationClaims ?? []) {
    const retained = next.qualificationClaims?.find((entry) => publicModelIdKey(entry.publicModelId) === publicModelIdKey(claim.publicModelId));
    if (retained !== undefined && isDeepStrictEqual(retained, claim)) continue;
    const model = narrowOperatorDeclaration(next.adminConfiguration?.customModels?.find((entry) => {
      const parsed = narrowOperatorDeclaration(entry);
      return typeof parsed !== 'string' && parsed.publicModelId === claim.publicModelId
        && (claim.provider === undefined || parsed.provider === claim.provider) && parsed.qualification?.runId === claim.runId;
    }));
    if (retained !== undefined || typeof model === 'string' || model.qualification?.runId !== claim.runId
      || model.qualification.revision !== claim.revision || model.qualification.credentialBinding !== claim.credentialBinding
      || !['enabled', 'failed'].includes(model.qualification.status)) {
      throw new GatewayError('Configuration', 'refusing to drop or replace an unresolved qualification claim; its owner is interrupted or unknown and an operator must clear it');
    }
  }
}
