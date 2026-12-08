// The organisation's policy as one document: the org layer and budgets, and
// every workspace's metadata, guardrail, rules, budgets and
// identity-provider bindings. It is what `GET /policy/export` writes, what a
// policy file plans and applies, and what every policy route changes one part
// of, so a guardrail edit, a pause and a policy file are reviewed by the same
// engine and written by the same code. It never holds a key, a secret or who
// holds which role.

import { canonicalJson, newEntityId, type AccessJson, type AccessTx, type BudgetTarget, type BudgetWindow } from '../contract/index.js';
import {
  DEFAULT_ORG_POLICY,
  DEFAULT_WORKSPACE_ID,
  bindingView,
  canonicalBindings,
  moneyText,
  policyLayerView,
  type IdpBinding,
  type OrgPolicyRecord,
  type PolicyLayer,
  type WorkspacePurpose,
  type WorkspaceRecord,
  type WorkspaceStatus,
} from './model.js';
import { MODEL_ACCESS_KIND, ORG_POLICY_KIND, PROVIDER_ACCESS_KIND, WORKSPACE_KIND, type WorkspacesState } from './state.js';

export interface BudgetSetting {
  readonly window: BudgetWindow;
  readonly limitNanoUsd: number;
}

export interface WorkspaceDocument {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly purpose: WorkspacePurpose | null;
  readonly tags: readonly string[];
  readonly status: WorkspaceStatus;
  readonly statusReason: string | null;
  readonly guardrail: PolicyLayer;
  readonly rules: PolicyLayer;
  /** The workspace's own budget (`workspace:<id>`). */
  readonly budget: BudgetSetting | null;
  /** Every key's default budget in it (`each:key@<id>`). */
  readonly keyBudgetDefault: BudgetSetting | null;
  readonly idpBindings: readonly IdpBinding[];
}

export interface OrgDocument {
  readonly policy: PolicyLayer;
  readonly lockIdpBindings: boolean;
  /** The org budget (`org`). */
  readonly budget: BudgetSetting | null;
  /** Every key's default budget (`each:key`). */
  readonly keyBudgetDefault: BudgetSetting | null;
}

/** One restricted model: only these workspaces may call it (none, for none of them). */
export interface ModelAccessDocument {
  readonly modelId: string;
  /** Sorted. */
  readonly workspaceIds: readonly string[];
}

/** One restricted upstream provider: on only in these workspaces (none, for none of them). */
export interface ProviderAccessDocument {
  readonly providerId: string;
  /** Sorted. */
  readonly workspaceIds: readonly string[];
}

export interface PolicyDocument {
  readonly org: OrgDocument;
  /** By id, the Default workspace first. */
  readonly workspaces: readonly WorkspaceDocument[];
  /** The restricted models, by model id; every other model is in every workspace. */
  readonly modelAccess: readonly ModelAccessDocument[];
  /** The restricted providers, by provider id; every other provider is on in every workspace. */
  readonly providerAccess: readonly ProviderAccessDocument[];
}

/** The limits half of the access snapshot, as far as this document reads it. */
export interface BudgetView {
  readonly explicit: ReadonlyMap<string, readonly { readonly window: BudgetWindow; readonly limitNanoUsd: number }[]>;
  readonly defaults: readonly { readonly withinWorkspaceId: string | null; readonly window: BudgetWindow; readonly limitNanoUsd: number }[];
}

const WINDOW_ORDER: readonly BudgetWindow[] = ['month', 'week', 'day', 'total'];

function first<T extends { readonly window: BudgetWindow }>(rules: readonly T[]): T | undefined {
  return [...rules].sort((left, right) => WINDOW_ORDER.indexOf(left.window) - WINDOW_ORDER.indexOf(right.window))[0];
}

function setting(rule: { readonly window: BudgetWindow; readonly limitNanoUsd: number } | undefined): BudgetSetting | null {
  return rule === undefined ? null : { window: rule.window, limitNanoUsd: rule.limitNanoUsd };
}

function keyDefault(budgets: BudgetView | undefined, workspaceId: string | null): BudgetSetting | null {
  return setting(first((budgets?.defaults ?? []).filter((rule) => rule.withinWorkspaceId === workspaceId)));
}

export function workspaceDocument(id: string, workspace: WorkspaceRecord, budgets: BudgetView | undefined): WorkspaceDocument {
  return {
    id,
    slug: workspace.slug,
    name: workspace.name,
    purpose: workspace.purpose,
    tags: workspace.tags,
    status: workspace.status,
    statusReason: workspace.statusReason,
    guardrail: workspace.guardrail,
    rules: workspace.rules,
    budget: setting(first(budgets?.explicit.get(`workspace:${id}`) ?? [])),
    keyBudgetDefault: keyDefault(budgets, id),
    idpBindings: workspace.idpBindings,
  };
}

export function documentOf(vs: WorkspacesState, budgets: BudgetView | undefined): PolicyDocument {
  const ids = [...vs.workspaces.keys()].sort((left, right) => (left === DEFAULT_WORKSPACE_ID ? -1 : right === DEFAULT_WORKSPACE_ID ? 1 : left < right ? -1 : 1));
  return {
    org: {
      policy: vs.org.policy,
      lockIdpBindings: vs.org.lockIdpBindings,
      budget: setting(first(budgets?.explicit.get('org:org_default') ?? [])),
      keyBudgetDefault: keyDefault(budgets, null),
    },
    workspaces: ids.map((id) => workspaceDocument(id, vs.workspaces.get(id)!, budgets)),
    modelAccess: [...vs.modelAccess].sort(([left], [right]) => (left < right ? -1 : 1)).map(([modelId, access]) => ({ modelId, workspaceIds: access.workspaceIds })),
    providerAccess: [...vs.providerAccess].sort(([left], [right]) => (left < right ? -1 : 1)).map(([providerId, access]) => ({ providerId, workspaceIds: access.workspaceIds })),
  };
}

/** The document with one model's access changed: restricted to `workspaceIds`, or in every workspace again (null). */
export function withModelAccess(document: PolicyDocument, modelId: string, workspaceIds: readonly string[] | null): PolicyDocument {
  const others = document.modelAccess.filter((access) => access.modelId !== modelId);
  const next = workspaceIds === null ? others : [...others, { modelId, workspaceIds: [...workspaceIds].sort() }];
  return { ...document, modelAccess: next.sort((left, right) => (left.modelId < right.modelId ? -1 : 1)) };
}

/** The restricted models a workspace may not call, under a document. */
export function modelsKeptFrom(document: PolicyDocument, workspaceId: string): ReadonlySet<string> {
  return new Set(document.modelAccess.filter((access) => !access.workspaceIds.includes(workspaceId)).map((access) => access.modelId));
}

/** The document with one provider's access changed: on only in `workspaceIds`, or in every workspace again (null). */
export function withProviderAccess(document: PolicyDocument, providerId: string, workspaceIds: readonly string[] | null): PolicyDocument {
  const others = document.providerAccess.filter((access) => access.providerId !== providerId);
  const next = workspaceIds === null ? others : [...others, { providerId, workspaceIds: [...workspaceIds].sort() }];
  return { ...document, providerAccess: next.sort((left, right) => (left.providerId < right.providerId ? -1 : 1)) };
}

/** The providers turned off in a workspace, under a document. */
export function providersOffIn(document: PolicyDocument, workspaceId: string): ReadonlySet<string> {
  return new Set(document.providerAccess.filter((access) => !access.workspaceIds.includes(workspaceId)).map((access) => access.providerId));
}

export function withWorkspace(document: PolicyDocument, next: WorkspaceDocument): PolicyDocument {
  const exists = document.workspaces.some((workspace) => workspace.id === next.id);
  return { ...document, workspaces: exists ? document.workspaces.map((workspace) => (workspace.id === next.id ? next : workspace)) : [...document.workspaces, next] };
}

export function findWorkspace(document: PolicyDocument, id: string): WorkspaceDocument | undefined {
  return document.workspaces.find((workspace) => workspace.id === id);
}

// ── Differences ──────────────────────────────────────────────────────────────

export interface DocumentChange {
  readonly op: '+' | '~' | '-';
  readonly path: string;
  readonly before: AccessJson;
  readonly after: AccessJson;
}

function json(value: unknown): AccessJson {
  return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as AccessJson);
}

/** A budget as responses, reviews and policy files show it: money in USD. */
export function budgetSettingView(setting: BudgetSetting | null): AccessJson {
  return setting === null ? null : { window: setting.window, limit: moneyText(setting.limitNanoUsd) };
}

const BUDGET_FIELDS: ReadonlySet<string> = new Set(['budget', 'keyBudgetDefault']);
const LAYER_FIELDS: ReadonlySet<string> = new Set(['policy', 'guardrail', 'rules']);

/**
 * One field of the org or of a workspace as a change shows it. The document
 * holds money in nano-USD; a reader of a review or a plan gets it in USD, as
 * every other response and a policy file have it.
 */
function shownField(field: string, value: unknown): AccessJson {
  if (value === undefined || value === null) return null;
  if (BUDGET_FIELDS.has(field)) return budgetSettingView(value as BudgetSetting);
  if (LAYER_FIELDS.has(field)) return json(policyLayerView(value as PolicyLayer));
  // A binding's budget in dollars, as the API and the policy file write it.
  if (field === 'idpBindings') return (value as readonly IdpBinding[]).map(bindingView);
  return json(value);
}

function shownFields(fields: Record<string, unknown>): AccessJson {
  return Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, shownField(field, value)]));
}

function workspaceFields(workspace: WorkspaceDocument): Record<string, unknown> {
  return {
    slug: workspace.slug,
    name: workspace.name,
    purpose: workspace.purpose,
    tags: workspace.tags,
    status: workspace.status,
    statusReason: workspace.statusReason,
    guardrail: workspace.guardrail,
    rules: workspace.rules,
    budget: workspace.budget,
    keyBudgetDefault: workspace.keyBudgetDefault,
    idpBindings: canonicalBindings(workspace.idpBindings),
  };
}

function diffFields(prefix: string, before: Record<string, unknown>, after: Record<string, unknown>, out: DocumentChange[]): void {
  for (const field of Object.keys({ ...before, ...after }).sort()) {
    const left = before[field];
    const right = after[field];
    if (canonicalJson(left) === canonicalJson(right)) continue;
    const absent = (value: unknown) => value === undefined || value === null;
    out.push({ op: absent(left) ? '+' : absent(right) ? '-' : '~', path: `${prefix}.${field}`, before: shownField(field, left), after: shownField(field, right) });
  }
}

/** A model's access in a review: the slugs of the workspaces that may call it, as a policy file names them. */
function accessJson(document: PolicyDocument, access: { readonly workspaceIds: readonly string[] } | undefined): AccessJson {
  if (access === undefined) return null;
  return access.workspaceIds.map((id) => findWorkspace(document, id)?.slug ?? id);
}

/** What changes from one document to the other, as `+`, `~` and `-` lines by path. */
export function diffDocuments(before: PolicyDocument, after: PolicyDocument): readonly DocumentChange[] {
  const changes: DocumentChange[] = [];
  diffFields('org', before.org as unknown as Record<string, unknown>, after.org as unknown as Record<string, unknown>, changes);
  for (const next of after.workspaces) {
    const previous = findWorkspace(before, next.id);
    if (previous === undefined) {
      changes.push({ op: '+', path: `workspaces.${next.slug}`, before: null, after: shownFields(workspaceFields(next)) });
      continue;
    }
    diffFields(`workspaces.${previous.slug}`, workspaceFields(previous), workspaceFields(next), changes);
  }
  const models = [...new Set([...before.modelAccess, ...after.modelAccess].map((access) => access.modelId))].sort();
  for (const modelId of models) {
    const left = before.modelAccess.find((access) => access.modelId === modelId);
    const right = after.modelAccess.find((access) => access.modelId === modelId);
    if (canonicalJson(left?.workspaceIds ?? null) === canonicalJson(right?.workspaceIds ?? null)) continue;
    // Absent is every workspace: restricting a model adds its line, lifting it removes it.
    changes.push({ op: left === undefined ? '+' : right === undefined ? '-' : '~', path: `modelAccess.${modelId}`, before: accessJson(before, left), after: accessJson(after, right) });
  }
  const providers = [...new Set([...before.providerAccess, ...after.providerAccess].map((access) => access.providerId))].sort();
  for (const providerId of providers) {
    const left = before.providerAccess.find((access) => access.providerId === providerId);
    const right = after.providerAccess.find((access) => access.providerId === providerId);
    if (canonicalJson(left?.workspaceIds ?? null) === canonicalJson(right?.workspaceIds ?? null)) continue;
    changes.push({ op: left === undefined ? '+' : right === undefined ? '-' : '~', path: `providerAccess.${providerId}`, before: accessJson(before, left), after: accessJson(after, right) });
  }
  return changes;
}

// ── Writing a document ───────────────────────────────────────────────────────

function samePolicy(left: PolicyLayer, right: PolicyLayer): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function budgetDraft(target: BudgetTarget, next: BudgetSetting, budgetId: `bud_${string}` | undefined) {
  return {
    ...(budgetId === undefined ? {} : { budgetId }),
    target,
    window: next.window,
    limitNanoUsd: next.limitNanoUsd,
    unknownPrice: 'block' as const,
    alertThresholds: [50, 75, 90, 100],
    note: 'Set by workspace policy',
  };
}

/** Make one policy budget match: remove what the document no longer has, then write what it has. */
function writeBudget(tx: AccessTx, target: BudgetTarget, before: BudgetSetting | null, after: BudgetSetting | null): void {
  if (canonicalJson(before) === canonicalJson(after)) return;
  if (before !== null && (after === null || after.window !== before.window)) {
    const held = tx.budgets.get(target, before.window);
    if (held !== undefined) tx.budgets.remove(held.budgetId, { policy: true });
  }
  if (after !== null) tx.budgets.put(budgetDraft(target, after, tx.budgets.get(target, after.window)?.budgetId), { policy: true });
}

/**
 * Stage everything that differs between two documents: the org policy, each
 * workspace (a guardrail or rules change moves its policy revision) and the
 * policy budgets, in the one transaction the caller's plan runs.
 */
export function writeDocument(tx: AccessTx, before: PolicyDocument, after: PolicyDocument, vs: WorkspacesState): void {
  const orgChanged = !samePolicy(before.org.policy, after.org.policy) || before.org.lockIdpBindings !== after.org.lockIdpBindings;
  if (orgChanged) {
    const current = vs.org ?? DEFAULT_ORG_POLICY;
    const next: OrgPolicyRecord = {
      policy: after.org.policy,
      lockIdpBindings: after.org.lockIdpBindings,
      policyRevision: current.policyRevision + (samePolicy(before.org.policy, after.org.policy) ? 0 : 1),
    };
    tx.entities.put(ORG_POLICY_KIND, 'cfg_default', next);
  }
  writeBudget(tx, { kind: 'org' }, before.org.budget, after.org.budget);
  writeBudget(tx, { kind: 'each', member: 'key' }, before.org.keyBudgetDefault, after.org.keyBudgetDefault);
  for (const next of after.workspaces) {
    const previous = findWorkspace(before, next.id);
    const record = vs.workspaces.get(next.id);
    const policyMoved = previous === undefined || !samePolicy(previous.guardrail, next.guardrail) || !samePolicy(previous.rules, next.rules);
    const statusMoved = previous === undefined || previous.status !== next.status;
    if (previous === undefined || canonicalJson(workspaceFields(previous)) !== canonicalJson(workspaceFields(next))) {
      const written: WorkspaceRecord = {
        slug: next.slug,
        name: next.name,
        purpose: next.purpose,
        tags: next.tags,
        status: next.status,
        statusChangedAt: statusMoved && previous !== undefined ? tx.now : record?.statusChangedAt ?? null,
        statusReason: next.status === 'active' ? null : next.statusReason,
        guardrail: next.guardrail,
        rules: next.rules,
        idpBindings: canonicalBindings(next.idpBindings),
        policyRevision: (record?.policyRevision ?? 0) + (policyMoved ? 1 : 0),
        createdAt: record === undefined ? tx.now : record.createdAt,
      };
      tx.entities.put(WORKSPACE_KIND, next.id, written);
    }
    writeBudget(tx, { kind: 'workspace', id: next.id }, previous?.budget ?? null, next.budget);
    writeBudget(tx, { kind: 'each', member: 'key', within: { kind: 'workspace', id: next.id } }, previous?.keyBudgetDefault ?? null, next.keyBudgetDefault);
  }
  // A model's record is rewritten, never removed: every workspace again is `null`.
  const models = new Set([...before.modelAccess, ...after.modelAccess].map((access) => access.modelId));
  for (const modelId of models) {
    const left = before.modelAccess.find((access) => access.modelId === modelId)?.workspaceIds ?? null;
    const right = after.modelAccess.find((access) => access.modelId === modelId)?.workspaceIds ?? null;
    if (canonicalJson(left) === canonicalJson(right)) continue;
    tx.entities.put(MODEL_ACCESS_KIND, vs.modelAccessIds.get(modelId) ?? newEntityId('mac', tx.now), { modelId, workspaceIds: right });
  }
  const providers = new Set([...before.providerAccess, ...after.providerAccess].map((access) => access.providerId));
  for (const providerId of providers) {
    const left = before.providerAccess.find((access) => access.providerId === providerId)?.workspaceIds ?? null;
    const right = after.providerAccess.find((access) => access.providerId === providerId)?.workspaceIds ?? null;
    if (canonicalJson(left) === canonicalJson(right)) continue;
    tx.entities.put(PROVIDER_ACCESS_KIND, vs.providerAccessIds.get(providerId) ?? newEntityId('pac', tx.now), { providerId, workspaceIds: right });
  }
}
