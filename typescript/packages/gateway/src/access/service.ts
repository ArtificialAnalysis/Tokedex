// The access application service: the one way anything writes the access
// store, and the owner of the snapshot the gateway reads.
//
// Each attempt at a mutation runs through the access serialiser (so two local
// writes never plan on the same snapshot) and then the audited coordinator's
// seam:
//   prepare   the caller's plan stages writes into a transaction against the
//             current model; every key write passes the workspaces
//             `validateKeyWrite` and the foundation's `assertKeyWrite`, and the
//             candidate snapshot is built, so a write that would not project
//             is refused before anything is persisted;
//   persist   one `store.commit` under a fresh nonce, which is also the audit
//             candidate revision reconciliation resolves after a crash. It
//             lands only on the store revision the plan was made on, so
//             whatever the plan held across records (a cap, a review, the
//             first account) holds in the store, not only in this replica's
//             snapshot;
//   activate  the holder swaps to the candidate snapshot. No app is rebuilt.
// A commit that loses its race to another replica's refreshes from the
// change log and is planned again after a short random pause, taken outside
// the serialiser. It gives up (`write_conflict`) once five seconds have passed
// since its first loss and it has been planned again at least eight times.
// The pause is what lets a replica whose commit lost get in between the
// commits of one working through a queue of its own: that one is level with
// the store after each commit, so an immediate retry would reach the store
// just after its next commit, every time.
//
// Without a coordinator (an embedder or a test) the same three steps run
// unaudited.

import { randomUUID } from 'node:crypto';
import type { ControlAuditAction, ControlChangedField, ControlEventResource, ControlEventSource, ControlStagedChange } from '@tokedex/gateway-dashboard/control-events';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import {
  AccessRecordConflictError,
  AccessStoreUnavailableError,
  AccessUniqueConflictError,
  entityRecordId,
  type AccessCommitResult,
  type AccessJson,
  type AccessStore,
  type AccessWriteOp,
  type EntityRef,
  type StoredEntity,
} from '@tokedex/ports';
import { mintAccessTokenFor } from '../auth/access-token.js';
import { generateKeyId } from '../auth/key-id.js';
import { computeVerifier } from '../auth/credential-verifier.js';
import {
  AccessApiError,
  ROTATION_GRACE_MS,
  WORKSPACES_NAMESPACE,
  assertKeyPurge,
  assertKeyWrite,
  auditActorFor,
  canonicalGrants,
  countHolderKeys,
  describeError,
  expandPreset,
  extensionProblems,
  grantShapedPaths,
  highestGeneration,
  isEntityId,
  isKeyId,
  isPersonalAccessToken,
  isPlaygroundKey,
  iso,
  keyRecordUnchanged,
  keyTransition,
  keyWriteActorFor,
  liveSecrets,
  principalAllows,
  type AccessAuthorityHolder,
  type AccessKeyRecord,
  type AccessTx,
  type ActorRef,
  type AnyEntityKindSpec,
  type AuditActorRef,
  type ChangeReasonCode,
  type ControlPrincipal,
  type EntityKindSpec,
  type KeyAction,
  type KeyAdjustment,
  type KeyDraft,
  type KeyHolder,
  type KeyOwner,
  type KeyPatch,
  type KeySecret,
  type KeyWriteAction,
  type KeyWriteActor,
  type KeyWriteRequest,
  type NewKeyBudget,
  type RevokeReason,
  type RotationGrace,
  type SpendScope,
  type SystemActor,
  type TxKeyFilter,
} from './contract/index.js';
import { createIdentityTx, identityTxView, type FoundationIdentityTx, type ProviderSyncLookup } from './identity/identity-tx.js';
import { IDENTITY_KINDS, IDENTITY_NAMESPACE, SETTINGS_ID, identityRecordId, settingsFromBody } from './identity/records.js';
import { playgroundKeysEndedAt } from './playground-keys.js';
import { keyRecordFromStored, keyRecordToStored } from './records.js';
import { LIMITS_NAMESPACE } from '../limits/entities.js';
import type { AlertChannelOps } from '../limits/alert-channels.js';
import type { AlertSlackAppOps } from '../limits/alert-slack-app.js';
import { createLimitsTx, type LimitsBudgetOps, type LimitsPricingOps } from '../limits/limits-tx.js';
import {
  ACCESS_NAMESPACES,
  applyAccessDelta,
  buildAccessModel,
  restampAccessModel,
  type AccessDelta,
  type AccessModel,
} from './snapshot-builder.js';
import { AuditDisabledError, accessBeforeRevision, accessCandidateRevision, type MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import { userReachWitness } from './user-reach.js';
import { createScimTx, type ScimTx } from './scim/scim-tx.js';
import { createMutationSerialiser, type MutationSerialiser } from '../control-plane/mutation-serialiser.js';
import {
  KEY_EXTENSION_FIELDS,
  ROLE_IDS,
  WORKSPACE_ENTITY_KINDS,
  WORKSPACE_KIND,
  personalKeyHolder,
  secretHolderStanding,
  validateKeyWrite,
  type WorkspacesSnapshot,
  type WorkspacesState,
} from './workspaces/index.js';

/**
 * How long, from its first lost commit, a mutation is planned again while
 * other replicas' commits keep landing before its own. Time it spent queued
 * behind this replica's own writes before then is not counted.
 */
export const ACCESS_WRITE_CONFLICT_RETRY_MS = 5_000;

/**
 * The fewest times a lost commit is planned again. Each attempt waits its turn
 * behind this replica's own writes, and that wait counts against
 * `ACCESS_WRITE_CONFLICT_RETRY_MS`, so a busy replica would otherwise spend
 * the whole budget queued.
 */
export const ACCESS_WRITE_CONFLICT_RETRIES = 8;

/**
 * The pause before planning again after the `retry`th lost commit: random, so
 * two replicas that lost together do not meet again, and growing to at most
 * a tenth of a second.
 */
function conflictPause(retry: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(100, 10 * 2 ** retry)));
}

/** How the control gate judges again the principal it resolved for a request. */
export interface RequestAuthority {
  /** The model the principal was resolved on. */
  readonly judgedOn: AccessModel;
  /** Ephemeral session liveness can change without publishing a new access model. */
  readonly recheckOnMutation?: boolean;
  /**
   * The request judged again on `model`, the store as it is: the principal
   * it resolves to, itself bound, or the refusal it now earns, thrown.
   * Called inside the serialiser, so it takes nothing that waits on it.
   */
  reauthorize(model: AccessModel): Promise<ControlPrincipal>;
}

const requestAuthorities = new WeakMap<object, RequestAuthority>();

/**
 * Binds the principal the gate resolved to how it is judged again. A
 * mutation it asks for is planned only on the model it was judged on: one
 * that has moved since (a commit here, or one read from another replica, a
 * revocation among them) judges it again first, so a credential or a role
 * ended meanwhile never writes on grants it no longer holds.
 */
export function bindRequestAuthority(principal: ControlPrincipal, authority: RequestAuthority): void {
  requestAuthorities.set(principal, authority);
}

/** Recheck the bound gate at dispatch, even if only session liveness or step-up changed.
 * Hold the access serialiser through dispatch, never while the launcher works. */
export async function dispatchAuthorized<T>(service: AccessService, principal: ControlPrincipal,
  dispatch: (current: ControlPrincipal) => Promise<T>): Promise<T> {
  const authority = requestAuthorities.get(principal);
  if (!authority) throw new AccessApiError('session_required', 'sign in again to continue');
  const { reply } = await service.serialiser.run(async () => {
    const current = await authority.reauthorize(service.model());
    return { reply: dispatch(current) };
  });
  return reply;
}

/**
 * A foundation route may also re-scope a management key. Its grants stay held
 * to the actor's own by `assertKeyWrite`, so the patch cannot widen a key past
 * what the caller could mint.
 */
export type FoundationKeyPatch = KeyPatch & Partial<Pick<AccessKeyRecord, 'grants' | 'preset'>>;

/** Key operations only the foundation's own routes use; a workspaces plan reaches keys through `AccessTx`. */
export interface FoundationKeyOps {
  /**
   * `keyId` lets a route name the key in the mutation's audit resource before
   * the plan runs; it must be a fresh ULID (`generateKeyId`).
   */
  create(
    draft: KeyDraft,
    options?: Parameters<AccessTx['keys']['create']>[1] & { readonly keyId?: string },
  ): ReturnType<AccessTx['keys']['create']>;
  update(keyId: string, patch: FoundationKeyPatch): void;
  disable(keyId: string): void;
  enable(keyId: string): void;
  retireSecret(keyId: string, generation: number): void;
  /**
   * Deletes a revoked key's record, its secrets and usage, and any budget of
   * its own still standing.
   */
  purge(keyId: string): void;
  /**
   * Revoke a departing person's key as the system (`owner_offboarded`), not
   * as the transaction's actor. The deprovision route already held the actor
   * to everything the person holds; a token minted when the person held more
   * must still die with them, even if the actor could not have minted it.
   */
  revokeForOffboarding(keyId: string): void;
  /**
   * Revoke a playground key as the system (`policy`) to make room for the
   * same session's next one. The playground route picks which; this refuses
   * anything that is not a playground key.
   */
  retirePlaygroundKey(keyId: string): void;
}

export interface FoundationAccessTx extends AccessTx {
  snapshot(): WorkspacesSnapshot;
  readonly keys: AccessTx['keys'] & FoundationKeyOps;
  /** The budget writes of `AccessTx`, plus naming a new budget before the plan runs. */
  readonly budgets: LimitsBudgetOps;
  /** Operator price overrides, in the `limits` namespace. */
  readonly pricing: LimitsPricingOps;
  /** Spend-alert channels, in the `limits` namespace; a Slack channel's sealed record is read only when prefetched. */
  readonly alertChannels: AlertChannelOps;
  /** The Slack app Slack channels are added through, in the `limits` namespace; its sealed record is read only when prefetched. */
  readonly alertSlackApp: AlertSlackAppOps;
  /** What `validateKeyWrite` clamped so far, to echo in the response. */
  readonly adjustments: readonly KeyAdjustment[];
  /**
   * The identity namespace, written through the foundation's own rules;
   * `identity` is a view over the same writes.
   */
  readonly users: FoundationIdentityTx;
  /** What identity providers pushed over SCIM, in the `scim` namespace. */
  readonly scim: ScimTx;
}

export interface AccessMutation<R> {
  /** From the foundation's or the workspaces audit block. */
  readonly action: string;
  readonly resource: { readonly type: string; readonly id: string };
  /**
   * What the event says changed. A function when that depends on what the
   * plan finds: it is read from the model the plan runs on, again on every
   * retry, so the event names what its own commit changed.
   */
  readonly changedFields?: readonly string[] | ((model: AccessModel) => readonly string[]);
  readonly scope?: { readonly workspaceId: string | null };
  /** Recorded as the event's correlation id, e.g. the digest of the review this mutation applies. */
  readonly correlationId?: string;
  /** Why a change no principal asked for was made, recorded on its committed event. */
  readonly reasonCode?: ChangeReasonCode;
  /** The staged change this commit applies, recorded on its events. */
  readonly staged?: ControlStagedChange;
  /**
   * Records the snapshot does not hold (invites, credentials) the plan reads
   * or rewrites. They are read from the store before every attempt, so a
   * retried plan sees what the concurrent writer left, and a rewrite commits
   * only over the revision it read.
   */
  readonly prefetch?: readonly EntityRef[];
  /** Synchronous: stages writes against the planned-on snapshot and throws `AccessApiError` to refuse. */
  plan(tx: FoundationAccessTx): R;
  /**
   * A durable write outside the access store that the change consists of (a
   * budget adjustment's ledger settlement). It runs after the plan's commit
   * and before the change is journaled committed; when it throws, the change
   * is journaled failed and the caller gets the error, so nothing is reported
   * done that is not durable.
   */
  persist?(result: R): Promise<void>;
}

export interface MutateOptions {
  readonly source?: ControlEventSource;
  /** The incoming request this mutation serves; every retry keeps it. */
  readonly requestId?: string;
  /**
   * Who the journal names instead of the transaction's actor: a person
   * completing their own invite or reset acts with the authority the link
   * carried (the system's), and is recorded as themselves.
   */
  readonly auditActor?: AuditActorRef;
  /**
   * Plan once before anything is journaled, and stop there when the plan
   * stages nothing: a sign-in that synchronises nothing writes no revision
   * and no event. A plan that refuses is journaled as rejected all the same,
   * so a refused escalation leaves its record.
   */
  readonly skipIfUnchanged?: boolean;
  /**
   * The commit's journal nonce, so the caller can ask `store.committed` whether
   * it landed after a lost reply. Kept across conflict retries, which insert
   * nothing; a nonce that already landed refuses the commit.
   */
  readonly nonce?: string;
}

export interface AccessService {
  readonly store: AccessStore;
  /** Every access write and every replication poll runs inside it. */
  readonly serialiser: MutationSerialiser;
  model(): AccessModel;
  snapshot(): WorkspacesSnapshot;
  mutate<R>(actor: ControlPrincipal | SystemActor, mutation: AccessMutation<R>, options?: MutateOptions): Promise<R>;
  /** Apply what the store committed since the model's revision, or reload it whole. Call inside `serialiser`. */
  refreshUnserialized(): Promise<void>;
  /** When the model last matched the store: at load, a commit, or a poll that found it current. */
  syncedAt(): number;
  /**
   * Follow the commits this replica makes, with the model before and after
   * each. Another replica's commits arrive by refresh and are not reported:
   * whoever commits a change carries out its consequences, once.
   */
  onCommit(listener: (change: AccessCommitChange) => void | Promise<void>): void;
  /**
   * How the configured identity providers synchronise role assignments, for
   * the IdP lock. Set once the providers file is read; until then no
   * assignment is locked.
   */
  configureIdentity(options: { readonly providerSync: ProviderSyncLookup }): void;
}

export interface AccessCommitChange {
  readonly before: AccessModel;
  readonly after: AccessModel;
}

export interface AccessServiceOptions {
  readonly store: AccessStore;
  readonly holder: AccessAuthorityHolder<WorkspacesState>;
  /** The model the holder was created with, from `loadAccessModel`. */
  readonly initial: AccessModel;
  /** The env minted secrets are verified under: the verifier root the request path uses. */
  readonly env: EnvSource;
  /** Absent means unaudited: embedders and tests that run no journal. */
  readonly coordinator?: MutationCoordinator;
  readonly serialiser?: MutationSerialiser;
  /**
   * Other replicas write the same store: each mutation first reads what they
   * committed since this replica last read it, so its first plan is made on
   * the store as it is rather than lose its commit to one it had not seen.
   */
  readonly shared?: boolean;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  /** A spend scope's lifetime counter now: the baseline a new `total` budget counts from. */
  readonly spendBaseline?: (scope: SpendScope) => number;
  /** Test seam: in place of `ACCESS_WRITE_CONFLICT_RETRY_MS`. */
  readonly writeConflictRetryMs?: number;
}

/** Read the whole store into a model; the boot path fails closed on any error here. */
export async function loadAccessModel(store: AccessStore, now: number): Promise<AccessModel> {
  const loaded = await store.load({ namespaces: ACCESS_NAMESPACES });
  return buildAccessModel({ storeId: loaded.storeId, revision: loaded.revision, keys: loaded.keys.map(keyRecordFromStored), entities: loaded.entities }, now);
}

/** Store and audit refusals in the control API's vocabulary; everything else passes through. */
function translate(error: unknown): unknown {
  if (error instanceof AuditDisabledError) return new AccessApiError('audit_disabled', 'auditing is off, so the control API is read-only');
  if (error instanceof AccessUniqueConflictError) return new AccessApiError('unique_conflict', `another ${error.kind} already holds that value`);
  // The reply says nothing about the store; the cause is kept for the operator log.
  if (error instanceof AccessStoreUnavailableError) return Object.assign(new AccessApiError('access_store_unavailable', 'the access store could not be read or written'), { cause: error });
  return error;
}

/** Who a record names as its creator (`createdBy`) when `actor` writes it. */
export function actorRef(actor: ControlPrincipal | SystemActor): ActorRef {
  const audit = auditActorFor(actor);
  return { kind: audit.kind, id: audit.publicId ?? null };
}

/**
 * The key-write actor, with the person behind an acting management key read
 * from its own stamp in the records the write is planned on, before it stages
 * anything: a key re-secreting itself is held by whoever presented its
 * secret. A stamp that names no person is not followed to the key it came
 * through, whose holder now may never have seen this key's secret.
 */
function keyActorFor(actor: ControlPrincipal | SystemActor, records: ReadonlyMap<string, AccessKeyRecord>): KeyWriteActor {
  if (actor.kind !== 'system') return keyWriteActorFor(actor, (keyId) => records.get(keyId)?.heldBy?.userId ?? null);
  return actor.leakReport === true ? { kind: 'system', leakReport: true } : { kind: 'system' };
}

/**
 * Whether a management key acts with a secret its last rotation superseded,
 * still in its grace window. The key's stamp names only who holds its
 * current secret, and nothing records who holds the old one.
 */
function presentsSupersededSecret(actor: ControlPrincipal | SystemActor, records: ReadonlyMap<string, AccessKeyRecord>): boolean {
  if (actor.kind !== 'management_key') return false;
  const live = liveSecrets(records.get(actor.keyId) ?? { secrets: [] });
  return live[live.length - 1]?.generation !== actor.generation;
}

/** Who a new secret is revealed to, as `assertKeyWrite` holds `heldBy` to it. */
function holderStamp(actor: KeyWriteActor, label: string | null): KeyHolder | null {
  if (actor.kind === 'master') return { userId: null, viaKeyId: null, label };
  if (actor.kind === 'principal') return { userId: actor.revealsTo, viaKeyId: actor.credentialKeyId, label };
  return null;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function matchesFilter(record: AccessKeyRecord, filter: TxKeyFilter): boolean {
  if (filter.includeRevoked !== true && record.status === 'revoked') return false;
  if (filter.type !== undefined && record.type !== filter.type) return false;
  if (filter.ownerUserId !== undefined && record.owner.userId !== filter.ownerUserId) return false;
  if (filter.workspaceId !== undefined && record.owner.workspaceId !== filter.workspaceId) return false;
  if (filter.heldByUserId !== undefined && record.heldBy?.userId !== filter.heldByUserId) return false;
  if (filter.createdBy !== undefined && (record.createdBy.kind !== filter.createdBy.kind || record.createdBy.id !== filter.createdBy.id)) return false;
  return true;
}

interface StagedTx<R> {
  readonly result: R;
  readonly ops: readonly AccessWriteOp[];
  readonly delta: AccessDelta;
  readonly effects: readonly (() => void | Promise<void>)[];
}

export function createAccessService(options: AccessServiceOptions): AccessService {
  const { store, holder, env } = options;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const serialiser = options.serialiser ?? createMutationSerialiser();
  const workspaceKinds = new Map(WORKSPACE_ENTITY_KINDS.map((spec) => [spec.kind, spec]));

  let model = options.initial;
  let providerSync: ProviderSyncLookup = () => undefined;
  const commitListeners: ((change: AccessCommitChange) => void | Promise<void>)[] = [];
  let syncedAt = clock();

  function publish(next: AccessModel): void {
    model = next;
    holder.swap(next.snapshot);
  }

  /** The transaction one plan stages into, over the model it was planned on. */
  function openTx(base: AccessModel, actor: ControlPrincipal | SystemActor, now: number, prefetched: ReadonlyMap<string, StoredEntity> = new Map()) {
    const stagedKeys = new Map<string, AccessKeyRecord | null>();
    const stagedEntities = new Map<string, StoredEntity | null>();
    const effects: (() => void | Promise<void>)[] = [];
    const adjustments: KeyAdjustment[] = [];
    const keyActor = keyActorFor(actor, base.records);
    const superseded = presentsSupersededSecret(actor, base.records);
    const createdBy = actorRef(actor);
    const intent = (action: KeyWriteAction) => ({ action, actor: keyActor });

    function currentKey(keyId: string): AccessKeyRecord | undefined {
      if (stagedKeys.has(keyId)) return stagedKeys.get(keyId) ?? undefined;
      return base.records.get(keyId);
    }

    /** Every key as staged, in the order a merge of the staged keys over the base's would give, without copying the base. */
    function* viewKeys(): Generator<AccessKeyRecord> {
      for (const [keyId, record] of base.records) {
        const staged = stagedKeys.get(keyId);
        if (staged === undefined) yield record;
        else if (staged !== null) yield staged;
      }
      for (const [keyId, record] of stagedKeys) {
        if (record !== null && !base.records.has(keyId)) yield record;
      }
    }

    function existing(keyId: string): AccessKeyRecord {
      const record = currentKey(keyId);
      if (record === undefined) throw new AccessApiError('not_found', `no key ${keyId}`);
      return record;
    }

    function actorKey(): AccessKeyRecord | null {
      if (actor.kind === 'management_key') return currentKey(actor.keyId) ?? null;
      if (actor.kind === 'user' && actor.via.method === 'pat') return currentKey(actor.via.keyId) ?? null;
      return null;
    }

    /**
     * The workspace's say on a write the foundation would make
     * (`validateKeyWrite`), and on a create the key's own budget from its
     * template; a system sweep never asks it.
     */
    function workspaceValidated(kind: KeyWriteRequest['kind'], before: AccessKeyRecord | undefined, proposed: AccessKeyRecord): { readonly record: AccessKeyRecord; readonly budget?: NewKeyBudget } {
      if (actor.kind === 'system') return { record: proposed };
      const outcome = validateKeyWrite(
        { kind, type: proposed.type, before, proposed, holderKeyCount: countHolderKeys(viewKeys(), proposed, now), actorKey: actorKey(), now },
        actor,
        base.snapshot.workspaces,
      );
      adjustments.push(...outcome.adjustments);
      return kind === 'create' && outcome.budget !== undefined ? { record: outcome.record, budget: outcome.budget } : { record: outcome.record };
    }

    function assertExtension(before: AccessKeyRecord | undefined, after: AccessKeyRecord): void {
      const value = after.extensions[WORKSPACES_NAMESPACE];
      if (value === undefined || sameJson(value, before?.extensions[WORKSPACES_NAMESPACE])) return;
      const problems = extensionProblems(value, KEY_EXTENSION_FIELDS, ROLE_IDS);
      if (problems.length > 0) throw new AccessApiError('validation_failed', problems.join('; '), { param: 'extension' });
    }

    /**
     * A new secret on a person's key is revealed to that person alone, as
     * `personalKeyHolder` names them. It is held here rather than at a route
     * so every writer meets it (an administrator, a management key, the master
     * key, an offboarding plan, a workspaces route). Anyone else offers it
     * secretless and its holder picks it up.
     *
     * A management key's superseded secret reveals none: its stamp would
     * name the key's new holder, or nobody, as the person shown it, so
     * whoever kept the old secret could plant a key, or take this one back,
     * that outlives them.
     */
    function assertRevealedToHolder(before: AccessKeyRecord | undefined, after: AccessKeyRecord, writer: KeyWriteActor): void {
      const highest = before === undefined ? -1 : highestGeneration(before);
      if (!after.secrets.some((secret) => secret.generation > highest)) return;
      if (superseded) throw new AccessApiError('permission_denied', 'this admin key has been rotated: its old secret, in its grace window, reveals no new secret; use its current secret');
      const holder = personalKeyHolder(after);
      if (holder === null || (writer.kind === 'principal' && writer.principalKind === 'user' && writer.userId === holder)) return;
      throw new AccessApiError('permission_denied', 'only the person who holds a personal key can see its secret; offer it secretless and they pick it up');
    }

    function stageKey(action: KeyWriteAction, before: AccessKeyRecord | undefined, after: AccessKeyRecord): void {
      assertExtension(before, after);
      assertKeyWrite(before, after, now, intent(action));
      assertRevealedToHolder(before, after, keyActor);
      stagedKeys.set(after.keyId, after);
    }

    /**
     * A revocation the system makes whoever the transaction's actor is: the
     * route already held the actor to what it did, and this is its consequence
     * (a leaver's own keys, a playground key whose session ended).
     */
    function systemRevoke(before: AccessKeyRecord, reason: 'owner_offboarded' | 'policy'): void {
      if (idempotent(before, 'revoke')) return;
      const secrets = before.secrets.map((secret) => (secret.verifier === null ? secret : { ...secret, verifier: null, retiredAt: now }));
      const after: AccessKeyRecord = { ...before, status: 'revoked', revokedAt: now, revokedReason: reason, secrets, updatedAt: now };
      assertKeyWrite(before, after, now, { action: 'revoke', actor: { kind: 'system' } });
      stagedKeys.set(before.keyId, after);
    }

    /**
     * The playground keys whose sessions this commit ends, revoked in it: a
     * session is bound to its person's status and `authEpoch` and to the
     * install's session epoch, and the session manager deletes the sessions
     * when one of those moves, so their keys end in the same commit rather
     * than living out their hour.
     *
     * A personal access token ends in that commit too, when the person's
     * `authEpoch` moves or everyone is signed out. It acts as the person with
     * no session behind it, so a token minted by whoever a reset or a sign-out
     * everywhere is meant to lock out would otherwise keep their access.
     * Disabling only pauses a token, as it does every key the person holds, so
     * that enabling them restores what they had. Inference keys stay: they
     * call models, not this control plane, and ending them on a routine
     * password change could stop running apps.
     */
    function endKeysOfEndedSessions(): void {
      const userPrefix = `${IDENTITY_NAMESPACE}/${IDENTITY_KINDS.user}/`;
      const settingsKey = identityRecordId(IDENTITY_KINDS.settings, SETTINGS_ID);
      const changedUsers: string[] = [];
      const signedOutUsers = new Set<string>();
      for (const key of stagedEntities.keys()) {
        if (!key.startsWith(userPrefix)) continue;
        const userId = key.slice(userPrefix.length);
        const before = base.identity.users.get(userId);
        const after = users.user(userId);
        if (before !== undefined && (after === undefined || after.status !== before.status || after.authEpoch !== before.authEpoch)) changedUsers.push(userId);
        if (before !== undefined && after !== undefined && after.status === before.status && after.authEpoch !== before.authEpoch) signedOutUsers.add(userId);
      }
      const everyone = stagedEntities.has(settingsKey)
        && settingsFromBody(base.entities.get(settingsKey)?.body).sessionEpoch !== users.settings().sessionEpoch;
      if (!everyone && changedUsers.length === 0) return;
      for (const record of playgroundKeysEndedAt(viewKeys(), { users: changedUsers, everyone }, now)) systemRevoke(record, 'policy');
      for (const record of viewKeys()) {
        if (isPersonalAccessToken(record) && (everyone || (record.owner.userId !== null && signedOutUsers.has(record.owner.userId)))) systemRevoke(record, 'policy');
      }
    }

    /**
     * The own budgets of every key this commit revokes or purges, ended in it,
     * whichever path staged the key's end (a revoke, offboarding, a leak
     * report, a playground session's end, a purge).
     */
    function endBudgetsOfEndedKeys(): void {
      for (const [keyId, after] of stagedKeys) if (after === null || after.status === 'revoked') limits.endKeyBudgets(keyId);
    }

    /** An action the transition table answers as a no-op writes nothing, and says so to the caller by not throwing. */
    function idempotent(record: AccessKeyRecord, action: KeyAction): boolean {
      return keyTransition(record, action, now).kind === 'idempotent';
    }

    function newSecret(record: Pick<AccessKeyRecord, 'type' | 'keyId'>, generation: number): { readonly token: string; readonly secret: KeySecret } {
      const { token } = mintAccessTokenFor(record.type === 'inference' ? 'ik' : 'mk', record.keyId);
      return { token, secret: { generation, format: 'v2', verifier: computeVerifier(token, env), createdAt: now, notAfter: null, retiredAt: null } };
    }

    /** The current secret enters grace (or retires now), and a new generation is issued. */
    function rotated(before: AccessKeyRecord, grace: RotationGrace): { readonly token: string; readonly secrets: readonly KeySecret[] } {
      // A management key stands on whoever holds its current secret, and its
      // old secret, in grace, lives on with the key in the new holder's
      // hands. So no grace is given while its holder can no longer use it
      // (not active, or no longer holding every grant it holds), which
      // re-secreting it lifts, nor, when the new secret goes to someone else,
      // one that outlasts a role the holder holds the key by. A personal
      // access token is re-secreted only from its owner's own session.
      const graceMs = ROTATION_GRACE_MS[grace];
      const holder = before.heldBy?.userId ?? null;
      if (before.type === 'management' && !isPersonalAccessToken(before) && graceMs > 0 && holder !== null) {
        const standing = secretHolderStanding(before, users.user(holder), users.assignments(holder), base.snapshot.workspaces, now);
        if (standing.suspended !== null) {
          throw new AccessApiError('validation_failed', 'this key\'s secret is held by someone who can no longer use it; rotate it with grace "now"', { param: 'grace' });
        }
        const handedOn = holderStamp(keyActor, null)?.userId !== holder;
        if (handedOn && standing.accessEndsAtMs !== null && now + graceMs > standing.accessEndsAtMs) {
          throw new AccessApiError('validation_failed', `this key's secret is held by someone whose access to what it can do ends ${iso(standing.accessEndsAtMs)}; rotate it with a grace that ends by then, or "now"`, { param: 'grace' });
        }
      }
      const live = liveSecrets(before);
      const current = live[live.length - 1];
      const { token, secret } = newSecret(before, highestGeneration(before) + 1);
      const secrets = before.secrets.map((old) => {
        if (old.generation !== current?.generation) return old;
        return graceMs === 0 ? { ...old, verifier: null, retiredAt: now } : { ...old, notAfter: now + graceMs };
      });
      return { token, secrets: [...secrets, secret] };
    }

    function withExtension(record: AccessKeyRecord, value: AccessJson | undefined): AccessKeyRecord['extensions'] {
      return value === undefined ? record.extensions : { ...record.extensions, [WORKSPACES_NAMESPACE]: value };
    }

    function workspaceKind<T>(spec: EntityKindSpec<T>): EntityKindSpec<T> {
      const declared = workspaceKinds.get(spec.kind);
      if (declared !== (spec as unknown as AnyEntityKindSpec)) throw new Error(`entity kind ${spec.kind} is not a workspaces kind`);
      return spec;
    }

    function currentEntity(ref: EntityRef): StoredEntity | undefined {
      const id = entityRecordId(ref);
      if (stagedEntities.has(id)) return stagedEntities.get(id) ?? undefined;
      return base.entities.get(id);
    }

    /**
     * A budget may target a key a record holds, and never a revoked one, whose budgets ended with it. A purged or
     * never-issued id takes none either: nothing could ever end it.
     */
    function assertKeyBudgetTarget(keyId: string): void {
      const record = currentKey(keyId);
      if (record?.status === 'revoked') throw new AccessApiError('key_revoked', 'this key is revoked, and its budgets ended with it');
      if (record === undefined) throw new AccessApiError('not_found', `no key ${keyId}`, { param: 'target.id' });
    }

    /**
     * Whether this writer's `budgets.manage` reaches the person a budget
     * binds: a workspace's admin reaches the people with a role there, the
     * install everyone (a purged person's budget only the install). Asked on
     * every write of a person's budget, create, change and delete alike, so a
     * delegate never lifts a cap the organisation set on someone outside
     * their reach; refused as the gate refuses a budget out of reach.
     */
    function reachesPerson(userId: string): boolean {
      if (actor.kind === 'system') return true;
      const user = users.user(userId);
      return user === undefined ? principalAllows(actor, 'budgets.manage', {}) : userReachWitness(actor, user, ['budgets.manage'], base.snapshot.workspaces, now) !== undefined;
    }
    function assertPersonBudgetReach(userId: string): void {
      if (!reachesPerson(userId)) throw new AccessApiError('not_found', 'not found');
    }

    /**
     * A new person's budget may target someone who is or was signed up, and
     * not one deprovisioned; within a workspace that is there and not
     * archived. A person out of the writer's reach is answered as no one,
     * before anything about their account is said.
     */
    function assertPersonBudgetTarget(userId: string, workspaceId: string | null, reach: boolean): void {
      const user = users.user(userId);
      if (user === undefined || (reach && !reachesPerson(userId))) throw new AccessApiError('not_found', `no person ${userId}`, { param: 'target.id' });
      if (user.status === 'deprovisioned') throw new AccessApiError('validation_failed', 'this person is deprovisioned, so a budget would bind nothing', { param: 'target.id' });
      if (workspaceId !== null) assertBudgetWorkspace(workspaceId);
    }

    /** A new budget within a workspace (a person's or a model's) needs one that is there and not archived. */
    function assertBudgetWorkspace(workspaceId: string): void {
      // As staged, else as the model has it: the Default workspace is there without a record.
      const staged = currentEntity({ namespace: WORKSPACES_NAMESPACE, kind: WORKSPACE_KIND.kind, id: workspaceId });
      const status = staged === undefined ? base.snapshot.workspaces.workspaces.get(workspaceId)?.status : staged.deletedAt === null ? staged.status : undefined;
      if (status === undefined || status === null) throw new AccessApiError('not_found', `no workspace ${workspaceId}`, { param: 'target.within' });
      if (status === 'archived') throw new AccessApiError('validation_failed', 'this workspace is archived; restore it before setting budgets in it', { param: 'target.within' });
    }

    const limitsPrefix = `${LIMITS_NAMESPACE}/`;
    /**
     * A `limits` record as staged, else as the model holds it, else as the
     * mutation prefetched it (a kind the model leaves out, such as a channel's
     * sealed record). A staged removal is checked first, so it never reads
     * back as the record it removed.
     */
    function currentLimitsEntity(kind: string, id: string): StoredEntity | undefined {
      const key = entityRecordId({ namespace: LIMITS_NAMESPACE, kind, id });
      if (stagedEntities.has(key)) return stagedEntities.get(key) ?? undefined;
      return base.entities.get(key) ?? prefetched.get(key);
    }
    const limits = createLimitsTx({
      now,
      actor,
      assertKeyBudgetTarget,
      assertPersonBudgetTarget,
      assertPersonBudgetReach,
      assertBudgetWorkspace,
      ...(options.spendBaseline === undefined ? {} : { baseline: options.spendBaseline }),
      staging: {
        current: currentLimitsEntity,
        list: (kind) => {
          const merged = new Map<string, StoredEntity>();
          for (const [id, entity] of base.entities) if (entity.namespace === LIMITS_NAMESPACE && entity.kind === kind) merged.set(id, entity);
          for (const [id, entity] of prefetched) if (entity.namespace === LIMITS_NAMESPACE && entity.kind === kind && !merged.has(id)) merged.set(id, entity);
          for (const [id, entity] of stagedEntities) {
            if (!id.startsWith(`${limitsPrefix}${kind}/`)) continue;
            if (entity === null) merged.delete(id);
            else merged.set(id, entity);
          }
          return [...merged.values()];
        },
        put: (draft) => {
          const before = currentLimitsEntity(draft.kind, draft.id);
          stagedEntities.set(entityRecordId(draft), { ...draft, createdAt: before?.createdAt ?? iso(now), updatedAt: iso(now), recordRevision: before?.recordRevision ?? 0 });
        },
        remove: (kind, id) => {
          stagedEntities.set(entityRecordId({ namespace: LIMITS_NAMESPACE, kind, id }), null);
        },
      },
    });

    const users = createIdentityTx({
      base,
      staged: stagedEntities,
      prefetched,
      actor,
      actorRef: createdBy,
      now,
      providerSync: (providerId) => providerSync(providerId),
    });

    const scim = createScimTx({ base: base.entities, staged: stagedEntities, now });

    const tx: FoundationAccessTx = {
      now,
      actor,
      scim,
      pricing: limits.pricing,
      revision: base.revision,
      snapshot: () => base.snapshot,
      get adjustments() {
        return [...adjustments];
      },
      users,
      entities: {
        put<T>(spec: EntityKindSpec<T>, id: string, value: T): void {
          workspaceKind(spec);
          if (!isEntityId(spec.idPrefix, id)) throw new AccessApiError('validation_failed', `a ${spec.kind} id is ${spec.idPrefix}_<ULID>`, { param: 'id' });
          const body = spec.serialize(value);
          if (Buffer.byteLength(JSON.stringify(body), 'utf8') > spec.maxBodyBytes) {
            throw new AccessApiError('validation_failed', `a ${spec.kind} record is at most ${spec.maxBodyBytes} bytes`);
          }
          const paired = grantShapedPaths(body, ROLE_IDS);
          if (paired.length > 0) throw new AccessApiError('validation_failed', `${spec.kind} ${paired.join(', ')} pairs a person with a role; roles live only in role assignments`);
          const ref = { namespace: WORKSPACES_NAMESPACE, kind: spec.kind, id };
          const before = currentEntity(ref);
          stagedEntities.set(entityRecordId(ref), {
            ...ref,
            uniqueKey: spec.uniqueKey?.(value) ?? null,
            parentId: null,
            status: spec.status?.(value) ?? null,
            body,
            createdAt: before?.createdAt ?? iso(now),
            updatedAt: iso(now),
            deletedAt: null,
            recordRevision: before?.recordRevision ?? 0,
          });
        },
      },
      keys: {
        get: (keyId) => currentKey(keyId),
        list: (filter) => {
          const found: AccessKeyRecord[] = [];
          for (const record of viewKeys()) if (matchesFilter(record, filter)) found.push(record);
          return found;
        },
        create(draft: KeyDraft, createOptions: Parameters<FoundationKeyOps['create']>[1] = {}) {
          const secretless = createOptions.secretless === true;
          const id = createOptions.keyId ?? generateKeyId(now);
          if (!isKeyId(id)) throw new AccessApiError('validation_failed', 'a key id is a ULID', { param: 'keyId' });
          if (currentKey(id) !== undefined) throw new AccessApiError('unique_conflict', `key ${id} already exists`, { param: 'keyId' });
          const first = secretless ? undefined : newSecret({ type: draft.type, keyId: id }, 0);
          const grants = draft.type === 'management'
            ? draft.grants !== undefined && draft.grants !== null
              ? canonicalGrants(draft.grants)
              : draft.preset !== undefined && draft.preset !== null
                ? expandPreset(draft.preset, {}, { personal: draft.owner.kind === 'personal' })
                : null
            : null;
          const proposed: AccessKeyRecord = {
            keyId: id,
            type: draft.type,
            name: draft.name,
            description: draft.description ?? null,
            status: 'active',
            owner: draft.owner,
            createdAt: now,
            createdBy,
            updatedAt: now,
            expiresAt: draft.expiresAt,
            disabledAt: null,
            revokedAt: null,
            revokedReason: null,
            allowedModels: draft.type === 'inference' ? (draft.allowedModels ?? null) : null,
            allowedProviders: draft.type === 'inference' ? (draft.allowedProviders ?? null) : null,
            grants,
            preset: draft.type === 'management' ? (draft.preset ?? null) : null,
            limits: draft.limits ?? { rpm: null },
            tags: draft.tags ?? [],
            extensions: draft.extension === undefined ? {} : { [WORKSPACES_NAMESPACE]: draft.extension },
            secrets: first === undefined ? [] : [first.secret],
            heldBy: first === undefined ? null : holderStamp(keyActor, draft.heldByLabel ?? null),
            recordRevision: 0,
          };
          const { record, budget } = workspaceValidated('create', undefined, proposed);
          assertExtension(undefined, record);
          assertKeyWrite(undefined, record, now, { action: 'create', actor: keyActor });
          assertRevealedToHolder(undefined, record, keyActor);
          stagedKeys.set(record.keyId, record);
          // Staged with the key, so the two commit (or not) together.
          if (budget !== undefined) limits.newKeyBudget(record.keyId, budget);
          return { keyId: record.keyId, token: first?.token ?? null };
        },
        issueFirstSecret(keyId, pickup = {}) {
          const before = existing(keyId);
          const { token, secret } = newSecret(before, 0);
          const proposed = {
            ...before,
            secrets: [secret],
            heldBy: holderStamp(keyActor, null),
            extensions: withExtension(before, pickup.extension),
            updatedAt: now,
          };
          stageKey('issue_first_secret', before, workspaceValidated('issue_first_secret', before, proposed).record);
          return { token };
        },
        rotate(keyId, rotation) {
          const before = existing(keyId);
          const { token, secrets } = rotated(before, rotation.grace);
          const proposed = { ...before, secrets, heldBy: holderStamp(keyActor, before.heldBy?.label ?? null), updatedAt: now };
          stageKey('rotate', before, workspaceValidated('rotate', before, proposed).record);
          return { token };
        },
        update(keyId, patch: FoundationKeyPatch) {
          const before = existing(keyId);
          const { extension, ...fields } = patch;
          const proposed: AccessKeyRecord = { ...before, ...fields, extensions: withExtension(before, extension), updatedAt: now };
          const after = workspaceValidated('update', before, proposed).record;
          // A patch that names only what the key already holds changes
          // nothing and writes nothing.
          if (keyRecordUnchanged(before, after)) return;
          stageKey('update', before, after);
        },
        revoke(keyId, reason: RevokeReason) {
          const before = existing(keyId);
          if (idempotent(before, 'revoke')) return;
          const secrets = before.secrets.map((secret) => (secret.verifier === null ? secret : { ...secret, verifier: null, retiredAt: now }));
          stageKey('revoke', before, { ...before, status: 'revoked', revokedAt: now, revokedReason: reason, secrets, updatedAt: now });
        },
        transfer(keyId, owner: KeyOwner, rotation) {
          const before = existing(keyId);
          const { token, secrets } = rotated(before, rotation.grace);
          const proposed = { ...before, owner, secrets, heldBy: holderStamp(keyActor, null), updatedAt: now };
          stageKey('transfer', before, workspaceValidated('transfer', before, proposed).record);
          return { token };
        },
        disable(keyId) {
          const before = existing(keyId);
          if (idempotent(before, 'disable')) return;
          stageKey('disable', before, { ...before, status: 'disabled', disabledAt: now, updatedAt: now });
        },
        enable(keyId) {
          const before = existing(keyId);
          if (idempotent(before, 'enable')) return;
          stageKey('enable', before, { ...before, status: 'active', disabledAt: null, updatedAt: now });
        },
        retireSecret(keyId, generation) {
          const before = existing(keyId);
          const target = before.secrets.find((secret) => secret.generation === generation && secret.verifier !== null);
          if (target === undefined) throw new AccessApiError('not_found', `key ${keyId} has no live secret generation ${generation}`);
          const secrets = before.secrets.map((secret) => (secret === target ? { ...secret, verifier: null, retiredAt: now } : secret));
          stageKey('retire_secret', before, { ...before, secrets, updatedAt: now });
        },
        revokeForOffboarding(keyId) {
          systemRevoke(existing(keyId), 'owner_offboarded');
        },
        retirePlaygroundKey(keyId) {
          const before = existing(keyId);
          if (!isPlaygroundKey(before)) throw new AccessApiError('invalid_transition', `key ${keyId} is not a playground key`);
          systemRevoke(before, 'policy');
        },
        purge(keyId) {
          const before = existing(keyId);
          assertKeyPurge(before, now);
          stagedKeys.set(keyId, null);
        },
      },
      budgets: limits.budgets,
      alertChannels: limits.alertChannels,
      alertSlackApp: limits.alertSlackApp,
      identity: identityTxView(users),
      afterCommit(effect) {
        effects.push(effect);
      },
    };

    /** The batch the plan staged, and the records as they will read once it commits. */
    function finish<R>(result: R): StagedTx<R> {
      users.finalize();
      endKeysOfEndedSessions();
      endBudgetsOfEndedKeys();
      const ops: AccessWriteOp[] = [];
      const keys: AccessKeyRecord[] = [];
      const purgedKeys: string[] = [];
      for (const [keyId, after] of stagedKeys) {
        const before = base.records.get(keyId);
        if (after === null) {
          if (before === undefined) continue;
          ops.push({ op: 'purge_key', keyId, expectedRevision: before.recordRevision });
          purgedKeys.push(keyId);
          continue;
        }
        ops.push({ op: 'put_key', key: keyRecordToStored(after), expectedRevision: before?.recordRevision ?? null });
        keys.push({ ...after, recordRevision: (before?.recordRevision ?? 0) + 1 });
      }
      const entities: StoredEntity[] = [];
      const purgedEntities: EntityRef[] = [];
      for (const [id, after] of stagedEntities) {
        const before = base.entities.get(id) ?? prefetched.get(id);
        if (after === null) {
          if (before === undefined) continue;
          ops.push({ op: 'purge_entity', namespace: before.namespace, kind: before.kind, id: before.id, expectedRevision: before.recordRevision });
          purgedEntities.push({ namespace: before.namespace, kind: before.kind, id: before.id });
          continue;
        }
        const { recordRevision: _planned, ...entity } = after;
        ops.push({ op: 'put_entity', entity, expectedRevision: before?.recordRevision ?? null });
        entities.push({ ...entity, recordRevision: (before?.recordRevision ?? 0) + 1 });
      }
      return { result, ops, delta: { revision: base.revision, keys, purgedKeys, entities, purgedEntities }, effects };
    }

    return { tx, finish };
  }

  async function reload(): Promise<void> {
    publish(await loadAccessModel(store, clock()));
  }

  async function refreshUnserialized(): Promise<void> {
    const current = await store.revision();
    if (current.storeId !== model.storeId) {
      // The database was replaced: read it whole, as boot does.
      await reload();
    } else if (current.revision !== model.revision) {
      const changes = await store.changesSince(model.revision, { namespaces: ACCESS_NAMESPACES });
      if ('reset' in changes) {
        await reload();
      } else {
        publish(applyAccessDelta(model, {
          revision: changes.revision,
          keys: changes.keys.map(keyRecordFromStored),
          purgedKeys: changes.purgedKeys,
          entities: changes.entities,
          purgedEntities: changes.purgedEntities,
        }, clock()));
      }
    }
    syncedAt = clock();
  }

  /** The out-of-snapshot records a mutation reads, as the store has them now; a deleted one is absent. */
  async function prefetch(refs: readonly EntityRef[] | undefined): Promise<ReadonlyMap<string, StoredEntity>> {
    const found = new Map<string, StoredEntity>();
    for (const ref of refs ?? []) {
      const entity = await store.getEntity(ref.namespace, ref.kind, ref.id);
      if (entity !== undefined && entity.deletedAt === null) found.set(entityRecordId(ref), entity);
    }
    return found;
  }

  async function attempt<R>(actor: ControlPrincipal | SystemActor, mutation: AccessMutation<R>, mutateOptions: MutateOptions): Promise<R> {
    const base = model;
    const nonce = mutateOptions.nonce ?? randomUUID();
    const now = clock();
    const prefetched = await prefetch(mutation.prefetch);
    let staged: StagedTx<R> | undefined;
    let candidate: AccessModel | undefined;
    let committed: AccessCommitResult | undefined;
    let landed: AccessCommitChange | undefined;

    if (mutateOptions.skipIfUnchanged === true) {
      // A dry plan: nothing to write means nothing to journal. A refusal is
      // not nothing: the plan below refuses again, and is journaled as any
      // refused change is.
      const { tx, finish } = openTx(base, actor, now, prefetched);
      let dry: StagedTx<R> | undefined;
      try {
        dry = finish(mutation.plan(tx));
      } catch {
        dry = undefined;
      }
      if (dry !== undefined && dry.ops.length === 0) return dry.result;
    }

    const prepare = (): StagedTx<R> => {
      const { tx, finish } = openTx(base, actor, now, prefetched);
      staged = finish(mutation.plan(tx));
      // Built before anything is persisted: a write the snapshot cannot hold is refused here.
      candidate = applyAccessDelta(base, staged.delta, now);
      return staged;
    };
    const persist = async (planned: StagedTx<R>): Promise<void> => {
      // Held to the revision the plan read, not only to the records it
      // writes: a commit another replica made since, unseen here, refuses
      // this one, and `mutate` plans it again over that commit.
      if (planned.ops.length > 0) committed = await store.commit(nonce, planned.ops, { plannedOn: { storeId: base.storeId, revision: base.revision } });
      await mutation.persist?.(planned.result);
    };
    const activate = (): void => {
      if (committed === undefined || candidate === undefined) return;
      // The commit landed on the base revision, so the candidate is exactly
      // the store at the revision the commit reports.
      const next = restampAccessModel(candidate, committed.revision);
      publish(next);
      landed = { before: base, after: next };
      syncedAt = clock();
    };

    if (options.coordinator === undefined) {
      const planned = prepare();
      await persist(planned);
      activate();
    } else {
      const audit = mutateOptions.auditActor ?? auditActorFor(actor);
      const changedFields = typeof mutation.changedFields === 'function' ? mutation.changedFields(base) : mutation.changedFields;
      await options.coordinator.runMutation(
        {
          action: mutation.action as ControlAuditAction,
          source: mutateOptions.source ?? 'control_http',
          actor: {
            kind: audit.kind,
            authMethod: audit.authMethod,
            ...(audit.principal === undefined ? {} : { principal: audit.principal }),
            ...(audit.publicId === undefined ? {} : { publicId: audit.publicId }),
            ...(audit.credentialId === undefined ? {} : { credentialId: audit.credentialId }),
          },
          resource: mutation.resource as ControlEventResource,
          ...(changedFields === undefined ? {} : { changedFields: changedFields as readonly ControlChangedField[] }),
          ...(mutation.scope === undefined ? {} : { scope: mutation.scope }),
          beforeRevision: accessBeforeRevision(base.storeId, base.revision),
          candidateRevision: accessCandidateRevision(base.storeId, nonce),
          ...(mutateOptions.requestId === undefined ? {} : { requestId: mutateOptions.requestId }),
          ...(mutation.correlationId === undefined ? {} : { correlationId: mutation.correlationId }),
          ...(mutation.reasonCode === undefined ? {} : { reasonCode: mutation.reasonCode }),
          ...(mutation.staged === undefined ? {} : { staged: mutation.staged }),
        },
        { prepare, persist, activate },
      );
    }
    const done = staged as StagedTx<R> | undefined;
    if (done === undefined) throw new Error('an access mutation completed without a plan');
    for (const effect of done.effects) {
      void Promise.resolve().then(effect).catch((error: unknown) => warn(`[tokedex] an access mutation's follow-up failed: ${describeError(error)}`));
    }
    const change = landed as AccessCommitChange | undefined;
    if (change !== undefined) {
      for (const listener of commitListeners) {
        void Promise.resolve().then(() => listener(change)).catch((error: unknown) => warn(`[tokedex] a follower of access commits failed: ${describeError(error)}`));
      }
    }
    return done.result;
  }

  return {
    store,
    serialiser,
    model: () => model,
    snapshot: () => model.snapshot,
    async mutate(actor, mutation, mutateOptions = {}) {
      let acting = actor;
      let authority = requestAuthorities.get(actor);
      let giveUpAt: number | undefined;
      for (let retry = 0; ; retry += 1) {
        try {
          return await serialiser.run(async () => {
            // Already inside the serialiser, so read here rather than through
            // a replication poll. A first read that fails changes nothing: the
            // commit is still held to the revision its plan was made on. A
            // retry must read the commit it lost to, so a read that fails
            // refuses it.
            if (retry > 0) {
              await refreshUnserialized().catch((refresh: unknown) => {
                throw translate(refresh);
              });
            } else if (options.shared === true) {
              await refreshUnserialized().catch(() => undefined);
            }
            // A session can expire or be deleted while queued without moving
            // the access model. Judge it inside this serialized boundary too.
            if (authority?.recheckOnMutation === true) {
              acting = await authority.reauthorize(model);
              authority = requestAuthorities.get(acting);
            }
            // A commit landed since the gate judged the caller, here or read
            // from another replica: judged again on what the plan will read.
            while (authority !== undefined && model !== authority.judgedOn) {
              acting = await authority.reauthorize(model);
              authority = requestAuthorities.get(acting);
            }
            return await attempt(acting, mutation, mutateOptions);
          });
        } catch (error) {
          if (!(error instanceof AccessRecordConflictError)) throw translate(error);
        }
        giveUpAt ??= performance.now() + (options.writeConflictRetryMs ?? ACCESS_WRITE_CONFLICT_RETRY_MS);
        if (retry >= ACCESS_WRITE_CONFLICT_RETRIES && performance.now() >= giveUpAt) {
          throw new AccessApiError('write_conflict', 'a concurrent write kept winning; re-read and retry');
        }
        // Outside the serialiser: this replica's polls and other writes go on meanwhile.
        await conflictPause(retry);
      }
    },
    refreshUnserialized,
    syncedAt: () => syncedAt,
    onCommit(listener) {
      commitListeners.push(listener);
    },
    configureIdentity(identity) {
      providerSync = identity.providerSync;
    },
  };
}
