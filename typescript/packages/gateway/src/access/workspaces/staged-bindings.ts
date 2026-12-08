// A batch of identity-provider binding edits a person's token stages for them
// to approve in the dashboard. Each edit names one workspace and either adds
// and removes bindings or replaces the list; it is resolved against the
// workspace as it is at staging, and stored as the full list it leaves, with
// the workspace's base, so an approval commits exactly what was staged and
// refuses a workspace that moved since.
//
// Version 1 never stages an Admin binding: every binding whose role after the
// edit is Admin must be one the workspace already holds exactly. Removing one,
// or lowering its role, only takes access away and is staged.

import { createHash } from 'node:crypto';
import type { ControlStagedBindingEdit, ControlStagedBudget } from '@tokedex/gateway-dashboard/control-events';
import { canonicalJson } from '../../canonical-json.js';
import {
  AccessApiError,
  PENDING_PRINCIPAL_ID,
  formatUsdAmount,
  invalid,
  isEntityId,
  isGrantSubset,
  isIdentityProviderId,
  isRecord,
  onlyFields,
  type AccessJson,
  type GrantStatement,
} from '../contract/index.js';
import type { WorkspaceDocument } from './document.js';
import { MAX_IDP_BINDINGS, WORKSPACE_ROLE_IDS, bindingView, canonicalBindings, parseIdpBindings, storedBinding, type IdpBinding } from './model.js';
import { grantsForIntents, syntheticActiveUser } from './roles.js';
import type { WorkspacesState } from './state.js';

export const STAGED_BATCH_MAX_WORKSPACES = 10;
export const STAGED_BATCH_MAX_EDITS = 50;

/** One workspace's edit, as the stage body names it. */
export type StagedEditInput =
  | { readonly workspaceId: string; readonly kind: 'patch'; readonly add: unknown; readonly remove: unknown }
  | { readonly workspaceId: string; readonly kind: 'replace'; readonly bindings: unknown };

/** One workspace's edit, resolved: the list it leaves, and the workspace it was resolved on. */
export interface StagedEdit {
  readonly workspaceId: string;
  readonly bindings: readonly IdpBinding[];
  readonly base: string;
}

export interface ResolvedBatch {
  readonly edits: readonly StagedEdit[];
  /** Bindings added, removed, or changed in role or budget, over the whole batch. */
  readonly editCount: number;
}

/** `{ op: 'idp_bindings', edits }`: the workspaces it names, each once, and nothing else. */
export function parseStageBody(body: Record<string, unknown>): readonly StagedEditInput[] {
  onlyFields(body, ['op', 'edits']);
  if (body['op'] !== 'idp_bindings') throw invalid('op', 'op is idp_bindings');
  const raw = body['edits'];
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('edits', 'edits lists one edit for each workspace');
  if (raw.length > STAGED_BATCH_MAX_WORKSPACES) {
    throw new AccessApiError('batch_too_large', `a staged change names at most ${STAGED_BATCH_MAX_WORKSPACES} workspaces; this one names ${raw.length}. A bigger change is a policy file`, {
      param: 'edits', extra: { workspaces: raw.length, maxWorkspaces: STAGED_BATCH_MAX_WORKSPACES },
    });
  }
  const seen = new Set<string>();
  return raw.map((entry, index): StagedEditInput => {
    const at = `edits[${index}]`;
    if (!isRecord(entry)) throw invalid(at, `${at} is { workspaceId, add?, remove? } or { workspaceId, bindings }`);
    const workspaceId = entry['workspaceId'];
    if (typeof workspaceId !== 'string' || !isEntityId('ws', workspaceId)) throw invalid(`${at}.workspaceId`, `${at}.workspaceId is a workspace id (ws_…)`);
    if (seen.has(workspaceId)) throw invalid(`${at}.workspaceId`, `${at} names a workspace another edit names`);
    seen.add(workspaceId);
    if (entry['bindings'] !== undefined) {
      onlyFields(entry, ['workspaceId', 'bindings'], at);
      return { workspaceId, kind: 'replace', bindings: entry['bindings'] };
    }
    onlyFields(entry, ['workspaceId', 'add', 'remove'], at);
    if (entry['add'] === undefined && entry['remove'] === undefined) throw invalid(at, `${at} adds, removes or replaces bindings`);
    return { workspaceId, kind: 'patch', add: entry['add'] ?? [], remove: entry['remove'] ?? [] };
  });
}

const keyOf = (binding: Pick<IdpBinding, 'providerId' | 'group'>): string => `${binding.providerId}\u0000${binding.group}`;

const sameBinding = (left: IdpBinding, right: IdpBinding): boolean => canonicalJson(storedBinding(left)) === canonicalJson(storedBinding(right));

/** What an approval holds a workspace to: the fields a binding change reads, as they were at staging. */
export function stagedBase(workspace: Pick<WorkspaceDocument, 'status' | 'name' | 'slug' | 'idpBindings'>): string {
  const fields = { status: workspace.status, name: workspace.name, slug: workspace.slug, idpBindings: canonicalBindings(workspace.idpBindings).map(storedBinding) };
  return `sha256:${createHash('sha256').update(canonicalJson(fields)).digest('hex')}`;
}

const budgetOf = (binding: IdpBinding): { budget?: ControlStagedBudget } => (binding.budget === undefined ? {} : { budget: { window: binding.budget.window as ControlStagedBudget['window'], limitNanoUsd: binding.budget.limitNanoUsd } });

/** Each binding a workspace's edit adds, changes or removes, as its event lists it. */
export function bindingEdits(workspaceId: string, before: readonly IdpBinding[], after: readonly IdpBinding[]): readonly ControlStagedBindingEdit[] {
  const held = new Map(before.map((binding) => [keyOf(binding), binding]));
  const edits: ControlStagedBindingEdit[] = [];
  for (const binding of after) {
    const previous = held.get(keyOf(binding));
    held.delete(keyOf(binding));
    if (previous !== undefined && sameBinding(previous, binding)) continue;
    const shown = { workspaceId, providerId: binding.providerId, group: binding.group, role: binding.role, ...budgetOf(binding) };
    edits.push(previous === undefined ? { ...shown, change: 'added' } : { ...shown, change: 'changed', before: { role: previous.role, ...budgetOf(previous) } });
  }
  for (const removed of held.values()) edits.push({ workspaceId, change: 'removed', providerId: removed.providerId, group: removed.group, role: removed.role, ...budgetOf(removed) });
  return edits;
}

/** Bindings added, removed, or changed in role or budget. */
export function bindingEditCount(before: readonly IdpBinding[], after: readonly IdpBinding[]): number {
  const held = new Map(before.map((binding) => [keyOf(binding), binding]));
  let count = 0;
  for (const binding of after) {
    const previous = held.get(keyOf(binding));
    if (previous === undefined || !sameBinding(previous, binding)) count += 1;
    held.delete(keyOf(binding));
  }
  return count + held.size;
}

function parseRemovals(raw: unknown, param: string): readonly { readonly providerId: string; readonly group: string }[] {
  if (!Array.isArray(raw) || raw.length > MAX_IDP_BINDINGS) throw invalid(param, `${param} is at most ${MAX_IDP_BINDINGS} of { providerId, group }`);
  return raw.map((entry, index) => {
    const at = `${param}[${index}]`;
    if (!isRecord(entry)) throw invalid(at, `${at} is { providerId, group }`);
    onlyFields(entry, ['providerId', 'group'], at);
    const { providerId, group } = entry;
    if (!isIdentityProviderId(providerId)) throw invalid(`${at}.providerId`, `${at}.providerId is an identity provider id`);
    if (typeof group !== 'string' || group.length === 0) throw invalid(`${at}.group`, `${at}.group is a group name or id`);
    return { providerId, group };
  });
}

/** The list a patch leaves, refusing any part of it that changes nothing. */
function patched(current: readonly IdpBinding[], add: readonly IdpBinding[], remove: readonly { readonly providerId: string; readonly group: string }[], at: string, rawAdd: unknown): readonly IdpBinding[] {
  const held = new Map(current.map((binding) => [keyOf(binding), binding]));
  // `parseIdpBindings` sorts what it returns, so each index is found again in what was sent.
  const sentIndex = (binding: IdpBinding) => (rawAdd as readonly Record<string, unknown>[]).findIndex((entry) => entry['providerId'] === binding.providerId && entry['group'] === binding.group);
  const removing = new Set<string>();
  remove.forEach((removal, index) => {
    if (!held.has(keyOf(removal))) throw new AccessApiError('no_change', `${at}.remove[${index}] names a binding this workspace does not hold`, { param: `${at}.remove[${index}]` });
    removing.add(keyOf(removal));
  });
  for (const binding of add) {
    const param = `${at}.add[${sentIndex(binding)}]`;
    if (removing.has(keyOf(binding))) throw invalid(param, `${param} adds a group the same edit removes; change its role or budget by adding it alone`);
    const previous = held.get(keyOf(binding));
    if (previous !== undefined && sameBinding(previous, binding)) throw new AccessApiError('no_change', `${param} is a binding this workspace already holds`, { param });
  }
  const next = new Map([...held].filter(([key]) => !removing.has(key)));
  for (const binding of add) next.set(keyOf(binding), binding);
  return canonicalBindings([...next.values()]);
}

/** Refuses any binding whose role after the edit is Admin, unless the workspace holds it exactly. */
export function assertNoStagedAdmin(before: readonly IdpBinding[], after: readonly IdpBinding[], at: string): void {
  const held = new Map(before.map((binding) => [keyOf(binding), binding]));
  for (const binding of after) {
    if (binding.role !== 'admin') continue;
    const previous = held.get(keyOf(binding));
    if (previous !== undefined && sameBinding(previous, binding)) continue;
    throw new AccessApiError('permission_denied', `${at} would bind ${binding.group} as Admin, or change an Admin binding's budget; Admin bindings are made in the dashboard`, { param: at });
  }
}

const NANO_USD_PER_CENT = 10_000_000;

/** Refuses a binding the edit adds or changes whose budget is not whole cents, as the approval page shows it. */
function assertWholeCents(before: readonly IdpBinding[], after: readonly IdpBinding[], at: string): void {
  const held = new Map(before.map((binding) => [keyOf(binding), binding]));
  for (const binding of after) {
    const previous = held.get(keyOf(binding));
    if (previous !== undefined && sameBinding(previous, binding)) continue;
    if (binding.budget !== undefined && binding.budget.limitNanoUsd % NANO_USD_PER_CENT !== 0) {
      throw invalid(at, `${at} gives ${binding.group} a budget in fractions of a cent; a staged budget is whole cents`);
    }
  }
}

/** A budget's exact amount, with at least two decimals: "50.00", "50.009". */
function exactLimit(limitNanoUsd: number): string {
  return formatUsdAmount(limitNanoUsd, 9).replace(/(\.\d\d\d*?)0+$/u, '$1');
}

/**
 * A binding with its budget's exact amount, where the dashboard view cuts it
 * to cents: the commit parses it, so a binding the edit keeps is kept
 * exactly, and the approval page shows it, so no change hides below a cent.
 */
export function exactBinding(binding: IdpBinding, view: (binding: IdpBinding) => Record<string, AccessJson> = bindingView): Record<string, AccessJson> {
  return { ...view(binding), ...(binding.budget === undefined ? {} : { budget: { window: binding.budget.window, limit: exactLimit(binding.budget.limitNanoUsd) } }) };
}

export interface ResolveBatchInput {
  readonly edits: readonly StagedEditInput[];
  /** The workspaces as the store holds them now, each already found in reach of the caller. */
  readonly workspace: (workspaceId: string) => WorkspaceDocument;
  readonly vs: WorkspacesState;
  /** The ids the providers file configures. */
  readonly configured: readonly string[];
  /** What the token's person may do in the dashboard: each binding is held to it, as the bindings PUT holds its caller. */
  readonly ownerGrants: readonly GrantStatement[];
  readonly ownerId: string;
  readonly now: number;
}

/**
 * Every check staging makes of a batch, edit by edit: the first failing edit
 * refuses the whole batch, naming its index and nothing else.
 */
export function resolveBatch(input: ResolveBatchInput): ResolvedBatch {
  const resolved: StagedEdit[] = [];
  let editCount = 0;
  input.edits.forEach((edit, index) => {
    const at = `edits[${index}]`;
    const workspace = input.workspace(edit.workspaceId);
    if (workspace.status === 'archived') throw new AccessApiError('workspace_archived', `${at} names an archived workspace, which gains no binding`, { param: `${at}.workspaceId` });
    const current = canonicalBindings(workspace.idpBindings);
    const write = { configured: input.configured, held: current };
    let after: readonly IdpBinding[];
    if (edit.kind === 'replace') {
      after = parseIdpBindings(edit.bindings, `${at}.bindings`, write);
      if (canonicalJson(after.map(storedBinding)) === canonicalJson(current.map(storedBinding))) throw new AccessApiError('no_change', `${at}.bindings is the list this workspace already holds`, { param: at });
    } else {
      const add = parseIdpBindings(edit.add, `${at}.add`, write);
      after = patched(current, add, parseRemovals(edit.remove, `${at}.remove`), at, edit.add);
      if (bindingEditCount(current, after) === 0) throw new AccessApiError('no_change', `${at} adds and removes nothing`, { param: at });
      if (after.length > MAX_IDP_BINDINGS) throw invalid(at, `${at} leaves more than ${MAX_IDP_BINDINGS} bindings`);
    }
    assertNoStagedAdmin(current, after, at);
    assertWholeCents(current, after, at);
    for (const binding of after) {
      const confers = grantsForIntents(syntheticActiveUser(input.now), [{ role: WORKSPACE_ROLE_IDS[binding.role], scope: { workspaceId: edit.workspaceId } }], input.vs, input.now);
      if (!isGrantSubset(confers, input.ownerGrants, { targetUserId: PENDING_PRINCIPAL_ID, actorUserId: input.ownerId })) {
        throw new AccessApiError('grant_not_permitted', `${at}: binding a group to ${binding.role} of this workspace needs every grant that role confers`, { param: at });
      }
    }
    editCount += bindingEditCount(current, after);
    resolved.push({ workspaceId: edit.workspaceId, bindings: after, base: stagedBase(workspace) });
  });
  if (editCount > STAGED_BATCH_MAX_EDITS) {
    throw new AccessApiError('batch_too_large', `a staged change makes at most ${STAGED_BATCH_MAX_EDITS} binding edits; this one makes ${editCount}. A bigger change is a policy file`, {
      param: 'edits', extra: { workspaces: input.edits.length, edits: editCount, maxEdits: STAGED_BATCH_MAX_EDITS },
    });
  }
  return { edits: resolved, editCount };
}

/** A resolved edit as the staged record stores it. */
export function storedEdit(edit: StagedEdit): Record<string, AccessJson> {
  return { workspaceId: edit.workspaceId, bindings: edit.bindings.map(storedBinding), base: edit.base };
}

/** A stored edit read back; undefined when the record is not one this version wrote. */
export function parseStoredEdit(raw: unknown): StagedEdit | undefined {
  if (!isRecord(raw)) return undefined;
  const { workspaceId, bindings, base } = raw;
  if (typeof workspaceId !== 'string' || typeof base !== 'string') return undefined;
  try {
    return { workspaceId, bindings: parseIdpBindings(bindings, 'bindings', 'stored'), base };
  } catch {
    return undefined;
  }
}
