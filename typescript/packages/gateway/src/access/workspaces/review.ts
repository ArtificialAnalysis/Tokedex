// The review every access-reducing change goes through, and the digest that
// binds an acknowledgement to exactly what was reviewed.
//
// A review compares two policy documents over the live keys, config virtual
// keys included: which keys lose a model, stop working (a pause), or get a
// lower rate; which budgets go down (a workspace's per-key default compared
// with the organisation's that takes over where it goes); which keys the new
// issuance rules flag (they keep working, and are shortened only if the
// reviewer chooses the remediation); and what widens access (a group bound to
// a role, a budget removed, a workspace resumed). A change to one workspace
// reads only that workspace's keys, so its review names no key in another
// workspace and its remediation shortens none; the org policy and a policy
// file read every workspace's. A reader the gate refuses the config virtual
// keys (install-wide `inference_keys.read`) is told what the change does to
// each of them, never which keys they are.
// Its digest covers the store revision it was computed at, the change, every
// effect, the remediation and who is asking, so an acknowledgement is refused
// (`review_stale`) once anything it depended on moved, and it is recomputed
// inside the commit that applies it. The config virtual keys enter it only
// through what the change does to them, so a config change makes it stale
// exactly when it changes what the review says.

import { createHash } from 'node:crypto';
import {
  AccessApiError,
  canonicalGrants,
  canonicalJson,
  iso,
  isoOrNull,
  isPlaygroundKey,
  principalAllows,
  windowStart,
  type AccessJson,
  type AccessKeyRecord,
  type ControlPrincipal,
} from '../contract/index.js';
import { budgetSettingView, diffDocuments, findWorkspace, modelsKeptFrom, providersOffIn, type BudgetSetting, type DocumentChange, type PolicyDocument, type WorkspaceDocument } from './document.js';
import { keyWorkspace } from './keys.js';
import { WORKSPACE_ROLE_RANK, type IdpBinding, type PolicyLayer } from './model.js';
import { effectivePolicy, type EffectivePolicy } from './policy.js';

const DAY_MS = 86_400_000;

export const REVIEW_KINDS = [
  'workspace.create',
  'workspace.update',
  'workspace.guardrail',
  'workspace.rules',
  'workspace.pause',
  'workspace.resume',
  'workspace.archive',
  'workspace.idp_bindings',
  'policy.org',
  'policy.model_access',
  'policy.provider_access',
  'policy.apply',
] as const;

export type ReviewKind = (typeof REVIEW_KINDS)[number];

/**
 * Changes whose review is always acknowledged, whatever they touch today,
 * unless they change nothing. A policy file is applied only with its plan's
 * digest, so its review asks for one even when the file changes nothing.
 */
const ALWAYS_ACKNOWLEDGED: ReadonlySet<ReviewKind> = new Set(['workspace.pause', 'workspace.archive', 'workspace.idp_bindings', 'policy.apply']);

export const CLAMP_CHOICES = [1, 7, 30] as const;

export interface Remediation {
  /** Shorten keys the new lifetime flags: to fit, and already-overdue ones to this many days from now. */
  readonly clampExpiryDays: (typeof CLAMP_CHOICES)[number];
}

export interface ReviewInput {
  readonly kind: ReviewKind;
  /** What the change is about: `org`, a workspace id, or `document`. */
  readonly target: string;
  /**
   * The one workspace whose keys the review reads, or null for every
   * workspace's (the org policy and a policy file). A workspace's change is
   * reviewed over its own keys whether or not its policy changes, since
   * re-applying its rules with a remediation shortens them too.
   */
  readonly scopeWorkspaceId: string | null;
  /** When set, the review reads only these workspaces' keys, whatever its scope. */
  readonly reviewWorkspaceIds?: readonly string[];
  readonly before: PolicyDocument;
  readonly after: PolicyDocument;
  readonly keys: readonly AccessKeyRecord[];
  /** The store revision both documents and the keys were read at. */
  readonly revision: number;
  readonly now: number;
  readonly principal: ControlPrincipal;
  readonly remediation: Remediation | null;
  /** What else the change does beyond the documents (an archive's people and admin keys), reviewed and digested with it. */
  readonly details?: Record<string, AccessJson>;
  /**
   * Each model a key may name, by id: the providers ready to serve it now (a
   * router's through its candidates). What a provider turned off takes
   * from a workspace; without it, turning one off is still reviewed, naming
   * no model.
   */
  readonly providerReach?: ReadonlyMap<string, readonly string[]>;
  /**
   * The identity providers whose pushed SCIM groups decide roles: a binding
   * change reaches the people they provision in its own commit, and everyone
   * else at their next sign-in.
   */
  readonly pushedGroupProviders?: ReadonlySet<string>;
}

type Json = Record<string, AccessJson>;

export interface AccessReview {
  readonly object: 'access_review';
  readonly kind: ReviewKind;
  readonly target: string;
  readonly baseRevision: number;
  readonly changes: readonly DocumentChange[];
  readonly keysLosingModels: readonly Json[];
  readonly keysSuspended: readonly Json[];
  readonly limitsLowered: readonly Json[];
  readonly budgetsLowered: readonly Json[];
  readonly nonCompliant: readonly Json[];
  readonly newlyNonCompliant: readonly string[];
  readonly remediation: Remediation | null;
  readonly remediationEffects: readonly Json[];
  readonly widening: readonly Json[];
  readonly bindingsNarrowed: readonly Json[];
  /** Each provider newly turned off in a workspace: the models nothing else there can serve, and those that route elsewhere. */
  readonly providersNarrowed: readonly Json[];
  readonly details: Json | null;
  readonly counts: Readonly<Record<string, number>>;
  readonly requiresAcknowledgment: boolean;
  /** `sha256:<hex>`; what an acknowledgement must name. */
  readonly digest: string;
}

/** A policy as a review reads it: the effective policy, and its models as a Set (null when every model is allowed). */
interface ReviewedPolicy {
  readonly policy: EffectivePolicy;
  readonly models: ReadonlySet<string> | null;
}

/** One workspace on either side of the change: everything a review reads from it, whichever key it is reviewing. */
interface ReviewedWorkspace {
  readonly before: WorkspaceDocument | undefined;
  readonly after: WorkspaceDocument | undefined;
  readonly policyBefore: ReviewedPolicy;
  readonly policyAfter: ReviewedPolicy;
  /** The restricted models newly kept from the workspace by this change. */
  readonly newlyKept: readonly string[];
  readonly offBefore: ReadonlySet<string>;
  readonly offAfter: ReadonlySet<string>;
}

/** Whether a model has a ready provider not turned off: what a workspace's provider restrictions leave it. */
function servedThrough(ready: readonly string[], off: ReadonlySet<string>): boolean {
  return ready.some((provider) => !off.has(provider));
}

function reviewedPolicy(org: PolicyLayer, workspace: WorkspaceDocument | undefined): ReviewedPolicy {
  const policy = effectivePolicy([
    { source: 'org', layer: org },
    { source: 'guardrail', layer: workspace?.guardrail ?? {} },
    { source: 'rules', layer: workspace?.rules ?? {} },
  ]);
  const models = policy.models.value;
  return { policy, models: models === 'all' ? null : new Set(models) };
}

function offUnderPolicy(document: PolicyDocument, workspaceId: string, known: Iterable<string>): ReadonlySet<string> {
  const off = new Set(providersOffIn(document, workspaceId));
  const layers = reviewedPolicy(document.org.policy, findWorkspace(document, workspaceId)).policy.providerLayers;
  for (const provider of known) if (layers.some((layer) => !layer.providers.includes(provider))) off.add(provider);
  return off;
}

/** The models a key reaches under a policy: the policy's, in its order, within the key's own list when it has one. */
function modelsOf(policy: EffectivePolicy, key: AccessKeyRecord): readonly string[] | 'all' {
  const models = policy.models.value;
  if (key.allowedModels === null) return models;
  if (models === 'all') return key.allowedModels;
  const allowed = new Set(key.allowedModels);
  return models.filter((model) => allowed.has(model));
}

function rpmOf(policy: EffectivePolicy, key: AccessKeyRecord): number | null {
  const values = [key.limits.rpm, policy.keyRpmMax.value].filter((value): value is number => value !== null);
  return values.length === 0 ? null : Math.min(...values);
}

/**
 * Why a key does not meet a policy's issuance rules, if it does not. `day` is
 * the start of the review's UTC day: a key outlives the lifetime when it
 * expires after the end of the last day it may live, so a key minted today
 * under the rule always meets it.
 */
function complianceProblems({ policy, models: ceiling }: ReviewedPolicy, key: AccessKeyRecord, day: number): readonly string[] {
  const problems: string[] = [];
  const maxDays = policy.maxKeyLifetimeDays.value;
  if (maxDays !== null && (key.expiresAt === null || key.expiresAt > day + (maxDays + 1) * DAY_MS)) problems.push('lifetime');
  if (ceiling !== null && key.allowedModels !== null && key.allowedModels.some((model) => !ceiling.has(model))) problems.push('models');
  if (key.allowedProviders !== null && policy.providerLayers.some((layer) => key.allowedProviders!.some((provider) => !layer.providers.includes(provider)))) problems.push('providers');
  const rpmMax = policy.keyRpmMax.value;
  if (rpmMax !== null && key.limits.rpm !== null && key.limits.rpm > rpmMax) problems.push('rpm');
  return problems;
}

function budgetLowered(before: BudgetSetting | null, after: BudgetSetting | null): boolean {
  if (after === null) return false;
  return before === null || before.window !== after.window || after.limitNanoUsd < before.limitNanoUsd;
}

function budgetRaised(before: BudgetSetting | null, after: BudgetSetting | null): boolean {
  if (before === null) return false;
  return after === null || (after.window === before.window && after.limitNanoUsd > before.limitNanoUsd);
}

/**
 * The per-key default a workspace's keys have in one window: the workspace's
 * own there, which replaces the organisation's for them, or else the
 * organisation's.
 */
function keyDefaultIn(own: BudgetSetting | null, org: BudgetSetting | null, window: BudgetSetting['window']): BudgetSetting | null {
  return own?.window === window ? own : org?.window === window ? org : null;
}

function bindingKey(binding: IdpBinding): string {
  return `${binding.providerId}\u0000${binding.group}`;
}

/** Who is asking: part of the digest, so a review never serves as another principal's acknowledgement. */
export function principalScope(principal: ControlPrincipal): Json {
  switch (principal.kind) {
    case 'master':
      return { kind: 'master' };
    case 'management_key':
      return { kind: 'management_key', id: principal.keyId, grants: JSON.parse(JSON.stringify(canonicalGrants(principal.grants))) as AccessJson };
    case 'user':
      return { kind: 'user', id: principal.userId, grants: JSON.parse(JSON.stringify(canonicalGrants(principal.grants))) as AccessJson };
  }
}

export function reviewDigest(content: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson({ v: 'um-workspaces.v1/review', ...(content as object) }), 'utf8').digest('hex')}`;
}

export function computeReview(input: ReviewInput): AccessReview {
  const { before, after } = input;
  // Time enters a review only as its UTC day, so the review a person reads is
  // the one their acknowledgement is checked against, however long they read.
  const day = windowStart('day', input.now);
  const byId = (keys: readonly Json[]) => [...keys].sort((left, right) => (String(left['keyId']) < String(right['keyId']) ? -1 : 1));
  const keysLosingModels: Json[] = [];
  const keysSuspended: Json[] = [];
  const limitsLowered: Json[] = [];
  const nonCompliant: Json[] = [];
  const newlyNonCompliant: string[] = [];
  const remediationEffects: Json[] = [];

  // Every key in a workspace reads the same policies, so each workspace's are
  // worked out once per review.
  const workspaces = new Map<string, ReviewedWorkspace>();
  const knownProviders = new Set([...(input.providerReach?.values() ?? [])].flat());
  const reviewedWorkspace = (workspaceId: string): ReviewedWorkspace => {
    let reviewed = workspaces.get(workspaceId);
    if (reviewed === undefined) {
      const beforeWorkspace = findWorkspace(before, workspaceId);
      const afterWorkspace = findWorkspace(after, workspaceId);
      const keptBefore = modelsKeptFrom(before, workspaceId);
      const offBefore = offUnderPolicy(before, workspaceId, knownProviders);
      const offAfter = offUnderPolicy(after, workspaceId, knownProviders);
      reviewed = {
        before: beforeWorkspace,
        after: afterWorkspace,
        policyBefore: reviewedPolicy(before.org.policy, beforeWorkspace),
        policyAfter: reviewedPolicy(after.org.policy, afterWorkspace),
        newlyKept: [...modelsKeptFrom(after, workspaceId)].filter((model) => !keptBefore.has(model)).sort(),
        offBefore,
        offAfter,
      };
      workspaces.set(workspaceId, reviewed);
    }
    return reviewed;
  };

  for (const key of input.keys) {
    if (key.type !== 'inference' || key.status === 'revoked' || isPlaygroundKey(key)) continue;
    if (key.expiresAt !== null && key.expiresAt <= day) continue;
    const workspaceId = keyWorkspace(key);
    if (workspaceId === null || (input.scopeWorkspaceId !== null && workspaceId !== input.scopeWorkspaceId)) continue;
    if (input.reviewWorkspaceIds !== undefined && !input.reviewWorkspaceIds.includes(workspaceId)) continue;
    const workspace = reviewedWorkspace(workspaceId);
    const policyBefore = workspace.policyBefore.policy;
    const policyAfter = workspace.policyAfter.policy;
    const shown = { keyId: key.keyId, name: key.name, workspaceId };

    const modelsBefore = modelsOf(policyBefore, key);
    const modelsAfter = modelsOf(policyAfter, key);
    // A model restricted to other workspaces, which the key could call before.
    const restricted = workspace.newlyKept.filter((model) => modelsBefore === 'all' || modelsBefore.includes(model));
    // A model the key could call before that no provider still on there serves.
    const providerOff = [...(input.providerReach ?? [])].filter(([model, ready]) => {
      if ((modelsBefore !== 'all' && !modelsBefore.includes(model)) || restricted.includes(model) || modelsKeptFrom(before, workspaceId).has(model)) return false;
      const scoped = key.allowedProviders === null ? ready : ready.filter((provider) => key.allowedProviders!.includes(provider));
      return servedThrough(scoped, workspace.offBefore) && !servedThrough(scoped, workspace.offAfter);
    }).map(([model]) => model).sort();
    const narrowed = modelsAfter !== 'all' && (modelsBefore === 'all' || modelsBefore.some((model) => !new Set(modelsAfter).has(model)));
    if (narrowed || restricted.length > 0 || providerOff.length > 0) {
      keysLosingModels.push({
        ...shown,
        before: modelsBefore === 'all' ? 'all' : [...modelsBefore],
        after: modelsAfter === 'all' ? 'all' : [...modelsAfter],
        ...(restricted.length === 0 ? {} : { restricted }),
        ...(providerOff.length === 0 ? {} : { providerOff }),
      });
    }

    const running = key.status === 'active' && (workspace.before?.status ?? 'active') === 'active';
    if (running && workspace.after !== undefined && workspace.after.status !== 'active') keysSuspended.push(shown);

    const rpmBefore = rpmOf(policyBefore, key);
    const rpmAfter = rpmOf(policyAfter, key);
    if (rpmAfter !== null && (rpmBefore === null || rpmAfter < rpmBefore)) limitsLowered.push({ ...shown, field: 'rpm', before: rpmBefore, after: rpmAfter });

    const problemsAfter = complianceProblems(workspace.policyAfter, key, day);
    if (problemsAfter.length > 0) {
      nonCompliant.push({ ...shown, reasons: [...problemsAfter], expiresAt: isoOrNull(key.expiresAt) });
      const problemsBefore = complianceProblems(workspace.policyBefore, key, day);
      if (problemsAfter.some((problem) => !problemsBefore.includes(problem))) newlyNonCompliant.push(key.keyId);
    }
    const maxDays = policyAfter.maxKeyLifetimeDays.value;
    if (input.remediation !== null && maxDays !== null && problemsAfter.includes('lifetime')) {
      // To fit, or, for a key already past it, to the end of the chosen day from today.
      const fit = Math.max(key.createdAt + maxDays * DAY_MS, day + (input.remediation.clampExpiryDays + 1) * DAY_MS);
      const next = key.expiresAt === null ? fit : Math.min(key.expiresAt, fit);
      if (next !== key.expiresAt) remediationEffects.push({ ...shown, expiresAt: isoOrNull(key.expiresAt), shortenedTo: iso(next) });
    }
  }

  const budgetsLowered: Json[] = [];
  const widening: Json[] = [];
  const bindingsNarrowed: Json[] = [];
  // A budget on a workspace this change creates holds back no key yet.
  const compareBudget = (path: string, left: BudgetSetting | null, right: BudgetSetting | null, created = false) => {
    if (!created && budgetLowered(left, right)) budgetsLowered.push({ path, before: budgetSettingView(left), after: budgetSettingView(right) });
    else if (budgetRaised(left, right)) widening.push({ path, reason: right === null ? 'budget removed' : 'budget raised', before: budgetSettingView(left), after: budgetSettingView(right) });
  };
  compareBudget('org.budget', before.org.budget, after.org.budget);
  compareBudget('org.keyBudgetDefault', before.org.keyBudgetDefault, after.org.keyBudgetDefault);
  // Locking bindings takes their editing away from every workspace admin.
  if (!before.org.lockIdpBindings && after.org.lockIdpBindings) bindingsNarrowed.push({ path: 'org.lockIdpBindings', takesEffect: 'now' });
  if (before.org.lockIdpBindings && !after.org.lockIdpBindings) widening.push({ path: 'org.lockIdpBindings', reason: 'workspace admins may bind groups to roles' });
  for (const next of after.workspaces) {
    const previous = findWorkspace(before, next.id);
    const at = `workspaces.${next.slug}`;
    compareBudget(`${at}.budget`, previous?.budget ?? null, next.budget, previous === undefined);
    // What the workspace's keys have, in each window its own default names on
    // either side: removing one, or moving it to another window, hands its
    // keys the organisation's there, which may be lower.
    const ownBefore = previous?.keyBudgetDefault ?? null;
    if (canonicalJson(ownBefore) !== canonicalJson(next.keyBudgetDefault)) {
      const windows = new Set([ownBefore?.window, next.keyBudgetDefault?.window].filter((window) => window !== undefined));
      for (const window of windows) {
        compareBudget(`${at}.keyBudgetDefault`, keyDefaultIn(ownBefore, before.org.keyBudgetDefault, window), keyDefaultIn(next.keyBudgetDefault, after.org.keyBudgetDefault, window), previous === undefined);
      }
    }
    if (previous !== undefined && previous.status !== 'active' && next.status === 'active') widening.push({ path: `${at}.status`, reason: 'workspace resumed' });
    // Binding a group to a role hands that role to everyone the provider puts in it.
    const held = new Map((previous?.idpBindings ?? []).map((binding) => [bindingKey(binding), binding]));
    for (const binding of next.idpBindings) {
      const was = held.get(bindingKey(binding));
      if (was === undefined || WORKSPACE_ROLE_RANK[binding.role] > WORKSPACE_ROLE_RANK[was.role]) {
        widening.push({ path: `${at}.idpBindings`, reason: was === undefined ? 'group bound to a role' : 'group bound to a higher role', providerId: binding.providerId, group: binding.group, role: binding.role });
      }
    }
    // A binding's budget is each member's budget there: raising or removing it widens, lowering it is reviewed as any budget lowered.
    for (const key of new Set([...held.keys(), ...next.idpBindings.map(bindingKey)])) {
      const was = held.get(key);
      const now = next.idpBindings.find((binding) => bindingKey(binding) === key);
      const binding = now ?? was!;
      compareBudget(`${at}.idpBindings.${binding.providerId}/${binding.group}.budget`, was?.budget ?? null, now?.budget ?? null, was === undefined);
    }
    const bound = new Map(next.idpBindings.map((binding) => [bindingKey(binding), binding]));
    for (const binding of previous?.idpBindings ?? []) {
      const becomes = bound.get(bindingKey(binding));
      if (becomes === undefined || WORKSPACE_ROLE_RANK[becomes.role] < WORKSPACE_ROLE_RANK[binding.role]) {
        bindingsNarrowed.push({ path: `${at}.idpBindings`, providerId: binding.providerId, group: binding.group, before: binding.role, after: becomes?.role ?? null, takesEffect: input.pushedGroupProviders?.has(binding.providerId) === true ? 'now for people the provider provisions, next sign-in for others' : 'next sign-in' });
      }
    }
  }

  // A model allowed in a workspace that was kept from it, and a provider turned on again there.
  const providersNarrowed: Json[] = [];
  for (const workspace of after.workspaces) {
    const keptBefore = modelsKeptFrom(before, workspace.id);
    const keptAfter = modelsKeptFrom(after, workspace.id);
    const allowed = [...keptBefore].filter((model) => !keptAfter.has(model)).sort();
    if (allowed.length > 0) widening.push({ path: `workspaces.${workspace.slug}.models`, reason: 'models allowed again', models: allowed });
    // A workspace this change creates has no traffic to move yet.
    if (findWorkspace(before, workspace.id) === undefined) continue;
    const offBefore = offUnderPolicy(before, workspace.id, knownProviders);
    const offAfter = offUnderPolicy(after, workspace.id, knownProviders);
    const onAgain = [...offBefore].filter((provider) => !offAfter.has(provider)).sort();
    if (onAgain.length > 0) widening.push({ path: `workspaces.${workspace.slug}.providers`, reason: 'providers allowed again', providers: onAgain });
    // Turning a provider off moves its traffic even where every model still answers, so it is always reviewed.
    // Only models the workspace's keys could call count: not one its policy leaves off its list.
    const allowedBefore = reviewedPolicy(before.org.policy, findWorkspace(before, workspace.id)).models;
    for (const providerId of [...offAfter].filter((provider) => !offBefore.has(provider)).sort()) {
      const served = [...(input.providerReach ?? [])].filter(([model, ready]) =>
        ready.includes(providerId) && !keptBefore.has(model) && (allowedBefore === null || allowedBefore.has(model)) && servedThrough(ready, offBefore));
      providersNarrowed.push({
        path: `providerAccess.${providerId}`,
        providerId,
        workspace: workspace.slug,
        unreachable: served.filter(([, ready]) => !servedThrough(ready, offAfter)).map(([model]) => model).sort(),
        rerouted: served.filter(([, ready]) => servedThrough(ready, offAfter)).map(([model]) => model).sort(),
      });
    }
  }

  const changes = diffDocuments(before, after);
  const sorted = {
    keysLosingModels: byId(keysLosingModels),
    keysSuspended: byId(keysSuspended),
    limitsLowered: byId(limitsLowered),
    nonCompliant: byId(nonCompliant),
    remediationEffects: byId(remediationEffects),
  };
  const content = {
    baseRevision: input.revision,
    kind: input.kind,
    target: input.target,
    changes,
    ...sorted,
    budgetsLowered,
    newlyNonCompliant: [...newlyNonCompliant].sort(),
    remediation: input.remediation,
    widening,
    bindingsNarrowed,
    providersNarrowed,
    details: input.details ?? null,
    principal: principalScope(input.principal),
  };
  const reduces = reducesAccess({ ...sorted, budgetsLowered, newlyNonCompliant: content.newlyNonCompliant, bindingsNarrowed, providersNarrowed });
  return {
    object: 'access_review',
    kind: input.kind,
    target: input.target,
    baseRevision: input.revision,
    changes,
    ...sorted,
    budgetsLowered,
    newlyNonCompliant: content.newlyNonCompliant,
    remediation: input.remediation,
    widening,
    bindingsNarrowed,
    providersNarrowed,
    details: input.details ?? null,
    counts: {
      changes: changes.length,
      keysLosingModels: sorted.keysLosingModels.length,
      keysSuspended: sorted.keysSuspended.length,
      limitsLowered: sorted.limitsLowered.length,
      budgetsLowered: budgetsLowered.length,
      nonCompliant: sorted.nonCompliant.length,
      newlyNonCompliant: newlyNonCompliant.length,
      widening: widening.length,
      bindingsNarrowed: bindingsNarrowed.length,
      providersNarrowed: providersNarrowed.length,
    },
    requiresAcknowledgment: reduces || input.kind === 'policy.apply' || (ALWAYS_ACKNOWLEDGED.has(input.kind) && changes.length > 0),
    digest: reviewDigest(content),
  };
}

export function reviewJson(review: AccessReview): AccessJson {
  return JSON.parse(JSON.stringify(review)) as AccessJson;
}

type Narrowing = Pick<AccessReview, 'keysLosingModels' | 'keysSuspended' | 'limitsLowered' | 'budgetsLowered' | 'newlyNonCompliant' | 'bindingsNarrowed' | 'providersNarrowed' | 'remediationEffects'>;

function reducesAccess(review: Narrowing): boolean {
  return review.keysLosingModels.length + review.keysSuspended.length + review.limitsLowered.length + review.budgetsLowered.length
    + review.newlyNonCompliant.length + review.bindingsNarrowed.length + review.providersNarrowed.length + review.remediationEffects.length > 0;
}

/**
 * 409 `review_required`: nobody acknowledged a change that reduces access, or
 * one of the kinds always reviewed (a pause, an archive, a binding change, a
 * policy file) that may only widen it.
 */
export function reviewRequired(review: AccessReview): AccessApiError {
  const why = reducesAccess(review) ? 'this change reduces access' : 'this kind of change is always reviewed';
  return new AccessApiError('review_required', `${why}: review it, then send its digest as acknowledge`, { extra: { review: reviewJson(review) } });
}

/** 409 `review_stale`: something the review depended on moved; here is the fresh one. */
export function reviewStale(review: AccessReview): AccessApiError {
  return new AccessApiError('review_stale', 'something changed since this review; check the refreshed review and acknowledge it', { extra: { review: reviewJson(review) } });
}

/**
 * The acknowledgement rule, applied before a mutation is journaled and again
 * inside its plan: a digest must match the review as it is now, and a review
 * that reduces access must be acknowledged.
 */
export function assertAcknowledged(review: AccessReview, acknowledge: string | undefined): void {
  if (acknowledge !== undefined && acknowledge !== review.digest) throw reviewStale(review);
  if (acknowledge === undefined && review.requiresAcknowledgment) throw reviewRequired(review);
}
