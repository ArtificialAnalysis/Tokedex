// The workspaces control routes, under `/control/v1/{workspaces,policy,templates}`.
//
// Every route is a row the single gate authorizes before a handler runs
// (`route-rows.ts`); a workspace id outside the caller's reach is the 404 an
// unknown one is, except on the key preview, which is authorized as the mint
// it previews and refuses both with the mint's 403. Every change that could
// reduce someone's access is reviewed (`review.ts`): `?dryRun=true` returns
// the review and writes nothing, a change that reduces access without
// `acknowledge` is 409 `review_required` (nothing journaled), and
// `acknowledge` must name the review's digest as it is now. The commit, whose
// event carries the digest as its correlation id, reviews the change again,
// configured virtual keys included, and refuses it the same way if the
// documents the change was built on moved, if its caller now holds other
// grants than the route checked it for, or if the fresh review no longer
// passes (a digest covers the store revision, so an acknowledgement goes
// stale whenever the store moves); that refusal is journaled as a rejected
// change, and nothing is written.

import type { Context, Hono } from 'hono';
import type { EntityRef } from '@tokedex/ports';
import type { ControlStagedBindingEdit, ControlStagedChange } from '@tokedex/gateway-dashboard/control-events';
import {
  AccessApiError,
  PENDING_PRINCIPAL_ID,
  WORKSPACES_NAMESPACE,
  assertKeyLimits,
  assertKnownModels,
  assertKnownProviders,
  canonicalJson,
  countHolderKeys,
  csvReply,
  dryRun,
  invalid,
  isGrantSubset,
  isRecord,
  iso,
  isoOrNull,
  jsonBody,
  keyResource,
  liveAssignmentsOf,
  newEntityId,
  onlyFields,
  principalAllows,
  principalUserId,
  reportFormat,
  scopeFilterAdmits,
  send,
  windowStart,
  type AccessJson,
  type AccessKeyRecord,
  type AccessTx,
  type AuthzResource,
  type ControlPrincipal,
  type KeyOwner,
  type KeyWriteValidation,
  isModelId,
  isUpstreamProviderId,
  type ModelCatalogue,
  type Mutation,
  type ScopeFilterResult,
  type SpendReader,
} from '../contract/index.js';
import type { BindingWorkspaces } from './identity.js';
import { documentOf, findWorkspace, withModelAccess, withProviderAccess, withWorkspace, writeDocument, type BudgetSetting, type PolicyDocument, type WorkspaceDocument } from './document.js';
import { keyOutsideLimits, keyWorkspace, validateKeyWrite } from './keys.js';
import {
  DEFAULT_WORKSPACE_ID,
  POLICY_FIELDS,
  SEEDED_TEMPLATES,
  WORKSPACE_PURPOSES,
  WORKSPACE_ROLE_IDS,
  canonicalBindings,
  findTemplate,
  moneyText,
  parseIdpBindings,
  parseAccessWorkspaces,
  parseMoneyCap,
  parseName,
  parsePolicyLayer,
  parseSlug,
  parseTags,
  policyLayerView,
  slugFrom,
  type IdpBinding,
  type KeyTemplate,
  type PolicyLayer,
  type WorkspacePurpose,
  type WorkspaceRecord,
  type WorkspaceStatus,
  bindingView,
} from './model.js';
import { exportYaml, documentFile, parsePolicyFile } from './policy-file.js';
import { assertTightensOnly, effectivePolicy, effectivePolicyView, keyBudgetCeiling, type EffectivePolicy, type PolicySource } from './policy.js';
import { CLAMP_CHOICES, assertAcknowledged, computeReview, principalScope, reviewJson, reviewStale, type AccessReview, type Remediation, type ReviewKind } from './review.js';
import { grantsForIntents, syntheticActiveUser } from './roles.js';
import { assertNoStagedAdmin, bindingEdits, stagedBase } from './staged-bindings.js';
import { parseSpendReportQuery, spendReport, spendReportCsv, spendReportFilename, spendReportJson } from './spend-report.js';
import { deniedModelsIn, deniedProvidersIn, keyAccess, openWorkspace, peopleByWorkspace, peopleIn, policyOf, type WorkspacesSnapshot, type WorkspacesState } from './state.js';

const V1 = '/control/v1';

/** The model ids the gateway serves now. */
interface ServedNow {
  readonly models: ReadonlySet<string>;
}

const WS = '/workspaces/:workspaceId';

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

/**
 * Why a workspace's keys can or cannot call a model, most fundamental first.
 * A paused workspace's inference keys are suspended until it is resumed, so
 * there every model is `workspace_paused`, whatever else holds.
 */
export type ModelAvailability = 'workspace_paused' | 'needs_provider_key' | 'provider_off' | 'restricted' | 'not_listed' | 'available';

/** One model in a workspace's availability. */
export interface ModelAvailabilityEntry {
  readonly id: string;
  readonly kind: string;
  /** The providers its deployments call; a router's are its candidates'. */
  readonly providers: readonly string[];
  readonly status: ModelAvailability;
  /** Whether model access keeps it from the workspace, whatever reason `status` gives first. */
  readonly restricted: boolean;
  /** Its providers turned off in the workspace. */
  readonly providersOff: readonly string[];
  /**
   * While it is `available` there, what a call to it costs on each
   * deployment the workspace's keys can reach now (a ready provider that is
   * on there), one entry per provider and upstream model; absent otherwise,
   * and where the gateway keeps no price list.
   */
  readonly prices?: readonly DeploymentPrice[];
}

/** One upstream provider in a workspace's availability. */
export interface ProviderAvailabilityEntry {
  readonly id: string;
  readonly displayName: string;
  /** Turned off in the workspace (whatever its credentials), else connected when one of its deployments is ready. */
  readonly status: 'off' | 'connected' | 'not_configured';
  /** Every model it serves, whether or not the workspace's keys can call it. */
  readonly models: number;
  /**
   * The models the workspace's keys can call through it now: `available`
   * there, with a ready deployment on it, and it on there. None where it is
   * off, not configured, or the workspace is paused.
   */
  readonly callableModels: number;
}

/** `GET /control/v1/workspaces/:workspaceId/availability`. */
export interface WorkspaceAvailability {
  readonly object: 'workspace_availability';
  readonly workspaceId: string;
  /** The workspace's own status; when `paused`, every model is `workspace_paused`. */
  readonly workspaceStatus: WorkspaceStatus;
  readonly modelAccess: { readonly mode: 'all' | 'listed'; readonly listed: readonly string[] | null; readonly source: PolicySource | null };
  readonly models: readonly ModelAvailabilityEntry[];
  readonly providers: readonly ProviderAvailabilityEntry[];
}

/** A pending invite into a workspace, with the reference a mutation prefetches it by: invites are not in the snapshot. */
export interface PendingInviteRef {
  readonly id: string;
  readonly email: string | null;
  readonly targetLabel: string;
  readonly ref: EntityRef;
}

/**
 * The resource a `workspace` row authorizes against: the workspace itself.
 * An unknown one is undefined, which the gate answers 404, as it does one
 * outside the caller's reach.
 */
export function workspaceResource(params: Readonly<Record<string, string>>, vs: WorkspacesState): AuthzResource | undefined {
  const workspaceId = params['workspaceId'] ?? '';
  return vs.workspaces.has(workspaceId) ? { workspaceId } : undefined;
}

/**
 * A workspace's spend as a principal reaches it: the workspace, as the
 * principal's own spend there. A reader of the whole workspace's spend
 * reaches it, and so does a developer, whose `spend.read` there covers their
 * own keys; the report then shows that reader those keys alone.
 */
function spendReach(workspaceId: string, principal: ControlPrincipal): AuthzResource {
  return { workspaceId, userId: principalUserId(principal) };
}

/** What a workspace's spend report authorizes against (`spendReach`); an unknown workspace is undefined, so 404. */
export function workspaceSpendResource(params: Readonly<Record<string, string>>, vs: WorkspacesState, principal: ControlPrincipal): AuthzResource | undefined {
  const workspaceId = params['workspaceId'] ?? '';
  return vs.workspaces.has(workspaceId) ? spendReach(workspaceId, principal) : undefined;
}

/**
 * The template a key preview names and the owner its key would have: the
 * caller's own personal key, or the workspace's. The gate and the handler
 * both read it, so the two never disagree about what is previewed.
 */
export function keyPreviewTarget(workspaceId: string, body: Record<string, unknown>, principal: ControlPrincipal): { readonly template: KeyTemplate | undefined; readonly owner: KeyOwner } {
  const template = body['templateId'] === undefined ? undefined : typeof body['templateId'] === 'string' ? findTemplate(body['templateId']) : undefined;
  if (body['templateId'] !== undefined && template === undefined) throw invalid('templateId', 'templateId names no template');
  const kind = body['owner'] ?? (template?.kind === 'workspace' ? 'workspace' : 'personal');
  if (kind !== 'personal' && kind !== 'workspace') throw invalid('owner', 'owner is personal or workspace');
  if (kind === 'workspace') return { template, owner: { kind: 'service', userId: null, workspaceId } };
  if (principal.kind !== 'user') throw invalid('owner', 'only a signed-in person holds a personal key');
  return { template, owner: { kind: 'personal', userId: principal.userId, workspaceId } };
}

/**
 * What a key preview is authorized against: where its key would land,
 * exactly as `key_body` authorizes the mint of its draft. Never undefined,
 * and it never asks whether the workspace exists: an unknown workspace is
 * refused exactly as one out of reach, `permission` field and all.
 */
export function keyPreviewResource(params: Readonly<Record<string, string>>, body: unknown, principal: ControlPrincipal): AuthzResource {
  return keyResource(keyPreviewTarget(params['workspaceId'] ?? '', isRecord(body) ? body : {}, principal).owner);
}

// ── Small helpers ────────────────────────────────────────────────────────────

interface WorkspaceMembers {
  readonly keys: readonly AccessKeyRecord[];
  readonly people: readonly string[];
}

function acknowledgeOf(body: Record<string, unknown>): string | undefined {
  const value = body['acknowledge'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) throw invalid('acknowledge', 'acknowledge is the review\'s digest (sha256:…)');
  return value;
}

function remediationOf(body: Record<string, unknown>): Remediation | null {
  const raw = body['remediation'];
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw invalid('remediation', 'remediation is { clampExpiryDays: 1 | 7 | 30 }');
  onlyFields(raw, ['clampExpiryDays'], 'remediation');
  const days = raw['clampExpiryDays'];
  if (!(CLAMP_CHOICES as readonly unknown[]).includes(days)) throw invalid('remediation.clampExpiryDays', 'clampExpiryDays is 1, 7 or 30');
  return { clampExpiryDays: days as Remediation['clampExpiryDays'] };
}

function budgetOf(body: Record<string, unknown>, field: string, current: BudgetSetting | null): BudgetSetting | null {
  if (body[field] === undefined) return current;
  if (body[field] === null) return null;
  return parseMoneyCap(body[field], field);
}

function reads(principal: ControlPrincipal, permission: string, workspaceId: string | null): boolean {
  return principalAllows(principal, permission, workspaceId === null ? {} : { workspaceId });
}

function budgetJson(setting: BudgetSetting | null): AccessJson {
  return setting === null ? null : { window: setting.window, limit: moneyText(setting.limitNanoUsd) };
}

/** A per-key default must fit the caps above it, on every write, not just issuance. */
function assertKeyDefaultFits(setting: BudgetSetting | null, policy: EffectivePolicy, param: string): void {
  if (setting === null) return;
  const ceiling = keyBudgetCeiling(policy, setting.window);
  if (ceiling !== null && setting.limitNanoUsd > ceiling) {
    throw new AccessApiError('exceeds_policy', `${param} is above the most a key may be given in this ${setting.window} (${moneyText(ceiling)})`, { param });
  }
}

/**
 * The fields of a layer that a change writes: those `next` holds and
 * `previous` did not hold as they are. A layer is judged by these alone.
 */
function writtenFields(previous: PolicyLayer | undefined, next: PolicyLayer): PolicyLayer {
  if (previous === undefined) return next;
  const written: { -readonly [K in keyof PolicyLayer]: PolicyLayer[K] } = {};
  for (const field of POLICY_FIELDS) {
    if (next[field] !== undefined && JSON.stringify(next[field]) !== JSON.stringify(previous[field])) Object.assign(written, { [field]: next[field] });
  }
  return written;
}

/**
 * A layer written by this change must tighten what is above it. Only what
 * the change writes is judged: each of a workspace's guardrail, rules and
 * per-key default on its own, and within a layer only the fields it changes.
 * An org that tightens past a workspace's existing guardrail, or a guardrail
 * that tightens past its existing rules, makes what is below redundant, not
 * wrong, and editing something else, a rate beside a list the guardrail has
 * since narrowed, must not be refused over it.
 */
function assertChangesTighten(before: PolicyDocument, document: PolicyDocument): void {
  const org = effectivePolicy([{ source: 'org', layer: document.org.policy }]);
  if (JSON.stringify(before.org.keyBudgetDefault) !== JSON.stringify(document.org.keyBudgetDefault)) assertKeyDefaultFits(document.org.keyBudgetDefault, org, 'org.keyBudgetDefault');
  for (const workspace of document.workspaces) {
    if (workspace.status === 'archived') continue;
    const previous = findWorkspace(before, workspace.id);
    const written = (member: 'guardrail' | 'rules' | 'keyBudgetDefault') => previous === undefined || JSON.stringify(previous[member]) !== JSON.stringify(workspace[member]);
    const at = workspace.id === DEFAULT_WORKSPACE_ID ? 'workspaces.default' : `workspaces.${workspace.slug}`;
    if (written('guardrail')) assertTightensOnly(writtenFields(previous?.guardrail, workspace.guardrail), org, `${at}.guardrail`);
    if (written('rules')) {
      const withGuardrail = effectivePolicy([{ source: 'org', layer: document.org.policy }, { source: 'guardrail', layer: workspace.guardrail }]);
      assertTightensOnly(writtenFields(previous?.rules, workspace.rules), withGuardrail, `${at}.rules`);
    }
    if (written('keyBudgetDefault')) {
      const all = effectivePolicy([{ source: 'org', layer: document.org.policy }, { source: 'guardrail', layer: workspace.guardrail }, { source: 'rules', layer: workspace.rules }]);
      assertKeyDefaultFits(workspace.keyBudgetDefault, all, `${at}.keyBudgetDefault`);
    }
  }
}

interface ReviewedChange {
  readonly kind: ReviewKind;
  readonly target: string;
  /**
   * The workspace the change is about, or null for the organisation's policy
   * and a policy file: the event's scope, and the one workspace whose keys
   * its review reads and its remediation shortens.
   */
  readonly scopeWorkspaceId: string | null;
  /** The documents `after` was built on. */
  readonly before: PolicyDocument;
  readonly after: PolicyDocument;
  readonly remediation: Remediation | null;
  readonly acknowledge: string | undefined;
  readonly action: string;
  readonly resource: { readonly type: string; readonly id: string };
  readonly changedFields: readonly string[];
  /** What the change does beyond the documents, shown and digested with its review. */
  readonly details?: Record<string, AccessJson>;
  /** Anything else the same commit stages (an archive revokes its admin keys). */
  readonly alsoPlan?: (tx: AccessTx, vs: WorkspacesState) => void;
  /** The out-of-snapshot records `alsoPlan` rewrites (the invites an archive revokes). */
  readonly prefetch?: readonly EntityRef[];
  /** What serves each model, read once so the review and the one inside the commit read the same. */
  readonly providerReach?: ReadonlyMap<string, readonly string[]>;
  /** The commit's journal nonce, for a caller that settles a lost reply with `store.committed`. */
  readonly nonce?: string;
  /** The staged change the commit applies, recorded on its events. */
  readonly staged?: ControlStagedChange;
  /**
   * The only workspaces whose keys the review reads, when the event is
   * install-scoped but the change touches only these (a staged batch), so a
   * scoped approver's review names no other workspace's keys.
   */
  readonly reviewWorkspaceIds?: readonly string[];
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

/** Registers the handlers on the `/control/v1` app, each for a pattern a row in `WORKSPACE_ROUTE_ROWS` declares. */
export function registerWorkspaceRoutes(router: Hono, context: WorkspaceRouteContext): WorkspaceRoutes {
  const state = (): WorkspacesState => context.snapshot().workspaces;
  const currentDocument = (): PolicyDocument => documentOf(state(), context.snapshot().limits);
  const workspaceIdOf = (c: Context): string => c.req.param('workspaceId') ?? '';
  /** A dashboard route's mode: its own `?dryRun=true`. */
  const modeOf = (c: Context): ReviewMode => (dryRun(c) ? 'preview' : 'commit');

  function shownBinding(binding: IdpBinding): Record<string, AccessJson> {
    const pushed = context.pushedGroups?.(binding.providerId);
    const groupName = pushed?.get(binding.group);
    return { ...bindingView(binding), ...(pushed === undefined ? {} : { pushed: groupName !== undefined }), ...(groupName === undefined ? {} : { groupName }) };
  }

  function pushedGroupProviders(): ReadonlySet<string> {
    return new Set(context.identityProviders().filter((id) => context.pushedGroups?.(id) !== undefined));
  }

  /** Each model the gateway serves, by id: the providers ready to serve it now. */
  function providerReachNow(): ReadonlyMap<string, readonly string[]> {
    return new Map((context.catalogue()?.reach ?? []).map((model) => [model.id, model.readyProviders]));
  }

  function reviewOf(c: Context, change: Pick<ReviewedChange, 'kind' | 'target' | 'scopeWorkspaceId' | 'reviewWorkspaceIds' | 'before' | 'after' | 'remediation' | 'details' | 'providerReach'>): AccessReview {
    const snapshot = context.snapshot();
    return computeReview({
      ...change,
      pushedGroupProviders: pushedGroupProviders(),
      providerReach: change.providerReach ?? providerReachNow(),
      keys: context.keys(),
      revision: snapshot.revision,
      now: context.now(),
      principal: context.principal(c),
    });
  }

  /**
   * The review protocol. The review is computed against the documents the
   * route built the change on, and computed again inside the commit, over the
   * revision it plans on and the configured virtual keys as they are then: a
   * moved store makes an acknowledgement stale (the digest covers the
   * revision), and the acknowledgement rule is applied to the fresh review. A
   * change that needs none is planned again over another replica's commit, as
   * any change is, and lands unless the documents it was built on moved or
   * its caller, authorized again on that commit, holds other grants than the
   * route checked it for. So whatever a route checked of its caller (a
   * lower-only rule, a subset rule, a policy file entry by entry) still holds
   * when the change commits, and no route repeats its checks to make it so.
   * The route passes its mode: a preview's reply is the review, which the
   * route hands back as it is. Nothing here reads the request's query, so a
   * route that must commit (or must only preview) cannot be turned by one.
   *
   * The commit is held to the documents `after` was built on and to its
   * caller's grants, not to the revision, so a handler awaits nothing between
   * reading `currentDocument()` and calling this: the review, and the details
   * it digests, are then read from the same snapshot as those documents. A
   * route that reads records outside the snapshot (the invites an archive
   * revokes) reads them first.
   */
  async function reviewed(c: Context, mode: ReviewMode, requested: ReviewedChange): Promise<AccessReview | Response> {
    const change = { ...requested, providerReach: requested.providerReach ?? providerReachNow() };
    const checkProviders = (previous: PolicyLayer | undefined, next: PolicyLayer, param: string) => {
      const written = writtenFields(previous, next).providers;
      if (written !== undefined) assertKnownProviders(context.catalogue(), written, param);
    };
    checkProviders(change.before.org.policy, change.after.org.policy, 'policy.providers');
    for (const workspace of change.after.workspaces) {
      const previous = findWorkspace(change.before, workspace.id);
      checkProviders(previous?.guardrail, workspace.guardrail, 'guardrail.providers');
      checkProviders(previous?.rules, workspace.rules, 'rules.providers');
    }
    const review = reviewOf(c, change);
    if (mode === 'preview') return send(c, { object: 'access_review_preview', review: reviewJson(review) });
    assertAcknowledged(review, change.acknowledge);
    const checkedFor = context.principal(c);
    // The last attempt's report; an attempt that retries replaces it.
    let report = (): void => undefined;
    await context.mutate(c, {
      action: change.action,
      resource: change.resource,
      changedFields: change.changedFields,
      scope: { workspaceId: change.scopeWorkspaceId },
      correlationId: review.digest,
      ...(change.prefetch === undefined ? {} : { prefetch: change.prefetch }),
      ...(change.nonce === undefined ? {} : { nonce: change.nonce }),
      ...(change.staged === undefined ? {} : { staged: change.staged }),
      plan(tx) {
        const snapshot = tx.snapshot();
        const vs = snapshot.workspaces as WorkspacesState;
        const before = documentOf(vs, snapshot.limits);
        // The caller as this attempt was authorized: judged again on the
        // store as it is, when it moved since the gate judged them.
        const caller = tx.actor.kind === 'system' ? checkedFor : tx.actor;
        // Config applies run outside the access serialiser and move no store
        // revision, so one that landed while this change waited is seen only
        // by reviewing it again.
        const current = computeReview({ ...change, pushedGroupProviders: pushedGroupProviders(), before, keys: tx.keys.list({ includeRevoked: true }), revision: tx.revision, now: tx.now, principal: caller });
        // `after` was built on the route's documents, and checked for the
        // caller's grants as the route read them. Over documents that moved
        // since, it would undo what landed; for a caller who now holds other
        // grants (a role ended on another replica), it would commit what the
        // route might now refuse. Either is stale, acknowledged or not.
        if (canonicalJson(before) !== canonicalJson(change.before) || canonicalJson(principalScope(caller)) !== canonicalJson(principalScope(checkedFor))) throw reviewStale(current);
        assertAcknowledged(current, change.acknowledge);
        writeDocument(tx, before, change.after, vs);
        const bindingsOf = (document: PolicyDocument) => canonicalJson(document.workspaces.map((workspace) => [workspace.id, workspace.status, workspace.idpBindings]));
        if (context.syncProvisioned !== undefined && bindingsOf(before) !== bindingsOf(change.after)) {
          report = context.syncProvisioned(tx, new Map(change.after.workspaces.map((workspace) => [workspace.id, workspace])));
        }
        // The reviewer chose to shorten the keys the new lifetime flags.
        for (const effect of current.remediationEffects) {
          const shortened = Date.parse(String(effect['shortenedTo']));
          tx.keys.update(String(effect['keyId']), { expiresAt: shortened });
        }
        change.alsoPlan?.(tx, vs);
      },
    });
    report();
    return review;
  }

  /** Every workspace's unrevoked keys and people, for a list that would otherwise rescan both per row. */
  function membersByWorkspace(): (workspaceId: string) => WorkspaceMembers {
    const keys = new Map<string | null, AccessKeyRecord[]>();
    for (const key of context.keys()) {
      if (key.status === 'revoked') continue;
      const workspaceId = keyWorkspace(key);
      const list = keys.get(workspaceId);
      if (list === undefined) keys.set(workspaceId, [key]);
      else list.push(key);
    }
    const people = peopleByWorkspace(state(), context.now());
    return (workspaceId) => ({ keys: keys.get(workspaceId) ?? [], people: people.get(workspaceId) ?? [] });
  }

  /** What the gateway serves now, by id, so a restriction on something it no longer serves is not counted; undefined before a catalogue loads. */
  function servedNow(): ServedNow | undefined {
    const catalogue = context.catalogue();
    if (catalogue === undefined) return undefined;
    return { models: new Set(catalogue.reach?.map((model) => model.id) ?? []) };
  }

  /** A workspace's model access at a glance: its allow list's length, how many served models the organisation keeps from it, and how many providers are off there. */
  function modelAccessSummary(vs: WorkspacesState, workspaceId: string, served: ServedNow | undefined): AccessJson {
    const listed = policyOf(vs, workspaceId).models.value;
    return {
      mode: listed === 'all' ? 'all' : 'listed',
      listed: listed === 'all' ? null : listed.length,
      restricted: deniedModelsIn(vs, workspaceId).filter((id) => served === undefined || served.models.has(id)).length,
      // Every provider off there, routed to now or not, as its availability lists them.
      providersOff: deniedProvidersIn(vs, workspaceId).length,
    };
  }

  function workspaceView(c: Context, workspaceId: string, workspace: WorkspaceRecord, options: { readonly detail: boolean; readonly members?: WorkspaceMembers; readonly served?: ServedNow | undefined }): Record<string, AccessJson> {
    const vs = state();
    const principal = context.principal(c);
    const isDefault = workspaceId === DEFAULT_WORKSPACE_ID;
    const keys = options.members?.keys ?? context.keys().filter((key) => key.status !== 'revoked' && keyWorkspace(key) === workspaceId);
    const now = context.now();
    const people = options.members?.people ?? peopleIn(vs, workspaceId, now);
    const seesPeople = reads(principal, 'users.read', workspaceId);
    const admins = seesPeople
      ? people.filter((userId) => liveAssignmentsOf(vs, userId, now).some((assignment) => assignment.role === WORKSPACE_ROLE_IDS.admin && assignment.scope.workspaceId === workspaceId)).map((userId) => vs.users.get(userId)?.displayName ?? userId)
      : [];
    const seesBindings = reads(principal, 'workspaces.manage', null) || reads(principal, 'idp_bindings.manage', workspaceId) || reads(principal, 'idp_bindings.stage', workspaceId);
    const view: Record<string, AccessJson> = {
      object: 'workspace',
      id: workspaceId,
      slug: workspace.slug,
      name: workspace.name,
      purpose: workspace.purpose,
      tags: [...workspace.tags],
      status: workspace.status,
      statusChangedAt: isoOrNull(workspace.statusChangedAt),
      statusReason: workspace.statusReason,
      isDefault,
      policyRevision: workspace.policyRevision,
      counts: {
        activeKeys: keys.filter((key) => key.type === 'inference' && key.status === 'active' && (key.expiresAt === null || key.expiresAt > now)).length,
        people: seesPeople ? people.length : 0,
      },
      delegatedTo: admins,
      modelAccess: modelAccessSummary(vs, workspaceId, 'served' in options ? options.served : servedNow()),
    };
    if (!options.detail) return view;
    const policy = policyOf(vs, workspaceId);
    const current = currentDocument();
    const document = findWorkspace(current, workspaceId);
    // What the layers above the workspace's own rules allow: the models its admins' list chooses from.
    const aboveRules = effectivePolicy([{ source: 'org', layer: current.org.policy }, { source: 'guardrail', layer: workspace.guardrail }]).models.value;
    const providersAboveRules = effectivePolicy([{ source: 'org', layer: current.org.policy }, { source: 'guardrail', layer: workspace.guardrail }]).providers.value;
    const nonCompliant = keys.filter((key) => keyOutsideLimits(key, vs, now)).length;
    return {
      ...view,
      guardrail: policyLayerView(workspace.guardrail),
      rules: policyLayerView(workspace.rules),
      effective: effectivePolicyView(policy),
      modelsAboveRules: aboveRules === 'all' ? 'all' : [...aboveRules],
      providersAboveRules: providersAboveRules === 'all' ? 'all' : [...providersAboveRules],
      budget: budgetJson(document?.budget ?? null),
      keyBudgetDefault: budgetJson(document?.keyBudgetDefault ?? null),
      // The organisation's per-key default, which keys here have while the workspace sets none of its own.
      orgKeyBudgetDefault: budgetJson(current.org.keyBudgetDefault),
      ...(seesBindings ? { idpBindings: workspace.idpBindings.map(shownBinding) } : {}),
      counts: {
        ...(view['counts'] as Record<string, AccessJson>),
        nonCompliant,
        expiringSoon: keys.filter((key) => key.type === 'inference' && key.expiresAt !== null && key.expiresAt > now && key.expiresAt <= now + 7 * 86_400_000).length,
      },
      access: {
        manage: reads(principal, 'workspaces.manage', null),
        editRules: reads(principal, 'workspace_rules.manage', workspaceId),
        editBindings: reads(principal, 'idp_bindings.manage', workspaceId),
        mintKeys: reads(principal, 'inference_keys.manage', workspaceId),
        // What the workspace's spend report is gated on: a developer's shows only their own keys.
        readSpend: principalAllows(principal, 'spend.read', spendReach(workspaceId, principal)),
        // The workspace's own spend, which a developer does not read.
        readWorkspaceSpend: reads(principal, 'spend.read', workspaceId),
        // `mintKeys` is the workspace's own keys, and anyone's here. A
        // developer's grant is held to their own keys, so it answers only
        // this: a key the caller holds here, while the workspace lets them.
        mintOwnKeys: principalAllows(principal, 'inference_keys.manage', { workspaceId, userId: principalUserId(principal) }),
        // Every key here, not only the caller's own: what a developer lacks.
        readKeys: reads(principal, 'inference_keys.read', workspaceId),
        readPeople: seesPeople,
        invite: reads(principal, 'invites.create', workspaceId),
      },
    };
  }

  /**
   * This month's spend and budget for each workspace, as the caller may see
   * them. A reader of its budget who does not read the workspace's own spend
   * (a developer, whose spend there is their own keys') gets no amount or
   * call count, never a zero the spend report would contradict.
   */
  async function spendByWorkspace(c: Context, workspaceIds: readonly string[]): Promise<ReadonlyMap<string, Record<string, AccessJson>>> {
    const reader = context.spend(c);
    const month = windowStart('month', context.now());
    const out = new Map<string, Record<string, AccessJson>>();
    if (workspaceIds.length === 0) return out;
    const counters = await reader.counters({ scopeKind: 'workspace', window: 'month', from: month, to: month, scopeIds: [...workspaceIds] });
    const budgets = await reader.budgets(workspaceIds.map((id) => ({ kind: 'workspace', id })));
    for (const workspaceId of workspaceIds) {
      const counter = counters.find((entry) => entry.scope.id === workspaceId);
      const budget = budgets.find((entry) => entry.definition.target.kind === 'workspace' && entry.definition.target.id === workspaceId && entry.definition.window === 'month');
      if (reader.money({ kind: 'workspace', id: workspaceId }).mode === 'hidden') continue;
      const readsSpent = reader.reads({ kind: 'workspace', id: workspaceId });
      out.set(workspaceId, {
        spent: readsSpent ? moneyText(counter?.spentNanoUsd ?? 0) : null,
        calls: readsSpent ? counter?.calls ?? 0 : null,
        limit: budget === undefined ? null : moneyText(budget.definition.limitNanoUsd),
        percent: budget === undefined || budget.definition.limitNanoUsd === 0 ? null : Math.min(999, Math.floor((budget.spentNanoUsd * 100) / budget.definition.limitNanoUsd)),
      });
    }
    return out;
  }

  // ── Workspaces ───────────────────────────────────────────────────────────

  router.get('/workspaces', async (c) => {
    const filter = context.listFilter(c);
    const status = new URL(c.req.url).searchParams.get('status');
    if (status !== null && !['active', 'paused', 'archived', 'all'].includes(status)) throw invalid('status', 'status is active, paused, archived or all');
    const vs = state();
    const listed = [...vs.workspaces]
      .filter(([id]) => scopeFilterAdmits(filter, { workspaceId: id }))
      .filter(([, workspace]) => (status === null ? workspace.status !== 'archived' : status === 'all' || workspace.status === status))
      .sort(([left], [right]) => (left === DEFAULT_WORKSPACE_ID ? -1 : right === DEFAULT_WORKSPACE_ID ? 1 : left < right ? -1 : 1));
    const spend = await spendByWorkspace(c, listed.map(([id]) => id));
    const members = membersByWorkspace();
    const served = servedNow();
    return send(c, { object: 'list', data: listed.map(([id, workspace]) => ({ ...workspaceView(c, id, workspace, { detail: false, members: members(id), served }), spend: spend.get(id) ?? null })) });
  });

  router.post('/workspaces', async (c) => {
    const body = await jsonBody(c);
    onlyFields(body, ['name', 'slug', 'purpose', 'tags', 'guardrail', 'rules', 'budget', 'keyBudgetDefault']);
    const vs = state();
    const name = parseName(body['name'], 'name');
    const slug = body['slug'] === undefined ? slugFrom(name) : parseSlug(body['slug'], 'slug');
    if ([...vs.workspaces.values()].some((workspace) => workspace.slug === slug)) throw new AccessApiError('slug_taken', `another workspace already uses the slug ${slug}; slugs are never reused`, { param: 'slug' });
    const purpose = body['purpose'] ?? null;
    if (purpose !== null && !(WORKSPACE_PURPOSES as readonly unknown[]).includes(purpose)) throw invalid('purpose', `purpose is one of ${WORKSPACE_PURPOSES.join(', ')}`);
    const id = newEntityId('ws', context.now());
    const created: WorkspaceDocument = {
      id,
      slug,
      name,
      purpose: purpose as WorkspacePurpose | null,
      tags: body['tags'] === undefined ? [] : parseTags(body['tags'], 'tags'),
      status: 'active',
      statusReason: null,
      guardrail: parsePolicyLayer(body['guardrail'], 'guardrail', 'api'),
      rules: parsePolicyLayer(body['rules'], 'rules', 'api'),
      budget: budgetOf(body, 'budget', null),
      keyBudgetDefault: budgetOf(body, 'keyBudgetDefault', null),
      idpBindings: [],
    };
    const document = currentDocument();
    const after = withWorkspace(document, created);
    assertChangesTighten(document, after);
    const review = await reviewed(c, modeOf(c), {
      kind: 'workspace.create', target: id, before: document, after, remediation: null, acknowledge: undefined,
      action: 'workspace.create', resource: { type: 'workspace', id }, changedFields: ['workspaceName', 'workspaceSlug', 'guardrail', 'workspaceRules', 'budgetLimit'], scopeWorkspaceId: id,
    });
    if (review instanceof Response) return review;
    const record = state().workspaces.get(id);
    if (record === undefined) throw new AccessApiError('not_found', 'not found');
    const template = findTemplate('production-service')!;
    return send(c, {
      ...workspaceView(c, id, record, { detail: true }),
      // The first key is one more call: the foundation's mint reveals it once,
      // held to this workspace's policy like any other.
      firstKey: {
        method: 'POST',
        path: `${V1}/inference-keys`,
        body: { name: `${name} app`, owner: { kind: 'service', workspaceId: id }, allowedModels: null, limits: { rpm: template.rpm }, extension: { templateId: template.id } },
      },
    }, 201);
  });

  router.get('/workspaces/spend-report', async (c) => spendReportResponse(c, context.listFilter(c)));

  router.get(WS, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const spend = await spendByWorkspace(c, [workspaceId]);
    return send(c, { ...workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }), spend: spend.get(workspaceId) ?? null });
  });

  router.patch(WS, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['name', 'slug', 'purpose', 'tags']);
    const document = currentDocument();
    const before = findWorkspace(document, workspaceId)!;
    if (before.status === 'archived') throw new AccessApiError('workspace_archived', 'an archived workspace is restored before it changes');
    // A workspace keeps its slug for life: one given up could be taken again,
    // and slugs are never reused.
    if (body['slug'] !== undefined && parseSlug(body['slug'], 'slug') !== before.slug) throw invalid('slug', 'a workspace keeps the slug it was created with; rename it instead');
    const purpose = body['purpose'] === undefined ? before.purpose : body['purpose'];
    if (purpose !== null && !(WORKSPACE_PURPOSES as readonly unknown[]).includes(purpose)) throw invalid('purpose', `purpose is one of ${WORKSPACE_PURPOSES.join(', ')}`);
    const next: WorkspaceDocument = {
      ...before,
      name: body['name'] === undefined ? before.name : parseName(body['name'], 'name'),
      purpose: purpose as WorkspacePurpose | null,
      tags: body['tags'] === undefined ? before.tags : parseTags(body['tags'], 'tags'),
    };
    if (JSON.stringify(next) !== JSON.stringify(before)) {
      const review = await reviewed(c, modeOf(c), {
        kind: 'workspace.update', target: workspaceId, before: document, after: withWorkspace(document, next), remediation: null, acknowledge: acknowledgeOf(body),
        action: 'workspace.update', resource: { type: 'workspace', id: workspaceId }, changedFields: ['workspaceName'], scopeWorkspaceId: workspaceId,
      });
      if (review instanceof Response) return review;
    }
    return send(c, workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }));
  });

  router.put(`${WS}/guardrail`, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['guardrail', 'budget', 'keyBudgetDefault', 'remediation', 'acknowledge']);
    const document = currentDocument();
    const before = openDocumentWorkspace(document, workspaceId);
    const next: WorkspaceDocument = {
      ...before,
      guardrail: body['guardrail'] === undefined ? before.guardrail : parsePolicyLayer(body['guardrail'], 'guardrail', 'api'),
      budget: budgetOf(body, 'budget', before.budget),
      keyBudgetDefault: budgetOf(body, 'keyBudgetDefault', before.keyBudgetDefault),
    };
    const after = withWorkspace(document, next);
    assertChangesTighten(document, after);
    const review = await reviewed(c, modeOf(c), {
      kind: 'workspace.guardrail', target: workspaceId, before: document, after, remediation: remediationOf(body), acknowledge: acknowledgeOf(body),
      action: 'workspace.guardrail_update', resource: { type: 'workspace', id: workspaceId }, changedFields: ['guardrail', 'budgetLimit'], scopeWorkspaceId: workspaceId,
    });
    if (review instanceof Response) return review;
    return send(c, { workspace: workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }), review: reviewJson(review) });
  });

  router.put(`${WS}/rules`, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['rules', 'keyBudgetDefault', 'remediation', 'acknowledge']);
    const document = currentDocument();
    const before = openDocumentWorkspace(document, workspaceId);
    const rules: PolicyLayer = body['rules'] === undefined ? before.rules : parsePolicyLayer(body['rules'], 'rules', 'api');
    const keyBudgetDefault = budgetOf(body, 'keyBudgetDefault', before.keyBudgetDefault);
    // A workspace's own rules may lower the per-key default its keys have,
    // never raise or remove it: a delete is infinity. Without a default
    // of its own, what its keys have is the organisation's, which one of the
    // workspace's in the same window would replace for them.
    const principal = context.principal(c);
    if (!reads(principal, 'workspaces.manage', null) && JSON.stringify(keyBudgetDefault) !== JSON.stringify(before.keyBudgetDefault)) {
      const org = document.org.keyBudgetDefault;
      const held = before.keyBudgetDefault ?? (keyBudgetDefault !== null && org?.window === keyBudgetDefault.window ? org : null);
      if (held !== null && (keyBudgetDefault === null || keyBudgetDefault.window !== held.window || keyBudgetDefault.limitNanoUsd > held.limitNanoUsd)) {
        throw new AccessApiError('budget_ceiling_exceeded', 'a workspace\'s rules may lower its keys\' per-key default budget (its own, or the organisation\'s), never raise or remove it', { param: 'keyBudgetDefault' });
      }
    }
    const after = withWorkspace(document, { ...before, rules, keyBudgetDefault });
    assertChangesTighten(document, after);
    const review = await reviewed(c, modeOf(c), {
      kind: 'workspace.rules', target: workspaceId, before: document, after, remediation: remediationOf(body), acknowledge: acknowledgeOf(body),
      action: 'workspace_rules.update', resource: { type: 'workspace_rules', id: workspaceId }, changedFields: ['workspaceRules'], scopeWorkspaceId: workspaceId,
    });
    if (review instanceof Response) return review;
    return send(c, { workspace: workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }), review: reviewJson(review) });
  });

  function openDocumentWorkspace(document: PolicyDocument, workspaceId: string): WorkspaceDocument {
    const workspace = findWorkspace(document, workspaceId)!;
    if (workspace.status === 'archived') throw new AccessApiError('workspace_archived', 'an archived workspace is restored before it changes');
    return workspace;
  }

  router.post(`${WS}/pause`, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['reason', 'acknowledge']);
    const document = currentDocument();
    const before = openDocumentWorkspace(document, workspaceId);
    const reason = body['reason'] === undefined || body['reason'] === null ? null : parseName(body['reason'], 'reason', 200);
    if (before.status === 'paused') return send(c, { workspace: workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }), review: null });
    const review = await reviewed(c, modeOf(c), {
      kind: 'workspace.pause', target: workspaceId, before: document, after: withWorkspace(document, { ...before, status: 'paused', statusReason: reason }), remediation: null, acknowledge: acknowledgeOf(body),
      action: 'workspace.pause', resource: { type: 'workspace', id: workspaceId }, changedFields: ['workspaceStatus'], scopeWorkspaceId: workspaceId,
    });
    if (review instanceof Response) return review;
    return send(c, { workspace: workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }), review: reviewJson(review) });
  });

  router.post(`${WS}/resume`, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['acknowledge']);
    const document = currentDocument();
    const before = openDocumentWorkspace(document, workspaceId);
    if (before.status === 'paused') {
      const review = await reviewed(c, modeOf(c), {
        kind: 'workspace.resume', target: workspaceId, before: document, after: withWorkspace(document, { ...before, status: 'active', statusReason: null }), remediation: null, acknowledge: acknowledgeOf(body),
        action: 'workspace.resume', resource: { type: 'workspace', id: workspaceId }, changedFields: ['workspaceStatus'], scopeWorkspaceId: workspaceId,
      });
      if (review instanceof Response) return review;
    }
    return send(c, workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }));
  });

  router.post(`${WS}/archive`, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['acknowledge']);
    if (workspaceId === DEFAULT_WORKSPACE_ID) throw new AccessApiError('default_workspace_protected', 'the Default workspace is never archived');
    // Invites are not in the snapshot, so they are read before the documents
    // the change is built on (see `reviewed`), and only when there is one.
    const invites = findWorkspace(currentDocument(), workspaceId)!.status === 'archived' ? [] : await context.pendingInvitesInto(workspaceId);
    const document = currentDocument();
    const before = findWorkspace(document, workspaceId)!;
    if (before.status === 'archived') return send(c, workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }));
    const live = context.keys().filter((key) => key.type === 'inference' && key.status !== 'revoked' && keyWorkspace(key) === workspaceId);
    if (live.length > 0) throw new AccessApiError('workspace_not_empty', `${before.name} still holds ${live.length} key(s); revoke them before archiving it`, { extra: { activeKeys: live.length } });
    const adminKeys = (keys: readonly AccessKeyRecord[]) => keys.filter((key) => key.type === 'management' && key.status !== 'revoked' && key.owner.workspaceId === workspaceId);
    // An invitee's address is shown only to whoever reads the people there.
    const seesInvitees = reads(context.principal(c), 'users.read', workspaceId);
    const details = {
      peopleLosingAccess: peopleIn(state(), workspaceId, context.now()).map((userId) => ({ userId, name: state().users.get(userId)?.displayName ?? userId })),
      adminKeysRevoked: adminKeys(context.keys()).map((key) => ({ keyId: key.keyId, name: key.name })),
      invitesRevoked: invites.map((invite) => ({ inviteId: invite.id, targetLabel: invite.targetLabel, email: seesInvitees ? invite.email : null })),
    };
    const review = await reviewed(c, modeOf(c), {
      kind: 'workspace.archive', target: workspaceId, before: document, after: withWorkspace(document, { ...before, status: 'archived', idpBindings: [] }), remediation: null, acknowledge: acknowledgeOf(body), details,
      action: 'workspace.archive', resource: { type: 'workspace', id: workspaceId }, changedFields: ['workspaceStatus', 'idpBindings', ...rolesClearedFrom(workspaceId)], scopeWorkspaceId: workspaceId,
      prefetch: invites.map((invite) => invite.ref),
      alsoPlan(tx, vs) {
        // Its admin keys go with it, every role held in it, an identity
        // provider's too and a disabled person's, and every pending invite
        // into it: its bindings are cleared in this commit, so nothing grants
        // those roles again, and a restore brings back none of them.
        for (const key of adminKeys(tx.keys.list({}))) tx.keys.revoke(key.keyId, 'operator');
        clearRolesAndInvites(tx, vs, workspaceId, invites);
      },
    });
    if (review instanceof Response) return review;
    return send(c, { workspace: workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }), review: reviewJson(review) });
  });

  /**
   * Every role held in the workspace and every invite into it that is still
   * pending. An archive clears them, and nobody gains a role there while it
   * is archived; a restore clears them again, so a role or an invite written
   * into an archived workspace before that rule (or an invite that raced the
   * archive) never comes back to life with it.
   */
  function clearRolesAndInvites(tx: AccessTx, vs: WorkspacesState, workspaceId: string, invites: readonly PendingInviteRef[]): void {
    for (const userId of vs.assignments.keys()) {
      for (const assignment of tx.identity.assignments.list(userId as `usr_${string}`)) {
        if (assignment.scope.workspaceId === workspaceId) tx.identity.assignments.remove(assignment.id);
      }
    }
    for (const invite of invites) tx.identity.invites.revoke(invite.id);
  }

  /**
   * `roleAssignments` for the event of an archive or a restore that removes
   * a role, read from the snapshot it is reviewed on. An archive's commit is
   * held to that snapshot by the acknowledgement it always needs. A restore
   * needs none, so it can land over unrelated commits made since, which is
   * safe: no role enters an archived workspace meanwhile, so at worst this
   * names a role another commit has since removed, and revoking an invite
   * that is no longer pending does nothing. The invites and admin keys it
   * revokes are no field of the workspace's, so no changed field names them;
   * an archive's review, whose digest its event carries, lists them.
   */
  function rolesClearedFrom(workspaceId: string): readonly string[] {
    return [...state().assignments.values()].some((held) => held.some((assignment) => assignment.scope.workspaceId === workspaceId)) ? ['roleAssignments'] : [];
  }

  router.post(`${WS}/restore`, async (c) => {
    const workspaceId = workspaceIdOf(c);
    // Read before the documents, as at an archive, and only for an archived one.
    const invites = findWorkspace(currentDocument(), workspaceId)!.status === 'archived' ? await context.pendingInvitesInto(workspaceId) : [];
    const document = currentDocument();
    const before = findWorkspace(document, workspaceId)!;
    // It comes back empty: no roles, no bindings, no pending invites, its
    // revoked keys revoked.
    if (before.status === 'archived') {
      const review = await reviewed(c, modeOf(c), {
        kind: 'workspace.resume', target: workspaceId, before: document, after: withWorkspace(document, { ...before, status: 'active', statusReason: null }), remediation: null, acknowledge: undefined,
        action: 'workspace.restore', resource: { type: 'workspace', id: workspaceId }, changedFields: ['workspaceStatus', ...rolesClearedFrom(workspaceId)], scopeWorkspaceId: workspaceId,
        prefetch: invites.map((invite) => invite.ref),
        alsoPlan(tx, vs) {
          clearRolesAndInvites(tx, vs, workspaceId, invites);
        },
      });
      if (review instanceof Response) return review;
    }
    return send(c, workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }));
  });

  /**
   * Binding edits, one workspace's (the dashboard's PUT) or a staged batch's,
   * checked and reviewed, and in `commit` mode committed, in one access
   * commit. A staged edit names the workspace's base when it was staged: any
   * workspace that moved since makes the batch stale before anything is
   * reviewed, as a check inside the commit could never fire (the commit is
   * held to the whole document). Undefined for a single edit that changes
   * nothing.
   */
  async function commitBindings(c: Context, mode: ReviewMode, change: BindingsChange): Promise<AccessReview | undefined> {
    const document = currentDocument();
    const moved = change.edits.filter((edit) => {
      const workspace = findWorkspace(document, edit.workspaceId);
      return edit.expectedBase !== undefined && (workspace === undefined || stagedBase(workspace) !== edit.expectedBase);
    });
    if (moved.length > 0) {
      throw new AccessApiError('staged_change_stale', 'a workspace this change edits moved after it was staged; stage it again', { extra: { workspaces: moved.map((edit) => edit.workspaceId) } });
    }
    const staged = change.staged;
    const principal = context.principal(c);
    const vs = state();
    let after = document;
    let unchanged = true;
    const edits: ControlStagedBindingEdit[] = [];
    change.edits.forEach((edit, index) => {
      const at = staged === undefined ? 'bindings' : `edits[${index}]`;
      const before = openDocumentWorkspace(document, edit.workspaceId);
      const bindings = parseIdpBindings(edit.bindings, staged === undefined ? 'bindings' : `${at}.bindings`, { configured: context.identityProviders(), held: before.idpBindings });
      // A binding hands its role to everyone in the group: nobody binds a role
      // they could not assign themselves.
      if (principal.kind !== 'master') {
        for (const binding of bindings) {
          const confers = grantsForIntents(syntheticActiveUser(context.now()), [{ role: WORKSPACE_ROLE_IDS[binding.role], scope: { workspaceId: edit.workspaceId } }], vs, context.now());
          if (!isGrantSubset(confers, principal.grants, { targetUserId: PENDING_PRINCIPAL_ID, actorUserId: principalUserId(principal) })) {
            throw new AccessApiError('grant_not_permitted', `binding a group to ${binding.role} of this workspace needs every grant that role confers`, { param: at });
          }
        }
      }
      if (staged !== undefined) assertNoStagedAdmin(before.idpBindings, bindings, at);
      unchanged &&= canonicalJson(bindings) === canonicalJson(canonicalBindings(before.idpBindings));
      edits.push(...bindingEdits(edit.workspaceId, before.idpBindings, bindings));
      after = withWorkspace(after, { ...before, idpBindings: bindings });
    });
    // The bindings it holds already, in any order, change nothing: no write
    // and no event, as pausing a paused workspace; the dry run's review says
    // there is nothing to acknowledge.
    if (staged === undefined && mode === 'commit' && unchanged) return undefined;
    const workspaceIds = change.edits.map((edit) => edit.workspaceId);
    // A staged batch is the organisation's event, as a policy file is; its review reads only its own workspaces' keys.
    const requested: ReviewedChange = {
      kind: 'workspace.idp_bindings', target: staged?.id ?? workspaceIds[0]!, before: document, after, remediation: null, acknowledge: change.acknowledge,
      action: 'workspace.idp_bindings_update', changedFields: ['idpBindings'],
      ...(staged === undefined
        ? { resource: { type: 'workspace', id: workspaceIds[0]! }, scopeWorkspaceId: workspaceIds[0]! }
        : {
            resource: { type: 'staged_change', id: staged.id }, scopeWorkspaceId: null, reviewWorkspaceIds: workspaceIds,
            staged: { id: staged.id, by: { keyId: staged.stagedBy.keyId }, workspaceIds, edits },
          }),
      ...(change.nonce === undefined ? {} : { nonce: change.nonce }),
    };
    if (mode === 'preview') return reviewOf(c, requested);
    return await reviewed(c, 'commit', requested) as AccessReview;
  }

  router.put(`${WS}/idp-bindings`, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['bindings', 'acknowledge']);
    const mode = modeOf(c);
    const review = await commitBindings(c, mode, { edits: [{ workspaceId, bindings: body['bindings'] }], acknowledge: acknowledgeOf(body) });
    if (review === undefined) return send(c, { workspace: workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }), review: null });
    if (mode === 'preview') return send(c, { object: 'access_review_preview', review: reviewJson(review) });
    return send(c, { workspace: workspaceView(c, workspaceId, state().workspaces.get(workspaceId)!, { detail: true }), review: reviewJson(review) });
  });

  router.post(`${WS}/key-preview`, async (c) => {
    const workspaceId = workspaceIdOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['templateId', 'owner', 'allowedModels', 'allowedProviders', 'expiresIn', 'rpm']);
    const vs = state();
    const principal = context.principal(c);
    const { template, owner } = keyPreviewTarget(workspaceId, body, principal);
    // The gate refuses a scoped caller an unknown workspace as one out of
    // reach, so only a caller it holds to no workspace gets here with one.
    if (!vs.workspaces.has(workspaceId)) throw new AccessApiError('not_found', 'not found');
    const workspace = openWorkspace(vs, workspaceId);
    if (workspace === undefined) throw new AccessApiError('workspace_archived', 'an archived workspace mints no keys');
    const now = context.now();
    const days: Readonly<Record<string, number | null>> = { '1d': 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365, never: null };
    const expiresIn = body['expiresIn'] ?? (template === undefined ? 'never' : template.lifetimeDays === null ? 'never' : `${template.lifetimeDays}d`);
    if (typeof expiresIn !== 'string' || !Object.hasOwn(days, expiresIn)) throw invalid('expiresIn', `expiresIn is one of ${Object.keys(days).join(', ')}`);
    const lifetime = days[expiresIn] ?? null;
    const allowedModels = body['allowedModels'] === undefined || body['allowedModels'] === null ? null : (body['allowedModels'] as string[]);
    if (allowedModels !== null && (!Array.isArray(allowedModels) || allowedModels.some((model) => typeof model !== 'string'))) throw invalid('allowedModels', 'allowedModels is a list of model ids or null');
    const allowedProviders = body['allowedProviders'] === undefined || body['allowedProviders'] === null ? null : (body['allowedProviders'] as string[]);
    if (allowedProviders !== null && (!Array.isArray(allowedProviders) || allowedProviders.some((provider) => typeof provider !== 'string'))) throw invalid('allowedProviders', 'allowedProviders is a list of provider ids or null');
    const rpm = body['rpm'] === undefined ? template?.rpm ?? null : body['rpm'];
    if (rpm !== null && (typeof rpm !== 'number' || !Number.isInteger(rpm) || rpm < 1)) throw invalid('rpm', 'rpm is a positive integer or null');
    const proposed: AccessKeyRecord = {
      keyId: '00000000000000000000000000', type: 'inference', name: 'preview', description: null, status: 'active', owner, createdAt: now, createdBy: { kind: 'system', id: null },
      updatedAt: now, expiresAt: lifetime === null ? null : now + lifetime * 86_400_000, disabledAt: null, revokedAt: null, revokedReason: null, allowedModels, allowedProviders, grants: null, preset: null,
      limits: { rpm: rpm as number | null }, tags: [], extensions: template === undefined ? {} : { [WORKSPACES_NAMESPACE]: { templateId: template.id } }, secrets: [], heldBy: null, recordRevision: 0,
    };
    let outcome: KeyWriteValidation;
    try {
      // What the mint holds the draft to, in its order: the catalogue, the
      // workspace's policy, then the limits every stored key meets.
      assertKnownModels(context.catalogue(), allowedModels, 'allowedModels');
      assertKnownProviders(context.catalogue(), allowedProviders, 'allowedProviders');
      outcome = validateKeyWrite({ kind: 'create', type: 'inference', before: undefined, proposed, holderKeyCount: countHolderKeys(context.keys(), proposed, now), actorKey: null, now }, principal, vs);
      assertKeyLimits(outcome.record);
    } catch (error) {
      // The mint's refusal is the preview's answer, not its failure.
      if (!(error instanceof AccessApiError)) throw error;
      const param = error.details.param;
      return send(c, { object: 'key_preview', allowed: false, refusal: { code: error.code, message: error.message, ...(param === undefined ? {} : { param }) }, effective: effectivePolicyView(policyOf(vs, workspaceId)) });
    }
    const record = outcome.record;
    return send(c, {
      object: 'key_preview',
      allowed: true,
      template: template === undefined ? null : templateView(template),
      effective: effectivePolicyView(policyOf(vs, workspaceId)),
      adjustments: outcome.adjustments.map((adjustment) => ({ ...adjustment })),
      // What `POST /control/v1/inference-keys` would mint: send it as the mint body.
      draft: {
        owner: owner.kind === 'personal' ? { kind: 'personal', userId: owner.userId, workspaceId } : { kind: 'service', workspaceId },
        allowedModels: record.allowedModels === null ? null : [...record.allowedModels],
        allowedProviders: record.allowedProviders === null ? null : [...record.allowedProviders],
        expiresAt: isoOrNull(record.expiresAt),
        limits: { rpm: record.limits.rpm },
        ...(template === undefined ? {} : { extension: { templateId: template.id } }),
      },
      holderAccessEndsAt: owner.kind === 'personal' && owner.userId !== null ? isoOrNull(keyAccess(vs, owner.userId, workspaceId, now).endsAt) : null,
    });
  });

  router.get(`${WS}/keys/:keyId/provenance`, (c) => {
    const workspaceId = workspaceIdOf(c);
    const principal = context.principal(c);
    const vs = state();
    const key = context.key(c.req.param('keyId') ?? '');
    // A key in another workspace, or one this reader may not read, is not here.
    const readable = key !== undefined && keyWorkspace(key) === workspaceId
      && principalAllows(principal, key.type === 'inference' ? 'inference_keys.read' : 'management_keys.read', keyResource(key.owner));
    if (!readable) throw new AccessApiError('not_found', 'not found');
    const stamp = isRecord(key.extensions[WORKSPACES_NAMESPACE]) ? key.extensions[WORKSPACES_NAMESPACE] : {};
    const minted = isRecord(stamp['rulesRevision']) ? stamp['rulesRevision'] : {};
    const template = typeof stamp['templateId'] === 'string' ? findTemplate(stamp['templateId']) : undefined;
    const workspace = vs.workspaces.get(workspaceId);
    const current = { org: vs.org.policyRevision, workspace: workspace?.policyRevision ?? 0 };
    const creator = key.createdBy.kind === 'user' && key.createdBy.id !== null ? vs.users.get(key.createdBy.id)?.displayName ?? null : null;
    return send(c, {
      object: 'key_provenance',
      keyId: key.keyId,
      name: key.name,
      createdAt: iso(key.createdAt),
      createdBy: { ...key.createdBy, name: creator },
      authority: typeof stamp['authority'] === 'string' ? stamp['authority'] : null,
      template: template === undefined ? null : { id: template.id, slug: template.slug, name: template.name },
      rulesRevision: { org: typeof minted['org'] === 'number' ? minted['org'] : null, workspace: typeof minted['workspace'] === 'number' ? minted['workspace'] : null },
      currentRulesRevision: current,
      // The policy changed after the key was minted: the review of that change said what it did to this key.
      policyChangedSince: minted['org'] !== current.org || minted['workspace'] !== current.workspace,
    });
  });

  router.get(`${WS}/spend-report`, async (c) => spendReportResponse(c, { kind: 'some', filters: [{ workspaceIds: [workspaceIdOf(c)] }] }, workspaceIdOf(c)));

  async function spendReportResponse(c: Context, filter: ScopeFilterResult, single?: string): Promise<Response> {
    const vs = state();
    const now = context.now();
    const principal = context.principal(c);
    const query = parseSpendReportQuery(new URL(c.req.url).searchParams, now, single === undefined ? 'org' : 'workspace');
    const format = reportFormat(c);
    const workspaces = new Map([...vs.workspaces].filter(([id]) => scopeFilterAdmits(filter, spendReach(id, principal))));
    const people = new Map([...vs.users].map(([id, user]) => [id, user.displayName]));
    const report = await spendReport({ ...query, reader: context.spend(c), now, single, workspaces, keys: context.keys(), people });
    if (format === 'csv') return csvReply(c, spendReportFilename(report, single === undefined ? undefined : vs.workspaces.get(single)?.slug), spendReportCsv(report));
    return send(c, spendReportJson(report));
  }

  // ── The organisation's policy ────────────────────────────────────────────

  function orgView(document: PolicyDocument): Record<string, AccessJson> {
    return {
      object: 'org_policy',
      policy: policyLayerView(document.org.policy),
      budget: budgetJson(document.org.budget),
      keyBudgetDefault: budgetJson(document.org.keyBudgetDefault),
      lockIdpBindings: document.org.lockIdpBindings,
      policyRevision: state().org.policyRevision,
    };
  }

  router.get('/policy', (c) => send(c, orgView(currentDocument())));

  router.put('/policy', async (c) => {
    const body = await jsonBody(c);
    onlyFields(body, ['policy', 'budget', 'keyBudgetDefault', 'lockIdpBindings', 'remediation', 'acknowledge']);
    const document = currentDocument();
    const lock = body['lockIdpBindings'] ?? document.org.lockIdpBindings;
    if (typeof lock !== 'boolean') throw invalid('lockIdpBindings', 'lockIdpBindings is true or false');
    const after: PolicyDocument = {
      ...document,
      org: {
        policy: body['policy'] === undefined ? document.org.policy : parsePolicyLayer(body['policy'], 'policy', 'api'),
        budget: budgetOf(body, 'budget', document.org.budget),
        keyBudgetDefault: budgetOf(body, 'keyBudgetDefault', document.org.keyBudgetDefault),
        lockIdpBindings: lock,
      },
    };
    const org = effectivePolicy([{ source: 'org', layer: after.org.policy }]);
    assertKeyDefaultFits(after.org.keyBudgetDefault, org, 'keyBudgetDefault');
    const review = await reviewed(c, modeOf(c), {
      kind: 'policy.org', target: 'org', before: document, after, remediation: remediationOf(body), acknowledge: acknowledgeOf(body),
      action: 'policy.org_update', resource: { type: 'policy', id: 'cfg_default' }, changedFields: ['orgPolicy', 'budgetLimit'], scopeWorkspaceId: null,
    });
    if (review instanceof Response) return review;
    return send(c, { policy: orgView(currentDocument()), review: reviewJson(review) });
  });

  /**
   * The workspaces a model or provider is restricted to must exist, and an
   * archived one is not given it: that grants nothing now, and a restore
   * would bring the workspace back with access no one reviewed. One that has
   * it already may stay: one listed now, or any while it is in every
   * workspace (`held` undefined), so editing the rest of the list, or
   * restricting it for the first time, is not refused.
   */
  function assertRestrictedTo(workspaceIds: readonly string[] | null, held: readonly string[] | undefined): void {
    for (const id of workspaceIds ?? []) {
      const workspace = state().workspaces.get(id);
      if (workspace === undefined) throw new AccessApiError('unknown_workspace', `no workspace ${id}`, { param: 'workspaces' });
      if (workspace.status === 'archived' && held !== undefined && !held.includes(id)) throw new AccessApiError('workspace_archived', `${workspace.name} is archived; restore it before giving it access`, { param: 'workspaces' });
    }
  }

  /** Every restricted model: the workspaces that may call it. A model not listed is in every workspace. */
  function modelAccessView(document: PolicyDocument): AccessJson {
    return document.modelAccess.map((access) => ({
      modelId: access.modelId,
      workspaces: access.workspaceIds.map((id) => ({ id, slug: findWorkspace(document, id)?.slug ?? null, name: findWorkspace(document, id)?.name ?? null })),
    }));
  }

  router.get('/policy/model-access', (c) => send(c, { object: 'list', data: modelAccessView(currentDocument()) }));

  /**
   * Restrict a model to some workspaces (`workspaces: [ids]`, none for none
   * of them), or let every workspace call it again (`workspaces: "all"`). A
   * workspace created later is not among those listed. Keys lose the model
   * at once, so a restriction is reviewed and acknowledged like any change
   * that reduces access.
   */
  router.put('/policy/model-access', async (c) => {
    const body = await jsonBody(c);
    onlyFields(body, ['modelId', 'workspaces', 'acknowledge']);
    const modelId = body['modelId'];
    if (!isModelId(modelId)) throw invalid('modelId', 'modelId is a model id');
    const document = currentDocument();
    // A model held already may be lifted whatever the catalogue says now.
    if (!document.modelAccess.some((access) => access.modelId === modelId)) assertKnownModels(context.catalogue(), [modelId], 'modelId');
    const raw = body['workspaces'];
    const workspaceIds = raw === 'all' ? null : parseAccessWorkspaces(raw, 'workspaces');
    assertRestrictedTo(workspaceIds, document.modelAccess.find((access) => access.modelId === modelId)?.workspaceIds);
    const after = withModelAccess(document, modelId, workspaceIds);
    const review = await reviewed(c, modeOf(c), {
      kind: 'policy.model_access', target: modelId, before: document, after, remediation: null, acknowledge: acknowledgeOf(body),
      action: 'policy.org_update', resource: { type: 'policy', id: 'cfg_default' }, changedFields: ['orgPolicy'], scopeWorkspaceId: null,
    });
    if (review instanceof Response) return review;
    return send(c, { object: 'list', data: modelAccessView(currentDocument()), review: reviewJson(review) });
  });

  /** Every restricted provider: the workspaces it is on in. A provider not listed is on in every workspace. */
  function providerAccessView(document: PolicyDocument): AccessJson {
    return document.providerAccess.map((access) => ({
      providerId: access.providerId,
      workspaces: access.workspaceIds.map((id) => ({ id, slug: findWorkspace(document, id)?.slug ?? null, name: findWorkspace(document, id)?.name ?? null })),
    }));
  }

  router.get('/policy/provider-access', (c) => send(c, { object: 'list', data: providerAccessView(currentDocument()) }));

  /**
   * Turn an upstream provider off in every workspace but some (`workspaces:
   * [ids]`, none for all of them), or on in every workspace again
   * (`workspaces: "all"`). A workspace created later is not among those
   * listed. Where it is off, a model another ready provider serves routes
   * there instead and a model only it serves cannot be called, so turning
   * one off is reviewed and acknowledged.
   */
  router.put('/policy/provider-access', async (c) => {
    const body = await jsonBody(c);
    onlyFields(body, ['providerId', 'workspaces', 'acknowledge']);
    const providerId = body['providerId'];
    if (!isUpstreamProviderId(providerId)) throw invalid('providerId', 'providerId is a provider id');
    const document = currentDocument();
    // A provider held already may be turned on again whatever the catalogue says now.
    const providers = context.catalogue()?.providers;
    if (providers !== undefined && !document.providerAccess.some((access) => access.providerId === providerId) && !providers.some((provider) => provider.id === providerId)) {
      throw new AccessApiError('unknown_upstream_provider', `${providerId} is not a provider this gateway routes to`, { param: 'providerId' });
    }
    const raw = body['workspaces'];
    const workspaceIds = raw === 'all' ? null : parseAccessWorkspaces(raw, 'workspaces');
    assertRestrictedTo(workspaceIds, document.providerAccess.find((access) => access.providerId === providerId)?.workspaceIds);
    const after = withProviderAccess(document, providerId, workspaceIds);
    const review = await reviewed(c, modeOf(c), {
      kind: 'policy.provider_access', target: providerId, before: document, after, remediation: null, acknowledge: acknowledgeOf(body),
      action: 'policy.org_update', resource: { type: 'policy', id: 'cfg_default' }, changedFields: ['orgPolicy'], scopeWorkspaceId: null,
    });
    if (review instanceof Response) return review;
    return send(c, { object: 'list', data: providerAccessView(currentDocument()), review: reviewJson(review) });
  });

  /**
   * What a workspace's keys can call: each model the gateway serves, with
   * what serves it and whether a key there may call it: not until a provider
   * key is configured, not when every ready provider of it is off there, not
   * when the organisation restricts it to other workspaces, not when the
   * workspace allows only listed models, and none while the workspace is
   * paused; what each model it can call costs there. And each provider: on
   * there or not, ready, and how many of its models the workspace's keys can
   * call through it, custom models included (`customModelProviders`). Said
   * as the workspace sees it, never naming other workspaces.
   */
  router.get(`${WS}/availability`, (c) => {
    const workspaceId = workspaceIdOf(c);
    const vs = state();
    const workspace = vs.workspaces.get(workspaceId);
    if (workspace === undefined) throw new AccessApiError('not_found', 'not found');
    const policy = policyOf(vs, workspaceId);
    const listed = policy.models.value;
    const denied = new Set(deniedModelsIn(vs, workspaceId));
    const off = new Set(deniedProvidersIn(vs, workspaceId));
    // Ready as this workspace's own keys reach it: a key pool can leave a workspace out.
    const catalogue = context.catalogue(workspaceId);
    for (const provider of catalogue?.providers ?? []) {
      if (policy.providerLayers.some((layer) => !layer.providers.includes(provider.id))) off.add(provider.id);
    }
    const reach = catalogue?.reach ?? [];
    // Pausing suspends every inference key there (`requestPolicy`), so it is said before any other reason.
    const status = (model: ModelReach): ModelAvailability =>
      workspace.status === 'paused' ? 'workspace_paused'
        : !model.available ? 'needs_provider_key'
          : model.readyProviders.length > 0 && model.readyProviders.every((provider) => off.has(provider)) ? 'provider_off'
            : denied.has(model.id) ? 'restricted'
              : listed !== 'all' && !listed.includes(model.id) ? 'not_listed'
                : 'available';
    const known = catalogue?.providers ?? [];
    // A provider restricted once but no longer routed to is still said, so it can be turned on again.
    const providers: readonly ProviderReach[] = [
      ...known,
      ...[...vs.providerAccess.keys()].filter((id) => !known.some((provider) => provider.id === id)).map((id) => ({ id, displayName: id, ready: false })),
    ];
    const callable = reach.filter((model) => status(model) === 'available');
    // The prices of what the workspace's keys can call, and nothing else: a reader here may not hold the price list.
    const priceOf = context.deploymentPrices?.();
    const pricesOf = (model: ModelReach): { readonly prices?: readonly DeploymentPrice[] } => {
      if (priceOf === undefined || status(model) !== 'available') return {};
      const reachable = new Set(model.readyProviders.filter((provider) => !off.has(provider)));
      const prices = new Map<string, DeploymentPrice>();
      for (const deploymentId of model.deploymentIds ?? []) {
        const price = priceOf(deploymentId);
        if (price === undefined) continue;
        // A native custom model has one deployment. Its reach names the
        // access-policy owner of its origin, not its sealed pricing provider.
        const accessProvider = model.kind === 'custom' && model.deploymentIds?.length === 1 && model.readyProviders.length === 1
          ? model.readyProviders[0]!
          : price.provider;
        if (!reachable.has(accessProvider)) continue;
        prices.set(JSON.stringify([price.provider, price.model, price.price, price.free]), price);
      }
      return { prices: [...prices.values()].sort((left, right) => (left.provider === right.provider ? (left.model < right.model ? -1 : 1) : left.provider < right.provider ? -1 : 1)) };
    };
    const reply: WorkspaceAvailability = {
      object: 'workspace_availability',
      workspaceId,
      workspaceStatus: workspace.status,
      modelAccess: { mode: listed === 'all' ? 'all' : 'listed', listed: listed === 'all' ? null : [...listed], source: policy.models.source },
      models: reach.map((model) => ({
        id: model.id, kind: model.kind, providers: [...model.providers], status: status(model), restricted: denied.has(model.id), providersOff: model.providers.filter((provider) => off.has(provider)),
        ...pricesOf(model),
      })),
      providers: [...providers]
        .sort((left, right) => (left.displayName < right.displayName ? -1 : left.displayName > right.displayName ? 1 : 0))
        .map((provider) => ({
          id: provider.id,
          displayName: provider.displayName,
          status: off.has(provider.id) ? 'off' : provider.ready ? 'connected' : 'not_configured',
          models: reach.filter((model) => model.providers.includes(provider.id)).length,
          callableModels: off.has(provider.id) ? 0 : callable.filter((model) => model.readyProviders.includes(provider.id)).length,
        })),
    };
    return send(c, reply);
  });

  router.get('/policy/export', (c) => {
    const format = new URL(c.req.url).searchParams.get('format') ?? 'yaml';
    if (format !== 'yaml' && format !== 'json') throw invalid('format', 'format is yaml or json');
    const document = currentDocument();
    c.header('Cache-Control', 'no-store');
    if (format === 'json') return c.json(documentFile(document));
    c.header('Content-Type', 'application/yaml; charset=utf-8');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(exportYaml(document));
  });

  /** The plan of a policy file: every change by path, and its review. */
  function planOf(c: Context, text: unknown): { readonly before: PolicyDocument; readonly after: PolicyDocument; readonly review: AccessReview } {
    if (typeof text !== 'string') throw invalid('document', 'document is the policy file\'s text (YAML or JSON)');
    const current = currentDocument();
    const catalogue = context.catalogue();
    const after = parsePolicyFile(text, current, context.now(), context.identityProviders(), catalogue === undefined ? undefined : {
      model: (modelId) => catalogue.accepts(modelId),
      provider: (providerId) => catalogue.providers?.some((provider) => provider.id === providerId) ?? true,
    });
    assertChangesTighten(current, after);
    assertMayApply(context.principal(c), current, after);
    return { before: current, after, review: reviewOf(c, { kind: 'policy.apply', target: 'document', scopeWorkspaceId: null, before: current, after, remediation: null }) };
  }

  router.post('/policy/plan', async (c) => {
    const body = await jsonBody(c);
    onlyFields(body, ['document']);
    const { review } = planOf(c, body['document']);
    const summary = { create: review.changes.filter((change) => change.op === '+').length, change: review.changes.filter((change) => change.op === '~').length, remove: review.changes.filter((change) => change.op === '-').length };
    return send(c, { object: 'policy_plan', plan: review.changes.map((change) => ({ ...change })), summary, review: reviewJson(review) });
  });

  router.post('/policy/apply', async (c) => {
    const body = await jsonBody(c);
    onlyFields(body, ['document', 'acknowledge']);
    const acknowledge = acknowledgeOf(body);
    // A dry run is the review itself, so it needs no digest yet.
    if (acknowledge === undefined && !dryRun(c)) throw invalid('acknowledge', 'a policy file is applied only with the digest of its reviewed plan');
    const { before, after, review } = planOf(c, body['document']);
    const applied = await reviewed(c, modeOf(c), {
      kind: 'policy.apply', target: 'document', before, after, remediation: null, acknowledge,
      action: 'policy.apply', resource: { type: 'policy', id: 'cfg_default' }, changedFields: ['orgPolicy', 'guardrail', 'workspaceRules', 'idpBindings', 'budgetLimit'], scopeWorkspaceId: null,
    });
    if (applied instanceof Response) return applied;
    return send(c, { object: 'policy_apply', applied: review.changes.length, revision: context.snapshot().revision, review: reviewJson(applied) });
  });

  // ── Templates ────────────────────────────────────────────────────────────

  router.get('/templates', (c) => {
    const filter = context.listFilter(c);
    const keys = context.keys().filter((key) => key.status !== 'revoked' && scopeFilterAdmits(filter, { workspaceId: keyWorkspace(key) }));
    return send(c, {
      object: 'list',
      data: SEEDED_TEMPLATES.map((template) => ({
        ...templateView(template),
        usedBy: keys.filter((key) => isRecord(key.extensions[WORKSPACES_NAMESPACE]) && key.extensions[WORKSPACES_NAMESPACE]['templateId'] === template.id).length,
      })),
    });
  });

  return { bindings: commitBindings, shownBinding };
}

function templateView(template: (typeof SEEDED_TEMPLATES)[number]): Record<string, AccessJson> {
  return {
    object: 'key_template',
    id: template.id,
    slug: template.slug,
    name: template.name,
    description: template.description,
    kind: template.kind,
    lifetimeDays: template.lifetimeDays,
    budget: template.budget === null ? null : { window: template.budget.window, limit: moneyText(template.budget.limitNanoUsd) },
    rpm: template.rpm,
    asksHeldBy: template.asksHeldBy,
    seeded: true,
  };
}

/**
 * A policy file is checked entry by entry against what the applier holds: the
 * org's policy and every workspace's guardrail need `workspaces.manage`, a
 * workspace's rules its `workspace_rules.manage`, and its identity-provider
 * bindings its `idp_bindings.manage`. Nothing is applied unless all of it may be.
 */
function assertMayApply(principal: ControlPrincipal, before: PolicyDocument, after: PolicyDocument): void {
  if (principal.kind === 'master') return;
  const need = (permission: string, workspaceId: string | null, path: string) => {
    if (!reads(principal, permission, workspaceId)) throw new AccessApiError('permission_denied', `${path} needs ${permission}`, { param: path, permission });
  };
  if (JSON.stringify(before.org) !== JSON.stringify(after.org)) need('workspaces.manage', null, 'org');
  for (const next of after.workspaces) {
    const previous = findWorkspace(before, next.id);
    const at = `workspaces.${next.slug}`;
    if (previous === undefined) {
      need('workspaces.manage', null, at);
      if (next.idpBindings.length > 0) need('idp_bindings.manage', next.id, `${at}.idpBindings`);
      continue;
    }
    const { rules: previousRules, idpBindings: previousBindings, ...previousRest } = previous;
    const { rules, idpBindings, ...rest } = next;
    if (JSON.stringify(previousRest) !== JSON.stringify(rest)) need('workspaces.manage', null, at);
    if (JSON.stringify(previousRules) !== JSON.stringify(rules)) need('workspace_rules.manage', next.id, `${at}.rules`);
    if (JSON.stringify(previousBindings) !== JSON.stringify(idpBindings)) need('idp_bindings.manage', next.id, `${at}.idpBindings`);
  }
  if (JSON.stringify(before.modelAccess) !== JSON.stringify(after.modelAccess)) need('workspaces.manage', null, 'modelAccess');
  if (JSON.stringify(before.providerAccess) !== JSON.stringify(after.providerAccess)) need('workspaces.manage', null, 'providerAccess');
}
