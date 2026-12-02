// The workspaces in-memory state, built from its entities and the foundation's
// identity view whenever either changes, and the questions everything else
// asks of it: which workspace a key is in, what the policy there is, and what
// a person's role assignments let them do there.
//
// Roles are read from the foundation's role assignments only. An org role is
// one assigned at install scope; a workspace role is one scoped to that
// workspace's id. The state keeps nothing that says who holds what.

import {
  NO_DENIED_MODELS,
  NO_DENIED_PROVIDERS,
  defineEntityKind,
  liveAssignments,
  type DeniedModels,
  type DeniedProviders,
  type AccessSnapshot,
  type AnyEntityKindSpec,
  type EntityKindSpec,
  type IdentitySnapshotView,
  type RoleAssignment,
  type UserRecord,
} from '../contract/index.js';
import {
  DEFAULT_ORG_POLICY,
  DEFAULT_WORKSPACE_ID,
  ORG_ROLE_RANK,
  WORKSPACE_ROLE_RANK,
  defaultWorkspace,
  isOrgRole,
  parseModelAccessBody,
  parseOrgPolicyBody,
  parseProviderAccessBody,
  parseWorkspaceBody,
  serializeModelAccess,
  serializeProviderAccess,
  serializeOrgPolicy,
  serializeWorkspace,
  workspaceRoleName,
  type ModelAccessRecord,
  type OrgPolicyRecord,
  type OrgRoleName,
  type ProviderAccessRecord,
  type WorkspaceRecord,
  type WorkspaceRoleName,
} from './model.js';
import { effectivePolicy, workspaceLayers, type EffectivePolicy } from './policy.js';

const WORKSPACE_SPEC: EntityKindSpec<WorkspaceRecord> = {
  kind: 'workspace',
  idPrefix: 'ws',
  fields: ['slug', 'name', 'purpose', 'tags', 'status', 'statusChangedAt', 'statusReason', 'guardrail', 'rules', 'idpBindings', 'policyRevision', 'createdAt'],
  parse: parseWorkspaceBody,
  serialize: serializeWorkspace,
  // Unique across every workspace, archived ones included, so a slug is never reused.
  uniqueKey: (workspace) => `slug:${workspace.slug}`,
  status: (workspace) => workspace.status,
  maxBodyBytes: 64 * 1024,
};

const ORG_POLICY_SPEC: EntityKindSpec<OrgPolicyRecord> = {
  kind: 'org_policy',
  idPrefix: 'cfg',
  fields: ['policy', 'lockIdpBindings', 'policyRevision'],
  parse: parseOrgPolicyBody,
  serialize: serializeOrgPolicy,
  maxBodyBytes: 32 * 1024,
};

const MODEL_ACCESS_SPEC: EntityKindSpec<ModelAccessRecord> = {
  kind: 'model_access',
  idPrefix: 'mac',
  fields: ['modelId', 'workspaceIds'],
  parse: parseModelAccessBody,
  serialize: serializeModelAccess,
  // One record per model, so two restrictions of one model never race.
  uniqueKey: (record) => `model:${record.modelId}`,
  maxBodyBytes: 64 * 1024,
};

const PROVIDER_ACCESS_SPEC: EntityKindSpec<ProviderAccessRecord> = {
  kind: 'provider_access',
  idPrefix: 'pac',
  fields: ['providerId', 'workspaceIds'],
  parse: parseProviderAccessBody,
  serialize: serializeProviderAccess,
  uniqueKey: (record) => `provider:${record.providerId}`,
  maxBodyBytes: 64 * 1024,
};

export const WORKSPACE_KIND = WORKSPACE_SPEC;
export const ORG_POLICY_KIND = ORG_POLICY_SPEC;
export const MODEL_ACCESS_KIND = MODEL_ACCESS_SPEC;
export const PROVIDER_ACCESS_KIND = PROVIDER_ACCESS_SPEC;
export const WORKSPACE_ENTITY_KINDS: readonly AnyEntityKindSpec[] = [
  defineEntityKind(WORKSPACE_SPEC),
  defineEntityKind(ORG_POLICY_SPEC),
  defineEntityKind(MODEL_ACCESS_SPEC),
  defineEntityKind(PROVIDER_ACCESS_SPEC),
];

/** One model's or provider's restriction as the state holds it: its record's entity id, and the workspaces it is restricted to. */
export interface WorkspaceRestriction {
  readonly entityId: string;
  readonly workspaceIds: readonly string[];
}

/**
 * Pure, synchronous and store-free. Budgets and spend are not state input:
 * the routes read them (`WorkspaceRouteContext.spend`), so a snapshot rebuild
 * never waits on the ledger.
 */
export interface WorkspacesStateInput {
  /** Parsed entities of the workspaces namespace, by kind then id. */
  readonly entities: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
  readonly identity: IdentitySnapshotView;
}

/**
 * Carries no clock: it is rebuilt only when an entity changes, so the time it
 * was built can be days old. Whatever judges whether a role has ended takes
 * the caller's clock (the request's, or the commit's inside a mutation).
 */
export interface WorkspacesState {
  readonly org: OrgPolicyRecord;
  /** Every workspace, archived ones included; the Default workspace always. */
  readonly workspaces: ReadonlyMap<string, WorkspaceRecord>;
  /** Per workspace: what the org, its guardrail and its rules allow together. */
  readonly effective: ReadonlyMap<string, EffectivePolicy>;
  /** The org layer alone, for a key in no workspace (a personal token). */
  readonly orgEffective: EffectivePolicy;
  /** Every restricted model, by id: the workspaces that may call it. A model not here is in every workspace. */
  readonly modelAccess: ReadonlyMap<string, WorkspaceRestriction>;
  /** Every model record, restricted or not, by model id: the entity a change rewrites. */
  readonly modelAccessIds: ReadonlyMap<string, string>;
  /** Per workspace, the restricted models it may not call; a workspace with none is not here (`deniedModelsIn`). */
  readonly deniedModels: ReadonlyMap<string, DeniedModels>;
  /** Every restricted upstream provider, by id: the workspaces it is on in. A provider not here is on everywhere. */
  readonly providerAccess: ReadonlyMap<string, WorkspaceRestriction>;
  /** Every provider record, restricted or not, by provider id: the entity a change rewrites. */
  readonly providerAccessIds: ReadonlyMap<string, string>;
  /** Per workspace, the providers turned off there; a workspace with none is not here (`deniedProvidersIn`). */
  readonly deniedProviders: ReadonlyMap<string, DeniedProviders>;
  readonly users: ReadonlyMap<string, UserRecord>;
  readonly assignments: ReadonlyMap<string, readonly RoleAssignment[]>;
}

/** The access snapshot, with the workspaces state it carries. */
export type WorkspacesSnapshot = AccessSnapshot<WorkspacesState>;

export function buildWorkspacesState(input: WorkspacesStateInput): WorkspacesState {
  const workspaces = new Map<string, WorkspaceRecord>();
  for (const [id, value] of input.entities.get(WORKSPACE_SPEC.kind) ?? new Map<string, unknown>()) workspaces.set(id, value as WorkspaceRecord);
  if (!workspaces.has(DEFAULT_WORKSPACE_ID)) workspaces.set(DEFAULT_WORKSPACE_ID, defaultWorkspace());
  const org = (input.entities.get(ORG_POLICY_SPEC.kind)?.get('cfg_default') as OrgPolicyRecord | undefined) ?? DEFAULT_ORG_POLICY;
  const effective = new Map<string, EffectivePolicy>();
  for (const [id, workspace] of workspaces) effective.set(id, effectivePolicy(workspaceLayers(org, workspace)));
  const models = foldRestrictions(
    input.entities.get(MODEL_ACCESS_SPEC.kind),
    (value) => { const record = value as ModelAccessRecord; return [record.modelId, record.workspaceIds]; },
    workspaces.keys(),
  );
  const providers = foldRestrictions(
    input.entities.get(PROVIDER_ACCESS_SPEC.kind),
    (value) => { const record = value as ProviderAccessRecord; return [record.providerId, record.workspaceIds]; },
    workspaces.keys(),
  );
  return {
    org,
    workspaces,
    effective,
    orgEffective: effectivePolicy([{ source: 'org', layer: org.policy }]),
    modelAccess: models.restricted,
    modelAccessIds: models.ids,
    deniedModels: models.denied,
    providerAccess: providers.restricted,
    providerAccessIds: providers.ids,
    deniedProviders: providers.denied,
    users: input.identity.users,
    assignments: input.identity.assignments,
  };
}

/**
 * One kind of restriction record (a model's or a provider's), folded into the
 * restrictions in force, every record's entity id, and each workspace's
 * denials: one shared, sorted, frozen array per workspace, so every key there
 * carries the same one.
 */
function foldRestrictions(
  entities: ReadonlyMap<string, unknown> | undefined,
  subjectOf: (value: unknown) => readonly [string, readonly string[] | null],
  workspaceIds: Iterable<string>,
): { readonly restricted: ReadonlyMap<string, WorkspaceRestriction>; readonly ids: ReadonlyMap<string, string>; readonly denied: ReadonlyMap<string, readonly string[]> } {
  const restricted = new Map<string, WorkspaceRestriction>();
  const ids = new Map<string, string>();
  for (const [entityId, value] of entities ?? new Map<string, unknown>()) {
    const [subject, listed] = subjectOf(value);
    ids.set(subject, entityId);
    if (listed !== null) restricted.set(subject, { entityId, workspaceIds: listed });
  }
  const sorted = [...restricted].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const denied = new Map<string, readonly string[]>();
  for (const id of workspaceIds) {
    const kept = sorted.filter(([, access]) => !access.workspaceIds.includes(id)).map(([subject]) => subject);
    if (kept.length > 0) denied.set(id, Object.freeze(kept));
  }
  return { restricted, ids, denied };
}

/** A workspace that exists and is not archived. */
export function openWorkspace(vs: WorkspacesState, workspaceId: string | null | undefined): WorkspaceRecord | undefined {
  if (workspaceId === null || workspaceId === undefined) return undefined;
  const workspace = vs.workspaces.get(workspaceId);
  return workspace === undefined || workspace.status === 'archived' ? undefined : workspace;
}

/** The restricted models a workspace may not call; none for a key in no workspace. */
export function deniedModelsIn(vs: WorkspacesState, workspaceId: string | null): DeniedModels {
  return (workspaceId === null ? undefined : vs.deniedModels.get(workspaceId)) ?? NO_DENIED_MODELS;
}

/** The providers turned off in a workspace; none for a key in no workspace. */
export function deniedProvidersIn(vs: WorkspacesState, workspaceId: string | null): DeniedProviders {
  return (workspaceId === null ? undefined : vs.deniedProviders.get(workspaceId)) ?? NO_DENIED_PROVIDERS;
}

export function policyOf(vs: WorkspacesState, workspaceId: string | null): EffectivePolicy {
  return (workspaceId === null ? undefined : vs.effective.get(workspaceId)) ?? vs.orgEffective;
}

// ── Roles ────────────────────────────────────────────────────────────────────

/** The highest org role among install-scope assignments. */
export function orgRoleOf(assignments: readonly RoleAssignment[]): OrgRoleName | null {
  let best: OrgRoleName | null = null;
  for (const assignment of assignments) {
    if (Object.keys(assignment.scope).length !== 0 || !isOrgRole(assignment.role)) continue;
    if (best === null || ORG_ROLE_RANK[assignment.role] > ORG_ROLE_RANK[best]) best = assignment.role;
  }
  return best;
}

/** The highest workspace role per workspace. */
export function workspaceRolesOf(assignments: readonly RoleAssignment[]): ReadonlyMap<string, WorkspaceRoleName> {
  const roles = new Map<string, WorkspaceRoleName>();
  for (const assignment of assignments) {
    const workspaceId = assignment.scope.workspaceId;
    const role = workspaceRoleName(assignment.role);
    if (workspaceId === undefined || role === undefined) continue;
    const held = roles.get(workspaceId);
    if (held === undefined || WORKSPACE_ROLE_RANK[role] > WORKSPACE_ROLE_RANK[held]) roles.set(workspaceId, role);
  }
  return roles;
}

export function isOrgAdministrator(role: OrgRoleName | null): boolean {
  return role === 'owner' || role === 'admin';
}

export interface KeyAccess {
  /** Whether this person may hold and use personal keys in the workspace. */
  readonly allowed: boolean;
  /** When the last assignment that allows it ends; null while any of them is open-ended. */
  readonly endsAt: number | null;
  /** The role it is allowed under, for the key's provenance. */
  readonly via: 'owner' | 'admin' | 'workspace_admin' | 'workspace_developer' | null;
}

const NO_KEY_ACCESS: KeyAccess = { allowed: false, endsAt: null, via: null };

/**
 * Whether a person may hold personal keys in a workspace: an org owner or
 * admin anywhere, or a workspace admin or developer there. A viewer never
 * holds usable keys. Only the assignments that allow it bound it, so a
 * contractor's temporary developer role ends their keys in that workspace and
 * nowhere else.
 */
export function keyAccess(vs: WorkspacesState, userId: string, workspaceId: string, now: number): KeyAccess {
  return keyAccessFrom(vs.assignments.get(userId) ?? [], workspaceId, now);
}

/** `keyAccess` over the assignments a caller was handed. */
export function keyAccessFrom(assignments: readonly RoleAssignment[], workspaceId: string, now: number): KeyAccess {
  const qualifying = liveAssignments(assignments, now).filter((assignment) => {
    if (Object.keys(assignment.scope).length === 0) return assignment.role === 'owner' || assignment.role === 'admin';
    if (assignment.scope.workspaceId !== workspaceId) return false;
    const role = workspaceRoleName(assignment.role);
    return role === 'admin' || role === 'developer';
  });
  if (qualifying.length === 0) return NO_KEY_ACCESS;
  const rank = (assignment: RoleAssignment) => (assignment.role === 'owner' ? 4 : assignment.role === 'admin' ? 3 : assignment.role === 'workspace_admin' ? 2 : 1);
  const best = [...qualifying].sort((left, right) => rank(right) - rank(left))[0]!;
  const endsAt = qualifying.some((assignment) => assignment.expiresAt === null) ? null : Math.max(...qualifying.map((assignment) => assignment.expiresAt as number));
  return { allowed: true, endsAt, via: best.role as KeyAccess['via'] };
}

/** Every person holding a live role in the workspace. */
export function peopleIn(vs: WorkspacesState, workspaceId: string, now: number): readonly string[] {
  const people: string[] = [];
  for (const [userId, assignments] of vs.assignments) {
    if (vs.users.get(userId)?.status !== 'active') continue;
    if (liveAssignments(assignments, now).some((assignment) => assignment.scope.workspaceId === workspaceId)) people.push(userId);
  }
  return people.sort();
}

/** `peopleIn` for every workspace at once, in one pass over the assignments. */
export function peopleByWorkspace(vs: WorkspacesState, now: number): ReadonlyMap<string, readonly string[]> {
  const people = new Map<string, string[]>();
  for (const [userId, assignments] of vs.assignments) {
    if (vs.users.get(userId)?.status !== 'active') continue;
    for (const workspaceId of new Set(liveAssignments(assignments, now).map((assignment) => assignment.scope.workspaceId))) {
      if (workspaceId === undefined) continue;
      const list = people.get(workspaceId);
      if (list === undefined) people.set(workspaceId, [userId]);
      else list.push(userId);
    }
  }
  for (const list of people.values()) list.sort();
  return people;
}
