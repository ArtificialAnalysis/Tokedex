// How records other than keys live in the access store's generic entity table.
//
// Authority records (users, role assignments, budgets, workspaces) are
// entities: revisioned, audited, replicated through the change log and, unless
// they bear secrets (invites, credentials), held in memory. Operational records
// (sessions, throttles, OIDC transactions) are ephemeral: unaudited, expiring,
// never in a revision. The workspaces model keeps its entity kinds in its own
// namespace, and no DDL.

import type { AccessJson } from '@tokedex/ports';
import { isEntityId, type EntityPrefix } from './ids.js';

export type { AccessJson };

/**
 * The workspaces model's namespace: its entity kinds, and the key and user
 * extensions it stamps (`extensions.workspaces`). The value is persisted, and
 * it is the only extension key a key or user record may carry.
 */
export const WORKSPACES_NAMESPACE = 'workspaces';

export type EntityBody = { readonly [field: string]: AccessJson };

export interface EntityKindSpec<T> {
  /** Unique within its namespace, e.g. `user`, `owner`, `workspace`. */
  readonly kind: string;
  readonly idPrefix: EntityPrefix;
  /**
   * Every top-level body field, declared, so a test can hold that no entity
   * stores a role outside the foundation's role assignments (`roleBearingFields`).
   */
  readonly fields: readonly string[];
  /** Strict narrower; unknown fields are refused. */
  parse(body: unknown): T;
  serialize(value: T): EntityBody;
  /** Normalised unique value among live rows (lower-cased email, `iss|sub`, slug). */
  uniqueKey?(value: T): string | undefined;
  status?(value: T): string | undefined;
  readonly maxBodyBytes: number;
}

/**
 * The type-erased form a list of kinds holds. `EntityKindSpec<T>` both takes
 * and returns `T`, so specs of different kinds share no common supertype; the
 * one cast lives here instead of at every declaration.
 */
export type AnyEntityKindSpec = EntityKindSpec<unknown>;

export function defineEntityKind<T>(spec: EntityKindSpec<T>): AnyEntityKindSpec {
  return spec as unknown as AnyEntityKindSpec;
}

/**
 * Field names that would make an entity a second source of grants. Roles live
 * only in foundation `role_assignment` records, which `grantsFor` reads, and
 * membership of a unit is a scoped role assignment, never a list on the unit.
 */
const ROLE_FIELD_PATTERN = /^(roles?|assignments?|permissions|grants|teamAdminOf|admins?|members?|memberships?)$|^role[A-Z]|[a-z]Roles?(Id)?$|[a-z]Admins?$/;

export function roleBearingFields(spec: Pick<AnyEntityKindSpec, 'fields'>): readonly string[] {
  return spec.fields.filter((field) => ROLE_FIELD_PATTERN.test(field));
}

const USER_FIELD_PATTERN = /^(users?|userIds?|principals?|principalIds?|subjects?|people|persons?)$/;

function namesUser(value: AccessJson): boolean {
  if (typeof value === 'string') return isEntityId('usr', value);
  return Array.isArray(value) && value.some((entry) => typeof entry === 'string' && isEntityId('usr', entry));
}

function namesRole(value: AccessJson, roleIds: ReadonlySet<string>): boolean {
  if (typeof value === 'string') return roleIds.has(value);
  return Array.isArray(value) && value.some((entry) => typeof entry === 'string' && roleIds.has(entry));
}

/**
 * Paths inside a serialized body that pair a person with a role, at any
 * depth: an object holding a user reference (a `usr_…` value or a user-named
 * field) together with a role reference (a role-named field, or a value from
 * the role catalogue). `{ access: [{ userId, role }] }` is a second
 * grant source however its fields are named; `{ providerId, group, role }` (a
 * group-to-role binding) and `{ templateId, authority }` (a key's provenance)
 * are not, because they name no person.
 *
 * The service refuses a workspaces entity or extension write whose body has
 * any, and the workspaces tests run it over their serialized fixtures. This
 * complements the field-name check, which cannot see nested shapes.
 */
export function grantShapedPaths(body: AccessJson, roleIds: readonly string[]): readonly string[] {
  const roles = new Set(roleIds);
  const found: string[] = [];
  const visit = (value: AccessJson, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${path}[${index}]`));
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const entries = Object.entries(value);
    const user = entries.some(([field, entry]) => USER_FIELD_PATTERN.test(field) || namesUser(entry));
    const role = entries.some(([field, entry]) => ROLE_FIELD_PATTERN.test(field) || namesRole(entry, roles));
    if (user && role) found.push(path === '' ? '$' : path);
    for (const [field, entry] of entries) visit(entry, path === '' ? field : `${path}.${field}`);
  };
  visit(body, '');
  return found;
}

/**
 * A user or key extension blob (`extensions.workspaces`), checked on
 * every write: an object whose top-level fields are declared, holding no
 * grant-shaped path.
 */
export function extensionProblems(value: AccessJson, declaredFields: readonly string[], roleIds: readonly string[]): readonly string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return ['an extension is a JSON object'];
  const problems = Object.keys(value).filter((field) => !declaredFields.includes(field)).map((field) => `extension field ${field} is not declared`);
  for (const path of grantShapedPaths(value, roleIds)) problems.push(`extension ${path} pairs a person with a role; roles live only in role assignments`);
  return problems;
}
