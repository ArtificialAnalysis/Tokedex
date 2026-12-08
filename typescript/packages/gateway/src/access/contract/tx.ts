// The transaction a plan stages its writes into, and the mutation that runs
// one: the shape the workspaces routes write through and the service
// implements. Every write lands in one access-store commit, audited as one
// control event, after the foundation has held it to every invariant.

import type { AccessJson, EntityRef } from '@tokedex/ports';
import type { ControlStagedChange } from '@tokedex/gateway-dashboard/control-events';
import type { AccessSnapshot, GrantStatement, KeyOwner, KeyType } from '../../auth/access-types.js';
import type { ChangeReasonCode } from './audit.js';
import type { BudgetDefinition, BudgetDraft, BudgetTarget, BudgetWindow } from './budgets.js';
import type { EntityKindSpec } from './entities.js';
import type { EntityId } from './ids.js';
import type { RoleAssignment, UserId } from './identity.js';
import type { AccessKeyRecord, ActorRef, KeyLimits, RevokeReason, RotationGrace } from './keys.js';
import type { ControlPrincipal, SystemActor } from './principals.js';

/** What a plan supplies to create a key; the foundation fills in identity, clock, status, secret and holder. */
export interface KeyDraft {
  readonly type: KeyType;
  readonly name: string;
  readonly description?: string | null;
  readonly owner: KeyOwner;
  /** null = never, chosen explicitly; a personal access token must expire. */
  readonly expiresAt: number | null;
  readonly allowedModels?: readonly string[] | null;
  readonly allowedProviders?: readonly string[] | null;
  readonly grants?: readonly GrantStatement[] | null;
  readonly preset?: string | null;
  readonly limits?: KeyLimits;
  readonly tags?: readonly string[];
  /** The key's `extensions.workspaces`; declared fields only. */
  readonly extension?: AccessJson;
  /** An operator note stamped into `heldBy.label` with the revealing principal. */
  readonly heldByLabel?: string | null;
}

/**
 * What an update may change. Never the owner: a key stays in the workspace it
 * was minted in, and changes holder only by `transfer`, which rotates the
 * secret the old holder has seen.
 */
export type KeyPatch = Partial<Pick<AccessKeyRecord, 'name' | 'description' | 'tags' | 'expiresAt' | 'allowedModels' | 'allowedProviders' | 'limits'>> & {
  readonly extension?: AccessJson;
};

/** Every present field must match; an empty filter lists every key. */
export interface TxKeyFilter {
  readonly type?: KeyType;
  readonly ownerUserId?: string;
  readonly workspaceId?: string;
  readonly heldByUserId?: string;
  readonly createdBy?: ActorRef;
  /** Include revoked tombstones; default false. */
  readonly includeRevoked?: boolean;
}

/**
 * One access-store commit, audited as one control event. A plan stages
 * writes synchronously against the snapshot the mutation was planned on; the
 * service then runs every invariant before persisting, and the commit lands
 * only while the store is still at `revision`. If another replica's commit
 * moved it meanwhile, nothing is written and the service plans the mutation
 * again over the store as it now is, after a short random pause. It answers
 * `write_conflict` once five seconds have passed since its first loss and it
 * has been planned again at least eight times. So whatever a plan holds
 * across records (a cap on someone's keys, a review, no account existing
 * yet) holds in the store, not only in the snapshot it read.
 *
 * Every key operation runs the workspaces `validateKeyWrite` (with the
 * matching `KeyWriteRequest.kind`) and then `assertKeyWrite` under the
 * transaction's actor, so a plan is held to exactly the rules an HTTP caller
 * is, including scope: a mutation cannot reach a key its principal could not.
 * A token is returned only to `plan`, and a route that returns it must
 * declare `reveals` on its row.
 */
export interface AccessTx {
  readonly now: number;
  readonly actor: ControlPrincipal | SystemActor;
  /** The store revision this transaction was planned on, and the only one it commits on; a review digest binds to it. */
  readonly revision: number;
  /** The snapshot being planned on, before this transaction's own writes. */
  snapshot(): AccessSnapshot;
  /** The workspaces namespace only. */
  readonly entities: {
    put<T>(spec: EntityKindSpec<T>, id: string, value: T): void;
  };
  readonly keys: {
    get(keyId: string): AccessKeyRecord | undefined;
    /** Keys of the planned-on snapshot with this transaction's staged writes applied. */
    list(filter: TxKeyFilter): readonly AccessKeyRecord[];
    /**
     * Mint a key. `secretless` makes an offer awaiting its holder's pickup
     * (token null). A key minted from a template with a budget gets that
     * budget as its own in this transaction (`KeyWriteValidation.budget`).
     */
    create(draft: KeyDraft, options?: { readonly secretless?: boolean }): {
      readonly keyId: string;
      readonly token: string | null;
    };
    /** The compare-and-set on the first generation; only the key's holder may pick it up. */
    issueFirstSecret(keyId: string, options?: { readonly extension?: AccessJson }): { readonly token: string };
    rotate(keyId: string, options: { readonly grace: RotationGrace }): { readonly token: string };
    update(keyId: string, patch: KeyPatch): void;
    /**
     * The key's own budgets (target `{ kind: 'key', id }`) end in the same
     * commit, as they do whatever revokes or purges a key; the spend they
     * counted stays in the ledger.
     */
    revoke(keyId: string, reason: RevokeReason): void;
    /** Holder change plus rotation with grace; the key id, usage and continuations stay. Never a personal access token. */
    transfer(keyId: string, owner: KeyOwner, options: { readonly grace: RotationGrace }): { readonly token: string };
  };
  /**
   * Held to `authorizeBudgetWrite` for a principal actor: ceilings apply to
   * every write, and a delete is ∞. `policy` marks a policy route's write,
   * the only kind that may set the org's, a workspace's or a per-key default
   * budget.
   *
   * A key's budget is refused for a revoked key (`key_revoked`) and for an id
   * no key holds (`not_found`), checked against this transaction's snapshot.
   * The commit lands only on that snapshot's revision, so a budget and a
   * revocation or purge of its key made on two replicas at once never both
   * commit unseen: whichever lands second is planned again over the first,
   * and is refused or ends the budget with the key.
   */
  readonly budgets: {
    get(target: BudgetTarget, window: BudgetWindow): BudgetDefinition | undefined;
    put(draft: BudgetDraft, options?: { readonly policy?: boolean }): EntityId<'bud'>;
    remove(budgetId: EntityId<'bud'>, options?: { readonly policy?: boolean }): void;
  };
  /**
   * Foundation-owned role assignments, removed through the foundation's own
   * checks: the subset rule against the transaction's actor, the last-admin
   * rule and the IdP lock (`role_managed_by_idp`).
   */
  readonly identity: {
    readonly assignments: {
      list(userId: UserId): readonly RoleAssignment[];
      remove(assignmentId: EntityId<'rol'>): void;
    };
    readonly invites: {
      /**
       * Revokes an invite that is still pending. Invites are not in the
       * snapshot, so only one the mutation prefetched (`Mutation.prefetch`)
       * is known here; any other, and one already used or revoked, is left
       * as it is.
       */
      revoke(inviteId: string): void;
    };
  };
  /** Runs after a successful commit, e.g. ending a user's sessions. */
  afterCommit(effect: () => void | Promise<void>): void;
}

export interface KeyAdjustment {
  readonly field: string;
  readonly from: AccessJson;
  readonly to: AccessJson;
  readonly reason: string;
}

/**
 * On a create, `validateKeyWrite` holds a person's key to `PRINCIPAL_CAPS`
 * and, on their own mint, to `SelfServePolicy.maxKeys`, against
 * `holderKeyCount`, so a key preview that runs it refuses what the mint
 * would. It uses the acting key for a rule of its own (an admin key that may
 * not outlive the key that minted it).
 */
export interface KeyWriteRequest {
  readonly kind: 'create' | 'update' | 'rotate' | 'transfer' | 'issue_first_secret';
  readonly type: KeyType;
  readonly before: AccessKeyRecord | undefined;
  /** What the foundation would write before its workspace has its say. */
  readonly proposed: AccessKeyRecord;
  /** Usable keys (neither revoked nor expired) of this type the proposed holder holds besides this one (`countHolderKeys`). */
  readonly holderKeyCount: number;
  /** The management key or personal access token acting, when the actor is one. */
  readonly actorKey: AccessKeyRecord | null;
  /** The write's clock, which judges whose roles are live: the workspaces state carries none. */
  readonly now: number;
}

/** A new key's own budget, from the template it was minted from. */
export interface NewKeyBudget {
  readonly window: BudgetWindow;
  readonly limitNanoUsd: number;
}

/**
 * `validateKeyWrite` may clamp a write (the adjustments are echoed in the
 * response) and refuse anything by throwing an `AccessApiError`; the
 * foundation re-runs every invariant on the result, so an adjustment can never
 * produce a key the foundation would refuse. Rotation, transfer and pickup
 * reach it too, so a paused workspace can refuse them.
 */
export interface KeyWriteValidation {
  readonly record: AccessKeyRecord;
  readonly adjustments: readonly KeyAdjustment[];
  /**
   * On a create only: the key's own budget, which the foundation stages in
   * the same transaction as the key. It stacks with every budget the policy
   * sets and never replaces a per-key default, so it needs no authority
   * beyond the mint.
   */
  readonly budget?: NewKeyBudget;
}

/** A change a workspaces route makes, planned into one transaction and journaled as one event. */
export interface Mutation<R> {
  /** From the workspaces audit block. */
  readonly action: string;
  readonly resource: { readonly type: string; readonly id: string };
  readonly changedFields?: readonly string[];
  readonly scope?: { readonly workspaceId: string | null };
  /** Recorded as the event's correlation id, e.g. the digest of the review this mutation applies. */
  readonly correlationId?: string;
  /**
   * Why a change no principal asked for directly was made (an identity
   * provider's sync, a key revoked on a leak report), recorded on the
   * committed event.
   */
  readonly reasonCode?: ChangeReasonCode;
  /**
   * Records the snapshot does not hold (invites) that the plan rewrites,
   * read from the store before every attempt, so a rewrite commits only over
   * the revision it read.
   */
  readonly prefetch?: readonly EntityRef[];
  /** The commit's journal nonce, when the caller must ask `committed(nonce)` later; otherwise the service makes one. */
  readonly nonce?: string;
  /** The staged change this commit applies, recorded on its events. */
  readonly staged?: ControlStagedChange;
  plan(tx: AccessTx): R;
}
