// Access key records and the one choke point every key write passes through.
//
// `assertKeyWrite` is the access-store analogue of the config codec's
// `assertWrite`: the service runs it on every candidate record before
// persisting, including records the workspaces `validateKeyWrite` adjusted, so
// no route, plan or sweep can produce a key that breaks an invariant. The
// transition table is data, so the table-driven test and the routes read the
// same cells.

import type { AccessJson } from '@tokedex/ports';
import type { GrantStatement, KeyOwner, KeyOwnerKind, KeyStatus, KeyType } from '../../auth/access-types.js';
import { WORKSPACES_NAMESPACE } from './entities.js';
import { AccessApiError, type ControlErrorCode } from './errors.js';
import { MAX_ALLOWED_MODELS, MAX_TAGS, TAG_PATTERN, TEXT_CONTROL_CHARACTERS, displayNameOf, isDistinct, isIntegerIn, isModelId, isTagList, isUpstreamProviderId } from './fields.js';
import { invalid } from './http.js';
import { isContainerId, isEntityId, isKeyId } from './ids.js';
import { PERSONAL_TOKEN_MAX_LIFETIME_MS } from './identity.js';
import { allows, isGrantSubset, parseGrantStatements, type AuthzResource } from './permissions.js';
import type { AuditActorKind, ControlPrincipal } from './principals.js';

export type { KeyOwner, KeyOwnerKind, KeyStatus, KeyType };

/** Stored status plus the two derived states a caller can observe. */
export type KeyEffectiveStatus = KeyStatus | 'expired' | 'awaiting_pickup';

export const REVOKE_REASONS = ['operator', 'compromised', 'owner_offboarded', 'policy'] as const;

export type RevokeReason = (typeof REVOKE_REASONS)[number];

export interface ActorRef {
  readonly kind: AuditActorKind;
  readonly id: string | null;
}

export type SecretFormat = 'v2' | 'v1';

export interface KeySecret {
  /** 0.., strictly increasing, never reused. */
  readonly generation: number;
  /** `v1` only for a secret carried over from a legacy `tokedex_vk_` key. */
  readonly format: SecretFormat;
  /** `hmac1:v1:<hex>`; null once retired or revoked, and never restored. */
  readonly verifier: string | null;
  readonly createdAt: number;
  /** Grace end of a superseded generation. */
  readonly notAfter: number | null;
  readonly retiredAt: number | null;
}

export interface KeyLimits {
  readonly rpm: number | null;
}

/**
 * Who has seen the key's current secret. The service stamps it from the
 * principal each new secret is revealed to (create, rotate, transfer, pickup)
 * and `assertKeyWrite` holds it to that principal, so a caller can never name
 * someone else as the holder. Offboarding lists a user's held keys from it,
 * and disabling a user suspends the management keys it names them on.
 */
export interface KeyHolder {
  /**
   * The person the secret was revealed to: the signed-in user, or whoever
   * held the management key it was revealed through at the time. Null when
   * no person did: the master key, or a management key nobody held.
   */
  readonly userId: string | null;
  /** The management key or personal access token the secret was revealed through, if any. */
  readonly viaKeyId: string | null;
  /** An operator note ("CI vault"); display only, never authority. */
  readonly label: string | null;
}

/** Epoch milliseconds throughout; the port and the API carry ISO-8601 UTC. */
export interface AccessKeyRecord {
  readonly keyId: string;
  readonly type: KeyType;
  readonly name: string;
  readonly description: string | null;
  readonly status: KeyStatus;
  readonly owner: KeyOwner;
  readonly createdAt: number;
  readonly createdBy: ActorRef;
  readonly updatedAt: number;
  /** null = never, chosen explicitly. */
  readonly expiresAt: number | null;
  readonly disabledAt: number | null;
  readonly revokedAt: number | null;
  readonly revokedReason: RevokeReason | null;
  /** Inference keys only. null = every model, chosen explicitly; never empty. */
  readonly allowedModels: readonly string[] | null;
  /** Inference keys only. null adds no provider restriction. */
  readonly allowedProviders: readonly string[] | null;
  /** Management keys only. */
  readonly grants: readonly GrantStatement[] | null;
  /** Management keys only; display, never re-expanded. */
  readonly preset: string | null;
  readonly limits: KeyLimits;
  readonly tags: readonly string[];
  /** Keyed by namespace (`workspaces`). */
  readonly extensions: Readonly<Record<string, AccessJson>>;
  readonly secrets: readonly KeySecret[];
  /** Null until a secret is revealed (an offer awaiting pickup), and for legacy config keys. */
  readonly heldBy: KeyHolder | null;
  /** Optimistic-concurrency revision, owned by the store. */
  readonly recordRevision: number;
}

/** A user-owned management key: it acts as its user, so only that user's own session may make or re-secret one. */
export function isPersonalAccessToken(record: Pick<AccessKeyRecord, 'type' | 'owner'>): boolean {
  return record.type === 'management' && record.owner.kind === 'personal';
}

/** Who holds a key: its owner kind and principal, whichever workspace the key is in. */
export function sameKeyHolder(left: KeyOwner, right: KeyOwner): boolean {
  return left.kind === right.kind && left.userId === right.userId;
}

// ── Secrets ──────────────────────────────────────────────────────────────────

export const ROTATION_GRACE_MS = { now: 0, '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 } as const;

export type RotationGrace = keyof typeof ROTATION_GRACE_MS;

export const DEFAULT_ROTATION_GRACE: RotationGrace = '24h';

export const MAX_LIVE_SECRETS = 2;

export function liveSecrets(record: Pick<AccessKeyRecord, 'secrets'>): readonly KeySecret[] {
  return record.secrets.filter((secret) => secret.verifier !== null);
}

/** Secretless: no generation was ever issued — an offer awaiting its holder's pickup. */
export function isAwaitingPickup(record: Pick<AccessKeyRecord, 'secrets' | 'status'>): boolean {
  return record.status !== 'revoked' && record.secrets.length === 0;
}

/** Precedence: revoked, then expired, then awaiting pickup, then the stored status. */
export function keyEffectiveStatus(record: AccessKeyRecord, now: number): KeyEffectiveStatus {
  if (record.status === 'revoked') return 'revoked';
  if (record.expiresAt !== null && now >= record.expiresAt) return 'expired';
  if (isAwaitingPickup(record)) return 'awaiting_pickup';
  return record.status;
}

/**
 * What a per-person cap counts: the keys of `key`'s type its holder holds
 * besides `key` itself, in any workspace. Revoked and expired keys hold no
 * place; a disabled key or an offer awaiting pickup does.
 */
export function countHolderKeys(keys: Iterable<AccessKeyRecord>, key: Pick<AccessKeyRecord, 'keyId' | 'type' | 'owner'>, now: number): number {
  let count = 0;
  for (const record of keys) {
    if (record.keyId === key.keyId || record.type !== key.type || !sameKeyHolder(record.owner, key.owner)) continue;
    const status = keyEffectiveStatus(record, now);
    if (status !== 'revoked' && status !== 'expired') count += 1;
  }
  return count;
}

// ── Transition table ─────────────────────────────────────────────────────────

export const KEY_ACTIONS = [
  'update_metadata',
  'update_policy',
  'shorten_expiry',
  'disable',
  'enable',
  'rotate',
  'retire_secret',
  'revoke',
  'purge',
  'issue_first_secret',
  'transfer',
] as const;

export type KeyAction = (typeof KEY_ACTIONS)[number];

export type TransitionOutcome =
  | { readonly kind: 'apply' }
  /** 200 with no mutation and no audit event. */
  | { readonly kind: 'idempotent' }
  | { readonly kind: 'refuse'; readonly code: ControlErrorCode };

const APPLY: TransitionOutcome = { kind: 'apply' };
const IDEMPOTENT: TransitionOutcome = { kind: 'idempotent' };
const refuse = (code: ControlErrorCode): TransitionOutcome => ({ kind: 'refuse', code });

/**
 * State × action. An awaiting-pickup key refuses everything that would make or
 * handle a secret other than its holder's pickup, so whoever offered it never
 * sees the secret; it also refuses disable, because a secretless key cannot
 * authenticate and is withdrawn by revoking it.
 */
export const KEY_TRANSITIONS: Readonly<Record<KeyEffectiveStatus, Readonly<Record<KeyAction, TransitionOutcome>>>> = {
  active: {
    update_metadata: APPLY,
    update_policy: APPLY,
    shorten_expiry: APPLY,
    disable: APPLY,
    enable: IDEMPOTENT,
    rotate: APPLY,
    retire_secret: APPLY,
    revoke: APPLY,
    purge: refuse('invalid_transition'),
    issue_first_secret: refuse('secret_already_issued'),
    transfer: APPLY,
  },
  disabled: {
    update_metadata: APPLY,
    update_policy: APPLY,
    shorten_expiry: APPLY,
    disable: IDEMPOTENT,
    enable: APPLY,
    rotate: APPLY,
    retire_secret: APPLY,
    revoke: APPLY,
    purge: refuse('invalid_transition'),
    issue_first_secret: refuse('secret_already_issued'),
    transfer: APPLY,
  },
  expired: {
    update_metadata: APPLY,
    update_policy: refuse('key_expired'),
    shorten_expiry: APPLY,
    disable: APPLY,
    enable: refuse('key_expired'),
    rotate: refuse('key_expired'),
    retire_secret: APPLY,
    revoke: APPLY,
    purge: refuse('invalid_transition'),
    issue_first_secret: refuse('key_expired'),
    transfer: refuse('key_expired'),
  },
  awaiting_pickup: {
    update_metadata: APPLY,
    update_policy: APPLY,
    shorten_expiry: APPLY,
    disable: refuse('key_awaiting_pickup'),
    enable: IDEMPOTENT,
    rotate: refuse('key_awaiting_pickup'),
    retire_secret: refuse('key_awaiting_pickup'),
    revoke: APPLY,
    purge: refuse('invalid_transition'),
    issue_first_secret: APPLY,
    transfer: refuse('key_awaiting_pickup'),
  },
  revoked: {
    update_metadata: refuse('key_revoked'),
    update_policy: refuse('key_revoked'),
    shorten_expiry: refuse('key_revoked'),
    disable: refuse('key_revoked'),
    enable: refuse('key_revoked'),
    rotate: refuse('key_revoked'),
    retire_secret: refuse('key_revoked'),
    revoke: IDEMPOTENT,
    purge: APPLY,
    issue_first_secret: refuse('key_revoked'),
    transfer: refuse('key_revoked'),
  },
};

/** The table cell, refined so an already-disabled expired key's disable is a no-op. */
export function keyTransition(record: AccessKeyRecord, action: KeyAction, now: number): TransitionOutcome {
  if (action === 'disable' && record.status === 'disabled') return IDEMPOTENT;
  return KEY_TRANSITIONS[keyEffectiveStatus(record, now)][action];
}

function assertTransition(record: AccessKeyRecord, action: KeyAction, now: number): void {
  const outcome = keyTransition(record, action, now);
  if (outcome.kind === 'refuse') throw new AccessApiError(outcome.code, `cannot ${action.replace(/_/g, ' ')} a key that is ${keyEffectiveStatus(record, now).replace(/_/g, ' ')}`);
  if (outcome.kind === 'idempotent') throw new KeyInvariantViolation(`${action} is a no-op here; the service must not write`);
}

/** Purge deletes the row rather than writing a successor, so it is checked on its own. */
export function assertKeyPurge(record: AccessKeyRecord, now: number): void {
  const outcome = keyTransition(record, 'purge', now);
  if (outcome.kind === 'refuse') throw new AccessApiError(outcome.code, 'only a revoked key can be purged');
}

// ── The write choke point ────────────────────────────────────────────────────

/** A write only the service itself could have produced: a bug, never a client error. */
export class KeyInvariantViolation extends Error {
  constructor(message: string) {
    super(`access key invariant violated: ${message}`);
    this.name = 'KeyInvariantViolation';
  }
}

export type KeyWriteAction =
  | 'create'
  | 'update'
  | 'disable'
  | 'enable'
  | 'rotate'
  | 'retire_secret'
  | 'revoke'
  | 'issue_first_secret'
  | 'transfer';

export type KeyWriteActor =
  /**
   * Exempt from the subset and owner-scope rules: it holds everything. Not
   * exempt from the holder rules: it cannot mint, re-secret or pick up a key
   * that acts as, or belongs to, a person.
   */
  | { readonly kind: 'master' }
  /**
   * Sweeps: may only retire ended grace secrets and revoke for policy or
   * offboarding. Acting on a leak report, it may only revoke as compromised.
   */
  | { readonly kind: 'system'; readonly leakReport?: true }
  | {
      readonly kind: 'principal';
      readonly principalKind: 'management_key' | 'user';
      readonly grants: readonly GrantStatement[];
      /** Who `self` means: a user's id, or a management key's owner principal. */
      readonly userId: string | null;
      /** A user's own interactive session; false for a personal access token or a management key. */
      readonly interactiveSession: boolean;
      /** The management key or personal access token acting, if any; stamped into `heldBy`. */
      readonly credentialKeyId: string | null;
      /**
       * The person a secret this actor reveals is shown to, stamped into
       * `heldBy`: the user, or whoever holds the acting management key's
       * current secret; null when no person does.
       */
      readonly revealsTo: string | null;
    };

/**
 * The key-write actor a control principal acts as. `secretHolder` names who
 * holds a management key's current secret, in the records the write is
 * planned on: whoever acts through the key holds it, so a secret the key
 * reveals is theirs too.
 */
export function keyWriteActorFor(principal: ControlPrincipal, secretHolder: (keyId: string) => string | null): KeyWriteActor {
  switch (principal.kind) {
    case 'master':
      return { kind: 'master' };
    case 'management_key':
      return {
        kind: 'principal',
        principalKind: 'management_key',
        grants: principal.grants,
        userId: principal.owner.userId,
        interactiveSession: false,
        credentialKeyId: principal.keyId,
        revealsTo: secretHolder(principal.keyId),
      };
    case 'user':
      return {
        kind: 'principal',
        principalKind: 'user',
        grants: principal.grants,
        userId: principal.userId,
        interactiveSession: principal.via.method === 'session',
        credentialKeyId: principal.via.method === 'pat' ? principal.via.keyId : null,
        revealsTo: principal.userId,
      };
  }
}

/** The tag only the playground route writes: a dashboard session's own short-lived key. */
export const PLAYGROUND_TAG = 'playground';

/** Whether a key is a playground key: an inference key carrying the playground tag. */
export function isPlaygroundKey(key: Pick<AccessKeyRecord, 'type' | 'tags'>): boolean {
  return key.type === 'inference' && key.tags.includes(PLAYGROUND_TAG);
}

/** A playground key lives at most an hour. */
export const PLAYGROUND_MAX_TTL_SECONDS = 3600;

export interface KeyWriteIntent {
  readonly action: KeyWriteAction;
  readonly actor: KeyWriteActor;
}

const NAME_MAX = 64;
const DESCRIPTION_MAX = 512;
const MAX_RPM = 1_000_000;
const EXTENSIONS_MAX_BYTES = 4096;
const MAX_GRACE_MS = ROTATION_GRACE_MS['7d'];

const METADATA_FIELDS = ['name', 'description', 'tags'] as const;
// An update never changes `owner`: a key stays in the workspace it was minted
// in, and a change of holder is a transfer, which rotates the secret the old
// holder has seen.
const POLICY_FIELDS = ['allowedModels', 'allowedProviders', 'grants', 'preset', 'limits', 'extensions'] as const;
const IMMUTABLE_FIELDS = ['keyId', 'type', 'createdAt', 'createdBy'] as const;

type RecordField = Exclude<keyof AccessKeyRecord, 'recordRevision'>;

const ALL_FIELDS: readonly RecordField[] = [
  'keyId', 'type', 'name', 'description', 'status', 'owner', 'createdAt', 'createdBy', 'updatedAt', 'expiresAt', 'disabledAt',
  'revokedAt', 'revokedReason', 'allowedModels', 'allowedProviders', 'grants', 'preset', 'limits', 'tags', 'extensions', 'secrets', 'heldBy',
];

// Each non-update action may change only these fields (plus `updatedAt`).
// Every action that reveals a new secret re-stamps `heldBy`.
const ACTION_FIELDS: Readonly<Record<Exclude<KeyWriteAction, 'create' | 'update'>, readonly RecordField[]>> = {
  disable: ['status', 'disabledAt'],
  enable: ['status', 'disabledAt'],
  rotate: ['secrets', 'heldBy'],
  retire_secret: ['secrets'],
  revoke: ['status', 'revokedAt', 'revokedReason', 'secrets'],
  // A pickup may stamp provenance into the key's extension in the same write.
  issue_first_secret: ['secrets', 'extensions', 'heldBy'],
  // Holder change plus rotate-with-grace; the extension may note the move.
  transfer: ['owner', 'secrets', 'extensions', 'heldBy'],
};

const HOLDER_LABEL_MAX = 64;

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function changedFields(before: AccessKeyRecord, after: AccessKeyRecord): readonly RecordField[] {
  return ALL_FIELDS.filter((field) => field !== 'updatedAt' && !sameValue(before[field], after[field]));
}

/** Whether a write would leave the record as it stands, its timestamp aside. */
export function keyRecordUnchanged(before: AccessKeyRecord, after: AccessKeyRecord): boolean {
  return changedFields(before, after).length === 0;
}

/**
 * What a key record must be whoever writes it and whatever the action: its
 * shape, owner, holder and secrets. `assertKeyWrite` holds every successor to
 * it, so a stored key that fails it can never be rewritten, not even revoked.
 */
export function assertKeyShape(record: AccessKeyRecord): void {
  // I10: the master key is not a record. A ULID key id means no record can be
  // named for it, so it can never be listed, revoked or rotated through the API.
  if (!isKeyId(record.keyId)) throw new KeyInvariantViolation(`keyId "${record.keyId}" is not a ULID`);
  if (record.type !== 'inference' && record.type !== 'management') throw new KeyInvariantViolation(`unknown key type "${String(record.type)}"`);

  displayNameOf(record.name, 'name', NAME_MAX);
  // Descriptions may wrap; names may not.
  if (record.description !== null && (record.description.length > DESCRIPTION_MAX || TEXT_CONTROL_CHARACTERS.test(record.description))) {
    throw invalid('description', `description must be at most ${DESCRIPTION_MAX} characters with no control characters`);
  }
  if (!isTagList(record.tags)) {
    throw invalid('tags', `tags must be at most ${MAX_TAGS} distinct values matching ${TAG_PATTERN.source}`);
  }
  assertKeyLimits(record);

  // I6: a key is exactly one kind of credential.
  if (record.type === 'management') {
    if (record.grants === null) throw invalid('grants', 'a management key must hold grants');
    if (record.allowedModels !== null) throw invalid('allowedModels', 'a management key has no model scope');
    if (record.allowedProviders !== null) throw invalid('allowedProviders', 'a management key has no provider scope');
    parseGrantStatements(record.grants, { forKey: true, personal: isPersonalAccessToken(record) });
  } else {
    if (record.grants !== null) throw invalid('grants', 'an inference key holds no grants');
    if (record.preset !== null) throw invalid('preset', 'an inference key has no preset');
  }

  assertOwner(record.owner, record.type);
  assertHeldBy(record.heldBy);
  // A personal access token always expires (its bound is checked at mint).
  if (isPersonalAccessToken(record) && record.expiresAt === null) throw invalid('expiresAt', 'a personal access token must expire');

  for (const key of Object.keys(record.extensions)) {
    if (key !== WORKSPACES_NAMESPACE) throw invalid(`extensions.${key}`, `extensions are keyed by namespace (${WORKSPACES_NAMESPACE})`);
  }
  if (Buffer.byteLength(JSON.stringify(record.extensions), 'utf8') > EXTENSIONS_MAX_BYTES) {
    throw invalid('extensions', `extensions must serialise to at most ${EXTENSIONS_MAX_BYTES} bytes`);
  }

  // Status bookkeeping.
  const revoked = record.status === 'revoked';
  if (revoked !== (record.revokedAt !== null) || revoked !== (record.revokedReason !== null)) {
    throw new KeyInvariantViolation('revokedAt and revokedReason are set exactly when the key is revoked');
  }
  if (record.status === 'active' && record.disabledAt !== null) throw new KeyInvariantViolation('an active key has no disabledAt');
  if (record.status === 'disabled' && record.disabledAt === null) throw new KeyInvariantViolation('a disabled key has a disabledAt');
  if (record.updatedAt < record.createdAt) throw new KeyInvariantViolation('updatedAt precedes createdAt');

  assertSecrets(record);
}

/**
 * What a key is asked to be held to: its rate and, for an inference key, its
 * models. Every stored key meets it (`assertKeyShape`), and a workspace's key
 * preview holds a draft to it, so the preview never approves a key the mint
 * refuses.
 */
export function assertKeyLimits(record: Pick<AccessKeyRecord, 'type' | 'allowedModels' | 'allowedProviders' | 'limits'>): void {
  if (record.limits.rpm !== null && !isIntegerIn(record.limits.rpm, 1, MAX_RPM)) {
    throw invalid('limits.rpm', `limits.rpm must be null or an integer from 1 to ${MAX_RPM}`);
  }
  assertProviderScope(record.allowedProviders, 'allowedProviders');
  if (record.type !== 'inference' || record.allowedModels === null) return;
  // Never empty: "restricted to nothing" is not a key anyone meant, and an
  // empty list must never be mistaken for "every model".
  const models = record.allowedModels;
  if (models.length === 0 || models.length > MAX_ALLOWED_MODELS) {
    throw invalid('allowedModels', `allowedModels must list 1 to ${MAX_ALLOWED_MODELS} models, or be null for every model`);
  }
  if (!models.every(isModelId) || !isDistinct(models)) {
    throw invalid('allowedModels', 'allowedModels must be distinct, non-empty model ids');
  }
}

/** What the key checks ask of the gateway's catalogue: whether it serves a model. */
export interface ModelCatalogue {
  accepts(model: string): boolean;
  readonly providers?: readonly { readonly id: string }[];
  readonly providerIds?: readonly string[];
}

/** Validate before any clamp, so discarded entries cannot hide malformed input. */
export function assertProviderScope(providers: readonly string[] | null, param: string): void {
  if (providers !== null && (!Array.isArray(providers) || providers.length === 0 || !providers.every(isUpstreamProviderId) || !isDistinct(providers))) {
    throw invalid(param, `${param} must be distinct, non-empty upstream provider ids, or null for every provider`);
  }
}

/** Selected provider writes require available catalogue authority. */
export function assertKnownProviders(catalogue: ModelCatalogue | undefined, providers: readonly string[] | null, param: string): void {
  assertProviderScope(providers, param);
  if (providers === null) return;
  if (catalogue?.providerIds === undefined) throw invalid(param, 'the provider catalogue is unavailable; selected providers cannot be validated');
  const unknown = providers.find((provider) => !catalogue.providerIds!.includes(provider));
  if (unknown !== undefined) throw new AccessApiError('unknown_upstream_provider', `${unknown} is not in this gateway's catalogue`, { param });
}

/**
 * A key's models are ones the gateway's catalogue serves, as the mint, an
 * update and a workspace's key preview judge them alike. With no catalogue
 * loaded, every model passes.
 */
export function assertKnownModels(catalogue: ModelCatalogue | undefined, models: readonly string[] | null, param: string): void {
  if (models === null || catalogue === undefined) return;
  const unknown = models.find((model) => !catalogue.accepts(model));
  if (unknown !== undefined) throw new AccessApiError('unknown_model', `${unknown} is not in this gateway's catalogue`, { param });
}

/**
 * The owner id rules: a personal key names its user and only a personal key
 * names one, so "who holds this key" is never ambiguous, and the container
 * slot holds a container id.
 */
function assertOwner(owner: KeyOwner, type: KeyType): void {
  const { kind, userId, workspaceId } = owner;
  if (kind === 'personal') {
    if (userId === null || !isEntityId('usr', userId)) throw invalid('owner.userId', 'a personal key must name its user (usr_…)');
  } else if (kind === 'service' || kind === 'none') {
    if (userId !== null) throw invalid('owner.userId', `a ${kind === 'service' ? 'workspace' : 'unowned'} key names no user`);
  } else {
    throw invalid('owner.kind', `unknown owner kind "${String(kind)}"`);
  }
  if (workspaceId !== null && !isContainerId(workspaceId)) throw invalid('owner.workspaceId', 'owner.workspaceId must be a container id');
  if (type === 'inference' || kind !== 'personal') return;
  // A user-owned management key is a personal access token: it is scoped by
  // its user's current role, never by a container.
  if (workspaceId !== null) throw invalid('owner.workspaceId', 'a personal access token has no container');
}

function assertHeldBy(heldBy: KeyHolder | null): void {
  if (heldBy === null) return;
  if (heldBy.userId !== null && !isEntityId('usr', heldBy.userId)) throw new KeyInvariantViolation('heldBy.userId names a user (usr_…)');
  if (heldBy.viaKeyId !== null && !isKeyId(heldBy.viaKeyId)) throw new KeyInvariantViolation('heldBy.viaKeyId names a key');
  const label = heldBy.label;
  if (label !== null) displayNameOf(label, 'heldBy.label', HOLDER_LABEL_MAX);
}

function assertSecrets(record: AccessKeyRecord): void {
  let previous = -1;
  for (const secret of record.secrets) {
    if (!Number.isInteger(secret.generation) || secret.generation <= previous) {
      throw new KeyInvariantViolation('secret generations must be integers in strictly increasing order');
    }
    previous = secret.generation;
    if (secret.format !== 'v2' && secret.format !== 'v1') throw new KeyInvariantViolation(`unknown secret format "${String(secret.format)}"`);
    if ((secret.verifier === null) !== (secret.retiredAt !== null)) throw new KeyInvariantViolation('a secret is retired exactly when its verifier is gone');
    if (secret.verifier !== null && !secret.verifier.startsWith('hmac1:')) throw new KeyInvariantViolation('a verifier is an hmac1 digest, never a token');
  }
  const live = liveSecrets(record);
  // I2: a revoked record holds no verifier.
  if (record.status === 'revoked' && live.length > 0) throw new KeyInvariantViolation('a revoked key holds no live verifier');
  // I5: at most two live generations; only the superseded one has a grace end.
  if (live.length > MAX_LIVE_SECRETS) throw new AccessApiError('rotation_in_progress', 'a previous secret is still in grace; end it before rotating again');
  const newest = live[live.length - 1];
  if (newest !== undefined && newest.notAfter !== null) throw new AccessApiError('invalid_transition', 'the newest live secret cannot be the one in grace');
  if (live.length === MAX_LIVE_SECRETS && live[0]?.notAfter === null) throw new KeyInvariantViolation('a superseded live secret must have a grace end');
  // Secretless keys exist only as inference offers awaiting a person's pickup.
  if (record.secrets.length === 0) {
    if (record.type !== 'inference') throw new KeyInvariantViolation('only an inference key can await pickup');
    if (record.owner.kind !== 'personal') throw new KeyInvariantViolation('only a personal key can await pickup: its holder picks it up');
    if (record.heldBy !== null) throw new KeyInvariantViolation('a key awaiting pickup has no holder yet');
    if (record.status === 'disabled') throw new AccessApiError('key_awaiting_pickup', 'a key awaiting pickup is revoked, not disabled');
  }
}


/** I4: history is append-only, a gone verifier stays gone, and anything retired by this write retires now. */
function assertSecretHistory(before: AccessKeyRecord, after: AccessKeyRecord, now: number): void {
  const next = new Map(after.secrets.map((secret) => [secret.generation, secret]));
  for (const old of before.secrets) {
    const current = next.get(old.generation);
    if (current === undefined) throw new KeyInvariantViolation(`secret generation ${old.generation} disappeared`);
    if (current.format !== old.format || current.createdAt !== old.createdAt) throw new KeyInvariantViolation(`secret generation ${old.generation} was rewritten`);
    if (old.verifier === null && current.verifier !== null) throw new KeyInvariantViolation(`secret generation ${old.generation} was revived`);
    if (old.verifier !== null && current.verifier !== null && current.verifier !== old.verifier) {
      throw new KeyInvariantViolation(`secret generation ${old.generation} changed verifier`);
    }
    if (old.retiredAt !== null && current.retiredAt !== old.retiredAt) throw new KeyInvariantViolation(`secret generation ${old.generation} retirement was rewritten`);
    if (old.retiredAt === null && current.retiredAt !== null && current.retiredAt !== now) {
      throw new KeyInvariantViolation(`secret generation ${old.generation} must retire at the write clock`);
    }
    if (old.notAfter !== null && current.notAfter !== null && current.notAfter > old.notAfter) {
      throw new AccessApiError('invalid_transition', 'a grace window can only be shortened');
    }
  }
  const highest = highestGeneration(before);
  const added = after.secrets.filter((secret) => secret.generation > highest);
  if (added.length > 1) throw new KeyInvariantViolation('a write adds at most one secret generation');
  if (after.secrets.some((secret) => secret.generation <= highest && !before.secrets.some((old) => old.generation === secret.generation))) {
    throw new KeyInvariantViolation('a write cannot reuse a spent generation number');
  }
}

/** The key's highest secret generation, retired ones included; -1 before its first secret. */
export function highestGeneration(record: AccessKeyRecord): number {
  return record.secrets.reduce((max, secret) => Math.max(max, secret.generation), -1);
}

function newlyRetired(before: AccessKeyRecord, after: AccessKeyRecord): readonly KeySecret[] {
  return after.secrets.filter((secret) => {
    const old = before.secrets.find((candidate) => candidate.generation === secret.generation);
    return old !== undefined && old.verifier !== null && secret.verifier === null;
  });
}

function assertNewSecret(secret: KeySecret | undefined, generation: number, now: number): void {
  if (secret === undefined || secret.generation !== generation) throw new KeyInvariantViolation(`expected new secret generation ${generation}`);
  if (secret.verifier === null || secret.format !== 'v2' || secret.notAfter !== null || secret.retiredAt !== null || secret.createdAt !== now) {
    throw new KeyInvariantViolation('a new secret is a live v2 generation created now');
  }
}

/** Rotation (and transfer): one new generation; the old current enters a bounded grace or retires now. */
function assertRotation(before: AccessKeyRecord, after: AccessKeyRecord, now: number): void {
  const highest = highestGeneration(before);
  assertNewSecret(after.secrets.find((secret) => secret.generation === highest + 1), highest + 1, now);
  const previous = liveSecrets(before);
  const current = previous[previous.length - 1];
  if (current === undefined) return;
  const superseded = after.secrets.find((secret) => secret.generation === current.generation);
  if (superseded === undefined || superseded.verifier === null) return;
  const notAfter = superseded.notAfter;
  if (notAfter === null || notAfter <= now || notAfter > now + MAX_GRACE_MS) {
    throw new AccessApiError('invalid_transition', 'the previous secret\'s grace must end within 7 days');
  }
}

/**
 * The table cells this write passes through, checked before the successor's
 * shape so a refused action answers with its table code rather than with the
 * structural fault the refused action would have introduced.
 */
function assertTransitions(before: AccessKeyRecord, after: AccessKeyRecord, now: number, action: KeyWriteAction): void {
  if (action === 'create') throw new KeyInvariantViolation('create names no existing key');
  const changed = changedFields(before, after);
  if (action !== 'update') {
    assertTransition(before, action, now);
    const allowed = ACTION_FIELDS[action];
    const stray = changed.find((field) => !allowed.includes(field));
    if (stray !== undefined) throw new KeyInvariantViolation(`${action} cannot change ${stray}`);
    if (changed.length === 0) throw new KeyInvariantViolation(`${action} changes nothing; the service must not write`);
    return;
  }
  const allowed = new Set<RecordField>([...METADATA_FIELDS, ...POLICY_FIELDS, 'expiresAt']);
  const stray = changed.find((field) => !allowed.has(field));
  if (stray !== undefined) throw new KeyInvariantViolation(`update cannot change ${stray}`);
  if (changed.length === 0) throw new KeyInvariantViolation('update changes nothing; the service must not write');
  if (changed.some((field) => (METADATA_FIELDS as readonly string[]).includes(field))) assertTransition(before, 'update_metadata', now);
  if (changed.some((field) => (POLICY_FIELDS as readonly string[]).includes(field))) assertTransition(before, 'update_policy', now);
  if (changed.includes('expiresAt')) assertTransition(before, 'shorten_expiry', now);
}

function assertUpdate(before: AccessKeyRecord, after: AccessKeyRecord, now: number, action: KeyWriteAction): void {
  switch (action) {
    case 'create':
      return;
    case 'update':
      // I3: expiry only moves earlier, so an expired key can never come back.
      if (!sameValue(before.expiresAt, after.expiresAt)) {
        if (after.expiresAt === null || (before.expiresAt !== null && after.expiresAt > before.expiresAt)) {
          throw new AccessApiError('invalid_transition', 'expiry can only move earlier');
        }
      }
      return;
    case 'disable':
      if (after.status !== 'disabled' || after.disabledAt !== now) throw new KeyInvariantViolation('disable sets status disabled now');
      return;
    case 'enable':
      if (after.status !== 'active') throw new KeyInvariantViolation('enable sets status active');
      return;
    case 'revoke':
      if (after.status !== 'revoked' || after.revokedAt !== now) throw new KeyInvariantViolation('revoke sets status revoked now');
      if (!(REVOKE_REASONS as readonly string[]).includes(after.revokedReason ?? '')) throw invalid('reason', 'unknown revoke reason');
      return;
    case 'retire_secret': {
      const retired = newlyRetired(before, after);
      if (retired.length !== 1 || after.secrets.length !== before.secrets.length) {
        throw new KeyInvariantViolation('retire_secret retires exactly one live generation');
      }
      // Only a superseded generation (one with a grace end) can be retired
      // early. Retiring the current one would leave an `active` key that no
      // secret authenticates; that is what revoke is for.
      const old = before.secrets.find((secret) => secret.generation === retired[0]?.generation);
      if (old?.notAfter == null) throw new AccessApiError('invalid_transition', 'only a superseded secret still in grace can be retired; revoke the key to end its current secret');
      return;
    }
    case 'issue_first_secret':
      // The compare-and-set on the first generation: a second pickup finds a
      // secret already there and the table refuses it as already issued.
      if (after.secrets.length !== 1) throw new KeyInvariantViolation('a pickup issues exactly the first secret');
      assertNewSecret(after.secrets[0], 0, now);
      return;
    case 'rotate':
      assertRotation(before, after, now);
      return;
    case 'transfer':
      if (sameValue(before.owner, after.owner)) throw new KeyInvariantViolation('a transfer changes the owner');
      assertRotation(before, after, now);
      return;
  }
}

function assertCreate(after: AccessKeyRecord, now: number, action: KeyWriteAction): void {
  if (action !== 'create') throw new KeyInvariantViolation(`${action} needs an existing key`);
  if (after.createdAt !== now) throw new KeyInvariantViolation('createdAt is stamped with the write clock');
  if (after.status !== 'active' || after.disabledAt !== null) throw new KeyInvariantViolation('a key is created active');
  if (after.expiresAt !== null && after.expiresAt <= now) throw invalid('expiresAt', 'expiresAt must be in the future');
  if (isPersonalAccessToken(after) && after.expiresAt !== null && after.expiresAt - now > PERSONAL_TOKEN_MAX_LIFETIME_MS) {
    throw invalid('expiresAt', 'a personal access token expires within 90 days');
  }
  if (after.secrets.length === 0) return; // secretless: awaiting its holder's pickup
  if (after.secrets.length !== 1) throw new KeyInvariantViolation('a key is created with at most its first secret');
  assertNewSecret(after.secrets[0], 0, now);
}

function assertSystemWrite(before: AccessKeyRecord | undefined, after: AccessKeyRecord, action: KeyWriteAction, now: number, leakReport: boolean): void {
  if (before === undefined) throw new KeyInvariantViolation('the system actor never creates keys');
  // A reporter proved only that they hold the key, so killing it is all the
  // report may do; the sweeps' reasons stay theirs.
  if (leakReport) {
    if (action !== 'revoke' || after.revokedReason !== 'compromised') throw new KeyInvariantViolation('a leak report only revokes the reported key as compromised');
    return;
  }
  if (action === 'revoke') {
    if (after.revokedReason !== 'policy' && after.revokedReason !== 'owner_offboarded') {
      throw new KeyInvariantViolation('the system actor revokes only for policy or offboarding');
    }
    return;
  }
  if (action !== 'retire_secret') throw new KeyInvariantViolation(`the system actor cannot ${action}`);
  for (const secret of newlyRetired(before, after)) {
    const old = before.secrets.find((candidate) => candidate.generation === secret.generation);
    if (old?.notAfter == null || old.notAfter > now) throw new KeyInvariantViolation('the system actor retires only secrets whose grace has ended');
  }
}

/** The resource a key is authorized as: its container and holder. */
export function keyResource(owner: KeyOwner): AuthzResource {
  return { workspaceId: owner.workspaceId, userId: owner.userId };
}

function addsSecret(before: AccessKeyRecord | undefined, after: AccessKeyRecord): boolean {
  const highest = before === undefined ? -1 : highestGeneration(before);
  return after.secrets.some((secret) => secret.generation > highest);
}

function actsAsOwnSession(actor: KeyWriteActor, userId: string | null): boolean {
  return actor.kind === 'principal' && actor.principalKind === 'user' && actor.interactiveSession && userId !== null && actor.userId === userId;
}

/**
 * I11: a personal access token acts as its user, so only that user's own
 * session may mint or re-secret one — never an admin, another token or the
 * master key — and it is never transferred: offboarding revokes it.
 */
function assertPersonalTokenRules(before: AccessKeyRecord | undefined, after: AccessKeyRecord, intent: KeyWriteIntent): void {
  const token = isPersonalAccessToken(after);
  const wasToken = before !== undefined && isPersonalAccessToken(before);
  if (intent.action === 'transfer' && (token || wasToken)) {
    throw new AccessApiError('invalid_transition', 'a personal access token is revoked, never transferred');
  }
  if (!token) return;
  if (before !== undefined && !wasToken) throw new AccessApiError('invalid_transition', 'a key becomes a personal access token only by being minted as one');
  if (addsSecret(before, after) && !actsAsOwnSession(intent.actor, after.owner.userId)) {
    throw new AccessApiError('personal_token_requires_own_session', 'a personal access token is minted or rotated only from its owner\'s own session');
  }
}

/** Who a new secret is revealed to; undefined for actors that never see one. */
function revealedTo(actor: KeyWriteActor): Pick<KeyHolder, 'userId' | 'viaKeyId'> | undefined {
  switch (actor.kind) {
    case 'master':
      return { userId: null, viaKeyId: null };
    case 'principal':
      return { userId: actor.revealsTo, viaKeyId: actor.credentialKeyId };
    case 'system':
      return undefined;
  }
}

/**
 * I12: `heldBy` names exactly who a new secret was revealed to: the person,
 * and the credential it came through. A secret revealed through a management
 * key names the person who holds that key, so a key re-secreted through
 * itself, or through another key they hold, is still theirs.
 */
function assertHolderStamp(before: AccessKeyRecord | undefined, after: AccessKeyRecord, intent: KeyWriteIntent): void {
  if (!addsSecret(before, after)) {
    if (before === undefined && after.heldBy !== null) throw new KeyInvariantViolation('a key created without a secret has no holder');
    return;
  }
  const expected = revealedTo(intent.actor);
  if (expected === undefined) throw new KeyInvariantViolation(`the ${intent.actor.kind} actor never reveals a secret`);
  if (after.heldBy === null || after.heldBy.userId !== expected.userId || after.heldBy.viaKeyId !== expected.viaKeyId) {
    throw new KeyInvariantViolation('heldBy must name the principal the new secret is revealed to');
  }
}

/** A pickup is the holder's alone, so whoever offered the key never sees its secret. */
function assertPickupByHolder(before: AccessKeyRecord, actor: KeyWriteActor): void {
  const holder = before.owner.kind === 'personal' ? before.owner.userId : null;
  if (actor.kind !== 'principal' || actor.principalKind !== 'user' || holder === null || actor.userId !== holder) {
    throw new AccessApiError('permission_denied', 'only the key\'s holder can pick it up');
  }
}

/**
 * A key as the playground route mints it for the session's own person: in the
 * workspace the Playground is in, expiring within the hour, and naming the
 * models it may call.
 * The tag alone proves nothing a plan could not also write.
 */
function isOwnPlaygroundKey(key: AccessKeyRecord, actor: Extract<KeyWriteActor, { readonly kind: 'principal' }>, now: number): boolean {
  const { owner } = key;
  return isPlaygroundKey(key) && actor.interactiveSession && owner.kind === 'personal' && owner.userId === actor.userId && owner.workspaceId !== null
    && key.expiresAt !== null && key.expiresAt - now <= PLAYGROUND_MAX_TTL_SECONDS * 1000 && key.allowedModels !== null;
}

function assertActorMayWrite(before: AccessKeyRecord | undefined, after: AccessKeyRecord, intent: KeyWriteIntent, now: number): void {
  const { actor, action } = intent;
  // Holder rules bind every actor, the master key included.
  assertPersonalTokenRules(before, after, intent);
  if (action === 'issue_first_secret' && before !== undefined) assertPickupByHolder(before, actor);
  assertHolderStamp(before, after, intent);
  if (actor.kind === 'master') return;
  if (actor.kind === 'system') {
    assertSystemWrite(before, after, action, now, actor.leakReport === true);
    return;
  }
  // The holder picking up their own offer needs no manage right over it.
  if (action === 'issue_first_secret') return;
  // A credential may always end itself: revoking only takes access away, and
  // a token too narrow to manage keys can still sign itself out.
  if (action === 'revoke' && before !== undefined && actor.credentialKeyId === before.keyId) return;
  // A session's own playground key needs only `playground.use`, which the
  // playground route checks: the key is the person's own, in the workspace
  // the Playground is in, held to an hour, its models and a fixed budget.
  if (before === undefined && isOwnPlaygroundKey(after, actor, now) && allows(actor.grants, 'playground.use', {}, actor.userId)) return;
  const manage = after.type === 'inference' ? 'inference_keys.manage' : 'management_keys.manage';
  // I9: every write needs manage rights over the key where it is; creating or
  // moving it also needs them where it lands. The route gate checks the same
  // resource, so this holds for plans that never pass a route row.
  if (before !== undefined && !allows(actor.grants, manage, keyResource(before.owner), actor.userId)) {
    throw new AccessApiError('permission_denied', `${manage} is required over the key's current owner`, { permission: manage });
  }
  if (before === undefined || !sameValue(before.owner, after.owner)) {
    if (!allows(actor.grants, manage, keyResource(after.owner), actor.userId)) {
      throw new AccessApiError('permission_denied', `${manage} is required over the key's new owner`, { permission: manage });
    }
  }
  // I8 for the key as it stands: whoever changes a management key must
  // already hold every grant it holds. A rotation reveals a secret with the
  // key's authority and an enable revives it, so without this a narrow key
  // could take over, or bring back, any wider key it can manage. A person's
  // own session is exempt for their own tokens, which act with no more than
  // that person's authority whatever they store.
  if (before !== undefined && before.type === 'management' && before.grants !== null && !(isPersonalAccessToken(before) && actsAsOwnSession(actor, before.owner.userId))) {
    if (!isGrantSubset(before.grants, actor.grants, { targetUserId: before.owner.userId, actorUserId: actor.userId })) {
      throw new AccessApiError('grant_not_permitted', 'only a principal holding every grant of a management key can change it');
    }
  }
  // I8: stored grants never exceed the minter's. `self` binds to the key's
  // owner, so an owner change re-runs the check too.
  if (after.grants !== null && (before === undefined || !sameValue(before.grants, after.grants) || !sameValue(before.owner, after.owner))) {
    if (!isGrantSubset(after.grants, actor.grants, { targetUserId: after.owner.userId, actorUserId: actor.userId })) {
      throw new AccessApiError('grant_not_permitted', 'a management key cannot hold grants its minter lacks');
    }
  }
}

/**
 * Assert that `after` is a legal successor of `before` (undefined = create)
 * for `intent.action` at `now`. Throws `AccessApiError` for anything a caller
 * could cause and `KeyInvariantViolation` for anything only a bug could.
 * I7 (the continuation owner is `virtual:<keyId>` for every generation) holds
 * because nothing here can change a key id. Authority is checked here as well
 * as at the route gate, so a plan that reaches a key through `AccessTx.keys`
 * is held to the same scope as an HTTP caller.
 */
export function assertKeyWrite(before: AccessKeyRecord | undefined, after: AccessKeyRecord, now: number, intent: KeyWriteIntent): void {
  if (before !== undefined) {
    if (before.keyId !== after.keyId) throw new KeyInvariantViolation('a write cannot change which key it names');
    assertTransitions(before, after, now, intent.action);
  }
  assertKeyShape(after);
  if (after.updatedAt !== now) throw new KeyInvariantViolation('updatedAt is stamped with the write clock');
  if (before === undefined) {
    assertCreate(after, now, intent.action);
  } else {
    // I1: identity never changes.
    for (const field of IMMUTABLE_FIELDS) {
      if (!sameValue(before[field], after[field])) throw new KeyInvariantViolation(`${field} is immutable`);
    }
    assertSecretHistory(before, after, now);
    assertUpdate(before, after, now, intent.action);
  }
  assertActorMayWrite(before, after, intent, now);
}
