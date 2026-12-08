// The one permission registry and the normative grant algebra.
//
// Every control-plane authorization decision reduces to `allows` over grant
// statements. Every delegation — minting a management key, creating or
// accepting an invite, assigning roles, acting on another user — reduces to
// `isGrantSubset`. Both are pure and property-tested, because the bug class they
// close (a restriction read as a grant, a delegate minting more than it holds)
// is the one that turned LiteLLM's `allowed_routes` into a role escalation.

import type { GrantScope, GrantStatement, PermissionName } from '../../auth/access-types.js';
import { AccessApiError } from './errors.js';
import { invalid, isRecord } from './http.js';
import { isContainerId, isEntityId } from './ids.js';

export type { GrantScope, GrantStatement, PermissionName };

export interface PermissionSpec {
  readonly name: PermissionName;
  readonly description: string;
  /** Whether a grant may narrow it by workspace, user or self; otherwise install-wide only. */
  readonly scopable: boolean;
  /** Holding it makes a grant set admin-grade: step-up, email-bound short-lived invites. */
  readonly adminGrade: boolean;
  /** Never storable in a key's grants, and stripped from a personal access token's effective grants. */
  readonly sessionOnly: boolean;
  /** Exposes captured prompt or response text. */
  readonly contentBearing: boolean;
  /** Storable only in a personal access token's grants: every other key is refused it, and `every_storable` leaves it out for them. */
  readonly personalOnly: boolean;
}

type PermissionFlags = Partial<Pick<PermissionSpec, 'scopable' | 'adminGrade' | 'sessionOnly' | 'contentBearing' | 'personalOnly'>>;

/** A permission spec with the conservative defaults: install-wide, not admin-grade, storable. */
function definePermission<const N extends string>(name: N, description: string, flags: PermissionFlags = {}): PermissionSpec & { readonly name: N } {
  return {
    name,
    description,
    scopable: flags.scopable ?? false,
    adminGrade: flags.adminGrade ?? false,
    sessionOnly: flags.sessionOnly ?? false,
    contentBearing: flags.contentBearing ?? false,
    personalOnly: flags.personalOnly ?? false,
  };
}

export const FOUNDATION_PERMISSIONS = [
  definePermission('status.read', 'Read gateway and journal status.'),
  definePermission('catalogue.read', 'List models, providers and compiled groups.'),
  definePermission('catalogue.manage', 'Change deployments and compiled groups. Binding an origin or credential also needs credentials.manage.'),
  definePermission('credentials.read', 'List provider credential bindings and where each value comes from, never a value.'),
  definePermission('credentials.manage', 'Set, rotate and delete provider credentials.', { adminGrade: true }),
  definePermission('settings.manage', 'Change server settings such as observability, and where spend alerts are sent.'),
  definePermission('inference_keys.read', 'List and read inference keys.', { scopable: true }),
  definePermission('inference_keys.manage', 'Create, change, rotate, disable, revoke and purge inference keys.', { scopable: true }),
  definePermission('management_keys.read', 'List and read management keys.', { scopable: true }),
  definePermission('management_keys.manage', 'Mint and manage management keys, within the actor\'s own grants.', { scopable: true, adminGrade: true }),
  definePermission('budgets.read', 'Read budgets and their progress.', { scopable: true }),
  definePermission('budgets.manage', 'Create, change and delete budgets, within the actor\'s ceilings.', { scopable: true }),
  definePermission('pricing.read', 'Read the effective price of every deployment.'),
  definePermission('pricing.manage', 'Set and delete price overrides.'),
  definePermission('spend.read', 'Read spend counters, series and settlements.', { scopable: true }),
  definePermission('usage.read', 'Read usage reports.', { scopable: true }),
  definePermission('traces.read', 'List traces install-wide, and read trace detail with captured prompts and responses.', { scopable: true, contentBearing: true }),
  definePermission('audit.read', 'Read the control-event journal.', { scopable: true }),
  definePermission('playground.use', 'Mint short-lived playground keys, from a dashboard session, charged to the caller.'),
  definePermission('users.read', 'Read the user directory and invites.', { scopable: true }),
  definePermission('users.manage', 'Manage users. Scoped, it reaches only role assignments inside the scope; disable, enable, profile and terminal actions are install-scope.', { scopable: true, adminGrade: true }),
  definePermission('invites.create', 'Invite people into targets within the actor\'s own grants.', { scopable: true }),
  definePermission('identity.read', 'Read identity providers and identity settings.'),
  definePermission('identity.manage', 'Change identity settings and sign everyone out.', { adminGrade: true, sessionOnly: true }),
] as const;

export type FoundationPermission = (typeof FOUNDATION_PERMISSIONS)[number]['name'];

export const WORKSPACE_PERMISSIONS: readonly PermissionSpec[] = [
  definePermission('workspaces.read', 'Read workspaces and their effective policy.', { scopable: true }),
  definePermission('workspaces.manage', 'Create, change, pause and archive workspaces and set their guardrails.'),
  definePermission('workspace_rules.manage', 'Tighten a workspace\'s own rules.', { scopable: true }),
  // Binding a group to a role hands that role to everyone the provider puts in
  // the group, so it is admin-grade, and a session-only stepped-up action.
  definePermission('idp_bindings.manage', 'Bind identity-provider groups to workspace roles.', { scopable: true, adminGrade: true, sessionOnly: true }),
  // Staging applies nothing: the person approves each staged change from a
  // fresh dashboard sign-in. Only their own token may stage, never a shared key.
  definePermission('idp_bindings.stage', 'Stage identity-provider binding changes for the person to approve in the dashboard, and read the bindings.', { scopable: true, personalOnly: true }),
  // Session-only: a policy file can rebind identity-provider groups, and every
  // IdP-binding write is a stepped-up session action, so no bearer key
  // can apply one.
  definePermission('policy.apply', 'Apply a reviewed organisation policy file.', { adminGrade: true, sessionOnly: true }),
];

/**
 * Held implicitly by every authenticated principal at install scope, and so
 * part of the actor side of every subset check: a scoped delegate can hand out
 * what everybody already has without holding it explicitly, and the subset rule
 * stays sound because the actor really does hold it.
 */
export const BASELINE_PERMISSIONS: readonly FoundationPermission[] = ['catalogue.read'];

const BASELINE_STATEMENT: GrantStatement = { permissions: BASELINE_PERMISSIONS, scope: {} };

export function withBaseline(grants: readonly GrantStatement[]): readonly GrantStatement[] {
  return [...grants, BASELINE_STATEMENT];
}

// ── Presets ──────────────────────────────────────────────────────────────────

/**
 * A preset is expanded into an explicit permission list at mint time; the name
 * is kept for display only, so redefining a preset never widens an existing key.
 * `every_storable` and `every_read` expand against the whole registry,
 * workspaces permissions included.
 */
export type PresetPermissions = readonly PermissionName[] | 'every_storable' | 'every_read';

export interface PresetSpec {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly permissions: PresetPermissions;
  /** The scope dimension a mint must supply, for presets meaningful only inside one. */
  readonly requiredScope?: 'workspaceIds' | 'userIds';
}

export const FOUNDATION_PRESETS: readonly PresetSpec[] = [
  {
    id: 'admin',
    label: 'Admin',
    description: 'Every permission a key can hold.',
    permissions: 'every_storable',
  },
  {
    id: 'key-manager',
    label: 'Key manager',
    description: 'Create and manage inference keys and read their budgets, spend and usage.',
    permissions: ['inference_keys.read', 'inference_keys.manage', 'budgets.read', 'spend.read', 'usage.read'],
  },
  {
    id: 'viewer',
    label: 'Viewer',
    description: 'Read keys, budgets, spend and usage. No traces, audit log or credentials.',
    permissions: ['status.read', 'catalogue.read', 'inference_keys.read', 'management_keys.read', 'budgets.read', 'spend.read', 'usage.read'],
  },
  {
    id: 'auditor',
    label: 'Auditor',
    description: 'Every read permission except captured prompts and responses.',
    permissions: 'every_read',
  },
  {
    id: 'finance',
    label: 'Finance',
    description: 'Spend, usage, budgets, prices and the workspaces they belong to, read-only.',
    permissions: ['workspaces.read', 'usage.read', 'spend.read', 'budgets.read', 'pricing.read'],
  },
  {
    id: 'operator',
    label: 'Operator',
    description: 'Run the gateway: catalogue, settings, usage and traces. Cannot bind credentials.',
    permissions: ['status.read', 'catalogue.read', 'catalogue.manage', 'settings.manage', 'usage.read', 'traces.read', 'inference_keys.read', 'playground.use'],
  },
  {
    id: 'credential-admin',
    label: 'Credential admin',
    description: 'Manage provider credentials.',
    permissions: ['status.read', 'catalogue.read', 'credentials.read', 'credentials.manage'],
  },
];

export const WORKSPACE_PRESETS: readonly PresetSpec[] = [
  {
    id: 'workspace-admin',
    label: 'Workspace admin',
    description: 'Keys, admin keys and local rules inside one workspace.',
    permissions: [
      'workspaces.read',
      'workspace_rules.manage',
      'inference_keys.read',
      'inference_keys.manage',
      'management_keys.read',
      'management_keys.manage',
      'budgets.read',
      'spend.read',
      'usage.read',
      'audit.read',
    ],
    requiredScope: 'workspaceIds',
  },
  {
    id: 'workspace-key-manager',
    label: 'Workspace key manager',
    description: 'Inference keys inside one workspace, with their spend and budgets read-only.',
    permissions: ['inference_keys.read', 'inference_keys.manage', 'budgets.read', 'spend.read', 'usage.read'],
    requiredScope: 'workspaceIds',
  },
  {
    id: 'workspace-viewer',
    label: 'Workspace viewer',
    description: 'Read one workspace, its keys, spend and budgets.',
    permissions: ['workspaces.read', 'inference_keys.read', 'budgets.read', 'spend.read', 'usage.read'],
    requiredScope: 'workspaceIds',
  },
];

// ── Registry ─────────────────────────────────────────────────────────────────

export interface PermissionRegistry {
  readonly permissions: ReadonlyMap<PermissionName, PermissionSpec>;
  readonly presets: ReadonlyMap<string, PresetSpec>;
}

/**
 * The foundation's vocabulary and then the workspaces one, in the order
 * `/permissions` lists them. A test holds it well formed: names and ids
 * unique and well formed, and every preset naming registered, storable
 * permissions (only scopable ones, when it requires a scope).
 */
export const PERMISSION_REGISTRY: PermissionRegistry = {
  permissions: new Map([...FOUNDATION_PERMISSIONS, ...WORKSPACE_PERMISSIONS].map((spec) => [spec.name, spec])),
  presets: new Map([...FOUNDATION_PRESETS, ...WORKSPACE_PRESETS].map((preset) => [preset.id, preset])),
};

/** Who a preset is expanded for: `personal` is a personal access token, the only key a `personalOnly` permission may be stored on. */
export interface PresetHolder {
  readonly personal?: boolean;
}

/** What a preset expands to, before any scope is applied. */
export function presetPermissionNames(preset: PresetSpec, holder: PresetHolder = {}): readonly PermissionName[] {
  const specs = [...PERMISSION_REGISTRY.permissions.values()];
  if (preset.permissions === 'every_storable') {
    return specs.filter((spec) => !spec.sessionOnly && (holder.personal === true || !spec.personalOnly)).map((spec) => spec.name);
  }
  if (preset.permissions === 'every_read') {
    return specs.filter((spec) => spec.name.endsWith('.read') && !spec.sessionOnly && !spec.contentBearing).map((spec) => spec.name);
  }
  return preset.permissions;
}

// ── Scope canonicalisation and parsing ───────────────────────────────────────

const MAX_STATEMENTS = 32;
const MAX_PERMISSIONS_PER_STATEMENT = 64;
const MAX_SCOPE_IDS = 64;

function sortedUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

export function canonicalScope(scope: GrantScope): GrantScope {
  return {
    ...(scope.workspaceIds === undefined ? {} : { workspaceIds: sortedUnique(scope.workspaceIds) }),
    ...(scope.userIds === undefined ? {} : { userIds: sortedUnique(scope.userIds) }),
    ...(scope.self === true ? { self: true as const } : {}),
  };
}

function codeUnitOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Stable order and de-duplication, so equal grant sets serialise and digest
 * identically on every host. Ordered by UTF-16 code unit, never by locale.
 */
export function canonicalGrants(grants: readonly GrantStatement[]): readonly GrantStatement[] {
  return grants
    .map((statement) => ({ permissions: sortedUnique(statement.permissions), scope: canonicalScope(statement.scope) }))
    .sort((left, right) => codeUnitOrder(JSON.stringify(left), JSON.stringify(right)));
}

function isScoped(scope: GrantScope): boolean {
  return scope.workspaceIds !== undefined || scope.userIds !== undefined || scope.self === true;
}

function parseIdList(raw: unknown, param: string, accept: (id: string) => boolean, what: string): readonly string[] {
  if (!Array.isArray(raw)) throw invalid(param, `${param} must be an array`);
  // An empty list would match nothing; refusing it keeps "no restriction" and
  // "restricted to nothing" from ever being confused in stored grants.
  if (raw.length === 0 || raw.length > MAX_SCOPE_IDS) throw invalid(param, `${param} must list 1 to ${MAX_SCOPE_IDS} ids`);
  const ids: string[] = [];
  raw.forEach((id, index) => {
    if (typeof id !== 'string' || !accept(id)) throw invalid(`${param}[${index}]`, `${param}[${index}] must be ${what}`);
    ids.push(id);
  });
  if (new Set(ids).size !== ids.length) throw invalid(param, `${param} must not repeat an id`);
  return ids;
}

function parseScope(raw: unknown, param: string): GrantScope {
  // Required and explicit: an omitted scope is not silently read as install-wide.
  if (!isRecord(raw)) throw invalid(param, `${param} must be an object; use {} for install-wide`);
  for (const key of Object.keys(raw)) {
    if (key !== 'workspaceIds' && key !== 'userIds' && key !== 'self') throw invalid(`${param}.${key}`, `unknown scope field "${key}"`);
  }
  const scope: { workspaceIds?: readonly string[]; userIds?: readonly string[]; self?: true } = {};
  if (raw['workspaceIds'] !== undefined) {
    scope.workspaceIds = parseIdList(raw['workspaceIds'], `${param}.workspaceIds`, isContainerId, 'a workspace id');
  }
  if (raw['userIds'] !== undefined) {
    scope.userIds = parseIdList(raw['userIds'], `${param}.userIds`, (id) => isEntityId('usr', id), 'a user id');
  }
  if (raw['self'] !== undefined) {
    if (raw['self'] !== true) throw invalid(`${param}.self`, `${param}.self may only be true`);
    scope.self = true;
  }
  return canonicalScope(scope);
}

export interface ParseGrantsOptions {
  /** Grants stored on a key: session-only permissions are refused. */
  readonly forKey: boolean;
  /** The key is a personal access token, so it may store `personalOnly` permissions. */
  readonly personal?: boolean;
}

/**
 * Strict: unknown fields, unknown permissions, wildcards, empty lists and a
 * missing scope are all refused. A scoped statement may name only scopable
 * permissions, because a scoped unscopable grant would match nothing today and
 * invite a later "fix" that widens it.
 */
export function parseGrantStatements(raw: unknown, options: ParseGrantsOptions): readonly GrantStatement[] {
  if (!Array.isArray(raw)) throw invalid('grants', 'grants must be an array');
  if (raw.length === 0 || raw.length > MAX_STATEMENTS) throw invalid('grants', `grants must hold 1 to ${MAX_STATEMENTS} statements`);
  const statements = raw.map((entry, index): GrantStatement => {
    const param = `grants[${index}]`;
    if (!isRecord(entry)) throw invalid(param, `${param} must be an object`);
    for (const key of Object.keys(entry)) {
      if (key !== 'permissions' && key !== 'scope') throw invalid(`${param}.${key}`, `unknown grant field "${key}"`);
    }
    const permissions = entry['permissions'];
    if (!Array.isArray(permissions) || permissions.length === 0 || permissions.length > MAX_PERMISSIONS_PER_STATEMENT) {
      throw invalid(`${param}.permissions`, `${param}.permissions must list 1 to ${MAX_PERMISSIONS_PER_STATEMENT} permissions`);
    }
    const scope = parseScope(entry['scope'], `${param}.scope`);
    const names = permissions.map((name, position) => {
      const at = `${param}.permissions[${position}]`;
      const spec = typeof name === 'string' ? PERMISSION_REGISTRY.permissions.get(name) : undefined;
      if (spec === undefined) throw invalid(at, `${at} is not a registered permission`);
      if (options.forKey && spec.sessionOnly) {
        throw new AccessApiError('invalid_capability', `${spec.name} is session-only and cannot be held by a key`, { param: at, permission: spec.name });
      }
      if (options.forKey && spec.personalOnly && options.personal !== true) {
        throw new AccessApiError('invalid_capability', `${spec.name} can be held only by a person's own access token`, { param: at, permission: spec.name });
      }
      if (isScoped(scope) && !spec.scopable) {
        throw new AccessApiError('invalid_capability', `${spec.name} applies install-wide and cannot be scoped`, { param: at, permission: spec.name });
      }
      return spec.name;
    });
    if (new Set(names).size !== names.length) throw invalid(`${param}.permissions`, `${param}.permissions must not repeat a permission`);
    return { permissions: names, scope };
  });
  return canonicalGrants(statements);
}

// ── Evaluation ───────────────────────────────────────────────────────────────

/**
 * What a statement is checked against. `workspaceId` is the resource's
 * workspace; `userId` is the person it belongs to (a key's holder, a user
 * record itself). An install-level resource has neither, so only an unscoped
 * statement covers it.
 */
export interface AuthzResource {
  readonly workspaceId?: string | null;
  readonly userId?: string | null;
}

/**
 * The user dimension of a statement is one list of ids: `userIds`, narrowed
 * to the principal by `self` (so `self` is exactly `userIds: [principal]`, and
 * the subset rule's rebinding is an equivalence). A resource is in it when its
 * `userId` is one of those ids.
 */
function coversScope(scope: GrantScope, resource: AuthzResource, principalUserId: string | null): boolean {
  if (scope.workspaceIds !== undefined) {
    if (resource.workspaceId == null || !scope.workspaceIds.includes(resource.workspaceId)) return false;
  }
  let users = scope.userIds;
  if (scope.self === true) {
    if (principalUserId === null) return false;
    users = users === undefined ? [principalUserId] : users.filter((id) => id === principalUserId);
  }
  return users === undefined || (resource.userId != null && users.includes(resource.userId));
}

/**
 * `principalUserId` is who `self` means: a user principal's `usr_…`, a key
 * principal's owner principal id, or null (master, unowned keys), in which
 * case a `self` statement covers nothing.
 */
export function allows(
  grants: readonly GrantStatement[],
  permissionName: PermissionName,
  resource: AuthzResource,
  principalUserId: string | null,
): boolean {
  return grants.some((statement) => statement.permissions.includes(permissionName) && coversScope(statement.scope, resource, principalUserId));
}

type Dimension = readonly string[] | undefined;

/** undefined = unrestricted; null = restricted to nothing. */
function intersectDimension(left: Dimension, right: Dimension): Dimension | null {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const common = left.filter((id) => right.includes(id));
  return common.length === 0 ? null : common;
}

function intersectScopes(left: GrantScope, right: GrantScope): GrantScope | undefined {
  const workspaceIds = intersectDimension(left.workspaceIds, right.workspaceIds);
  const userIds = intersectDimension(left.userIds, right.userIds);
  if (workspaceIds === null || userIds === null) return undefined;
  return canonicalScope({
    ...(workspaceIds === undefined ? {} : { workspaceIds }),
    ...(userIds === undefined ? {} : { userIds }),
    ...(left.self === true || right.self === true ? { self: true as const } : {}),
  });
}

/**
 * The grants both sides allow, evaluated for the same principal: a personal
 * access token's `stored ∩ role`. Never wider than either side, and exact,
 * since a resource names at most one person. Disjoint scopes drop the
 * statement; they never leave an unscoped remainder.
 */
export function intersectGrants(left: readonly GrantStatement[], right: readonly GrantStatement[]): readonly GrantStatement[] {
  const out: GrantStatement[] = [];
  for (const a of left) {
    for (const b of right) {
      const permissions = a.permissions.filter((name) => b.permissions.includes(name));
      if (permissions.length === 0) continue;
      const scope = intersectScopes(a.scope, b.scope);
      if (scope !== undefined) out.push({ permissions, scope });
    }
  }
  return canonicalGrants(out);
}

// ── Subset ───────────────────────────────────────────────────────────────────

/**
 * The target of a delegation whose principal id does not exist yet: an
 * invitee, before accept. Not a well-formed id, so no stored scope can name
 * it; a `self` statement bound to it is covered only by an actor statement
 * unrestricted in the user dimension. Invite create and regenerate check with
 * it; accept re-checks with the new user's real id.
 */
export const PENDING_PRINCIPAL_ID = 'usr_pending';

/**
 * Who `self` means on each side of a delegation. `targetUserId` is the
 * principal the requested grants will be evaluated for (a key's owner, the
 * user acted on, `PENDING_PRINCIPAL_ID` for an invitee); `actorUserId` is the
 * delegating principal's. `targetUserId: null` means the grants will only ever
 * be evaluated for a principal with no user id (an unowned key), so its `self`
 * statements cover nothing and are vacuous; never pass null for an invitee.
 */
export interface SubsetBinding {
  readonly targetUserId: string | null;
  readonly actorUserId: string | null;
}

/**
 * Replace `self` by the concrete principal; undefined when it can cover
 * nothing. Every scope `userInScope` is handed is bound through this first.
 */
export function bindSelfScope(scope: GrantScope, userId: string | null): GrantScope | undefined {
  if (scope.self !== true) return scope;
  if (userId === null) return undefined;
  const userIds = scope.userIds === undefined ? [userId] : scope.userIds.filter((id) => id === userId);
  if (userIds.length === 0) return undefined;
  return canonicalScope({ ...(scope.workspaceIds === undefined ? {} : { workspaceIds: scope.workspaceIds }), userIds });
}

interface Atom {
  readonly permission: PermissionName;
  readonly workspaceId: string | undefined;
  readonly userId: string | undefined;
}

function atomsOf(statement: GrantStatement): Atom[] {
  const workspaces: readonly (string | undefined)[] = statement.scope.workspaceIds ?? [undefined];
  const users: readonly (string | undefined)[] = statement.scope.userIds ?? [undefined];
  const atoms: Atom[] = [];
  for (const permissionName of statement.permissions) {
    for (const workspaceId of workspaces) {
      for (const userId of users) atoms.push({ permission: permissionName, workspaceId, userId });
    }
  }
  return atoms;
}

function statementCoversAtom(statement: GrantStatement, atom: Atom): boolean {
  if (!statement.permissions.includes(atom.permission)) return false;
  const { workspaceIds, userIds } = statement.scope;
  if (workspaceIds !== undefined && (atom.workspaceId === undefined || !workspaceIds.includes(atom.workspaceId))) return false;
  if (userIds !== undefined && (atom.userId === undefined || !userIds.includes(atom.userId))) return false;
  return true;
}

/**
 * The normative subset rule. `requested` is a subset of `actor` when every
 * (permission, resource) the requested grants allow for the target is allowed
 * by the actor's grants (plus the baseline) for the actor.
 *
 * 1. `self` is rebound on each side to that side's principal, so "own keys"
 *    for the target is compared as "keys of this user", never as the actor's
 *    own. A `self` statement for a principal with no user id covers nothing.
 * 2. Each requested statement is split into atoms: one permission, at most one
 *    workspace and one user. An atom is covered by one actor statement that
 *    holds the permission and, in every dimension the actor restricts, a
 *    matching value — so an atom unrestricted in a dimension the actor
 *    restricts is not covered, and a workspace scope is never a subset of a
 *    user scope or the reverse.
 * 3. The baseline is on the actor side because every principal holds it.
 *
 * Sound, and complete for grants whose actor statements differ only in their
 * list values; the master key is exempt at the call sites, not here.
 */
export function isGrantSubset(requested: readonly GrantStatement[], actor: readonly GrantStatement[], binding: SubsetBinding): boolean {
  const actorStatements: GrantStatement[] = [];
  for (const statement of withBaseline(actor)) {
    const scope = bindSelfScope(statement.scope, binding.actorUserId);
    if (scope !== undefined) actorStatements.push({ permissions: statement.permissions, scope });
  }
  for (const statement of requested) {
    const scope = bindSelfScope(statement.scope, binding.targetUserId);
    if (scope === undefined) continue;
    if (scope.workspaceIds?.length === 0 || scope.userIds?.length === 0) continue;
    for (const atom of atomsOf({ permissions: statement.permissions, scope })) {
      if (!actorStatements.some((candidate) => statementCoversAtom(candidate, atom))) return false;
    }
  }
  return true;
}

// ── List filtering ───────────────────────────────────────────────────────────

/**
 * One conjunctive filter; a list row is visible when any filter matches it.
 * `userIds` matches a row's holder, exactly as `allows`.
 */
export interface ScopeFilter {
  readonly workspaceIds?: readonly string[];
  readonly userIds?: readonly string[];
}

export type ScopeFilterResult =
  | { readonly kind: 'all' }
  | { readonly kind: 'none' }
  | { readonly kind: 'some'; readonly filters: readonly ScopeFilter[] };

/**
 * The row filter a list route applies for `permissionName`: exactly the rows
 * `allows` would admit one at a time, so a list can never show what a GET of
 * the same row would refuse.
 */
export function scopeFilterFor(grants: readonly GrantStatement[], permissionName: PermissionName, principalUserId: string | null): ScopeFilterResult {
  const filters: ScopeFilter[] = [];
  for (const statement of grants) {
    if (!statement.permissions.includes(permissionName)) continue;
    const scope = bindSelfScope(statement.scope, principalUserId);
    if (scope === undefined) continue;
    if (scope.workspaceIds === undefined && scope.userIds === undefined) return { kind: 'all' };
    if (scope.workspaceIds?.length === 0 || scope.userIds?.length === 0) continue;
    filters.push({
      ...(scope.workspaceIds === undefined ? {} : { workspaceIds: scope.workspaceIds }),
      ...(scope.userIds === undefined ? {} : { userIds: scope.userIds }),
    });
  }
  return filters.length === 0 ? { kind: 'none' } : { kind: 'some', filters };
}

export function scopeFilterAdmits(result: ScopeFilterResult, resource: AuthzResource): boolean {
  if (result.kind === 'all') return true;
  if (result.kind === 'none') return false;
  return result.filters.some((filter) => coversScope(filter, resource, null));
}

// ── Presets, grades and tokens ───────────────────────────────────────────────

/**
 * Expand a preset into stored grants. A scoped expansion refuses a preset that
 * holds any unscopable permission instead of silently leaving those at install
 * scope, which would be wider than the caller asked for.
 */
export function expandPreset(presetId: string, scope: GrantScope = {}, holder: PresetHolder = {}): readonly GrantStatement[] {
  const preset = PERMISSION_REGISTRY.presets.get(presetId);
  if (preset === undefined) throw invalid('preset', `unknown preset "${presetId}"`);
  if (preset.requiredScope !== undefined && scope[preset.requiredScope] === undefined) {
    throw invalid(`scope.${preset.requiredScope}`, `preset "${presetId}" requires scope.${preset.requiredScope}`);
  }
  const names = presetPermissionNames(preset, holder);
  if (isScoped(scope)) {
    const unscopable = names.find((name) => PERMISSION_REGISTRY.permissions.get(name)?.scopable !== true);
    if (unscopable !== undefined) {
      throw new AccessApiError('invalid_capability', `preset "${presetId}" includes install-wide ${unscopable} and cannot be scoped`, {
        param: 'scope',
        permission: unscopable,
      });
    }
  }
  return canonicalGrants([{ permissions: names, scope }]);
}

/**
 * Whether grants reach admin-grade authority over anyone but the principal
 * itself: an admin-grade permission in a statement not confined to `self`.
 * A member who may mint their own personal access tokens
 * (`management_keys.manage@self`) is not admin-grade; one who may mint keys
 * for a workspace is. This one derivation drives step-up, email-bound
 * invites and their 24 h bound, for roles and keys alike.
 */
export function isAdminGrade(grants: readonly GrantStatement[]): boolean {
  return grants.some((statement) => statement.scope.self !== true && statement.permissions.some((name) => PERMISSION_REGISTRY.permissions.get(name)?.adminGrade === true));
}

export function withoutSessionOnly(grants: readonly GrantStatement[]): readonly GrantStatement[] {
  return canonicalGrants(
    grants
      .map((statement) => ({ ...statement, permissions: statement.permissions.filter((name) => PERMISSION_REGISTRY.permissions.get(name)?.sessionOnly !== true) }))
      .filter((statement) => statement.permissions.length > 0),
  );
}

/**
 * A personal access token acts with what it stores AND what its holder may do
 * now, minus session-only permissions — recomputed per request, so a demotion
 * narrows every token at once.
 */
export function personalTokenGrants(stored: readonly GrantStatement[], holderGrants: readonly GrantStatement[]): readonly GrantStatement[] {
  return withoutSessionOnly(intersectGrants(stored, holderGrants));
}
