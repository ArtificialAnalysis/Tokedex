import type { WorkspacesSnapshot } from './state.js';
import type { AccessKeyRecord, ControlPrincipal, ScopeFilterResult, Mutation, SpendReader, AccessTx, ModelCatalogue, AccessJson } from '../contract/index.js';
import type { Context } from 'hono';
import type { BindingWorkspaces } from './identity.js';
import type { EntityRef } from '@tokedex/ports';
import type { AccessReview } from './review.js';
import type { IdpBinding } from './model.js';

/**
 * What the workspaces routes are handed by the control plane that mounts
 * them: the model the gate authorized against, and the gate's own decision
 * for each request. They register handlers only, never middleware: the gate
 * refuses a request no row matches, and the route coverage test holds every
 * handler to a row.
 */
export interface WorkspaceRouteContext {
  snapshot(): WorkspacesSnapshot;
  /**
   * Every key record of the model `snapshot()` was built from, revoked
   * tombstones included: what a review reads to say which keys a change
   * would narrow, since a snapshot entry folds a key's own model list and
   * rate into its workspace's layers and drops revoked keys.
   */
  keys(): readonly AccessKeyRecord[];
  /** One record of that model, revoked or not; a lookup, where `keys()` copies them all. */
  key(keyId: string): AccessKeyRecord | undefined;
  /** The principal the single gate resolved for this request. */
  principal(c: Context): ControlPrincipal;
  /**
   * The row filter the gate computed for a `list` row: exactly the rows a
   * read of each one would admit, so the handler shows only those. A scoped
   * reader reaches the row only when it `filtersRows`. `none` for any other
   * row, so a handler that reads it where it should not shows nothing.
   */
  listFilter(c: Context): ScopeFilterResult;
  mutate<R>(c: Context, mutation: Mutation<R>): Promise<R>;
  /** Ledger and budget reads, scoped and redacted for this request's principal. */
  spend(c: Context): SpendReader;
  /** The ids the providers file configures, whether or not SSO runs: what a new or changed binding may name. */
  identityProviders(): readonly string[];
  /**
   * Applies changed bindings to the people a provider provisions with their
   * groups over SCIM, in the change's own commit, from the workspaces as it
   * writes them: their roles and group default budgets move now, not at their
   * next sign-in. Answers what to report once the change commits.
   */
  syncProvisioned?(tx: AccessTx, workspaces: BindingWorkspaces): () => void;
  /**
   * The group keys a provider pushed over SCIM, each with that group's
   * current display name, when its pushed groups decide roles; undefined for
   * any other provider, whose bindings match the groups in its tokens instead.
   */
  pushedGroups?(providerId: string): ReadonlyMap<string, string> | undefined;
  /**
   * The models the gateway serves, as the mint checks a key's `allowedModels`
   * against them, what serves each (`reach`) and the providers it routes to,
   * for a workspace's availability; undefined before one loads.
   */
  catalogue(workspaceId?: string): (ModelCatalogue & { readonly reach?: readonly ModelReach[]; readonly providers?: readonly ProviderReach[] }) | undefined;
  /**
   * What each reviewed deployment costs now, by id, read once per request:
   * the price a workspace's readers see of the models they can call. Absent
   * where the gateway keeps no price list.
   */
  deploymentPrices?(): (deploymentId: string) => DeploymentPrice | undefined;
  /** The invites still pending and unexpired that hand out a role in the workspace, in id order: what an archive or a restore revokes. */
  pendingInvitesInto(workspaceId: string): Promise<readonly PendingInviteRef[]>;
  now(): number;
}

/** One model a key may name, and what serves it: the providers its deployments call, those ready now, and whether it can serve. */
export interface ModelReach {
  readonly id: string;
  readonly kind: string;
  readonly providers: readonly string[];
  readonly readyProviders: readonly string[];
  /** The deployments that answer it (a router's are its candidates'): what its price is read from. */
  readonly deploymentIds?: readonly string[];
  readonly available: boolean;
}

/**
 * What one deployment costs, as the price list prices it: per million
 * tokens, or null with no price. Where the price comes from (an override, its
 * note, the catalogue's sources) is the price list's alone.
 */
export interface DeploymentPrice {
  readonly provider: string;
  /** The upstream model, as spend reports bill it. */
  readonly model: string;
  readonly price: { readonly input: string; readonly output: string; readonly cachedInput?: string; readonly cacheWrite?: string } | null;
  readonly free: boolean;
}

/** One upstream provider the gateway routes to, and whether one of its deployments is ready. */
export interface ProviderReach {
  readonly id: string;
  readonly displayName: string;
  readonly ready: boolean;
}

/** A pending invite into a workspace, with the reference a mutation prefetches it by: invites are not in the snapshot. */
export interface PendingInviteRef {
  readonly id: string;
  readonly email: string | null;
  readonly targetLabel: string;
  readonly ref: EntityRef;
}

/** Whether a reviewed change only answers its review, or commits. Each route decides; `reviewed()` never reads the request for it. */
export type ReviewMode = 'preview' | 'commit';

/** One workspace's bindings as a change leaves them, in the API's form; with `expectedBase`, the workspace as it was when the change was staged (`stagedBase`). */
export interface BindingsEdit {
  readonly workspaceId: string;
  readonly bindings: unknown;
  readonly expectedBase?: string;
}

export interface BindingsChange {
  readonly edits: readonly BindingsEdit[];
  readonly acknowledge: string | undefined;
  readonly nonce?: string;
  /** The staged change a person is approving: its review and event are the organisation's, and Admin bindings are refused again. */
  readonly staged?: { readonly id: string; readonly stagedBy: { readonly userId: string; readonly keyId: string }; readonly stagedAt: number };
}

/** What the workspace routes lend the staged-change routes. */
export interface WorkspaceRoutes {
  bindings(c: Context, mode: ReviewMode, change: BindingsChange): Promise<AccessReview | undefined>;
  /** A binding as a workspace's detail shows it: with `pushed` when its provider's pushed groups decide roles. */
  shownBinding(binding: IdpBinding): Record<string, AccessJson>;
}
