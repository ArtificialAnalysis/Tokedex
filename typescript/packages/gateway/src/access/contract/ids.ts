// Identifier policy for access keys and User Management entities.
//
// Keys are bare ULIDs (the public `keyId` of `tokedex_ik_`/`tokedex_mk_` tokens and the
// continuation owner `virtual:<keyId>`). Every other entity carries a registered
// prefix, so an id read in an audit event, a URL or a span says what it names.

import { ULID_PATTERN, generateKeyId } from '../../auth/key-id.js';

export const ENTITY_ID_PATTERN = /^[a-z]{2,4}_([0-9A-HJKMNP-TV-Z]{26}|default)$/;

export interface EntityPrefixSpec {
  readonly entity: string;
  /** Whether `<prefix>_default` names a singleton record. */
  readonly singleton: boolean;
  /**
   * Whether this prefix names a container: what `KeyOwner.workspaceId`, a
   * grant's `workspaceIds` and a role assignment's `RoleScope.workspaceId`
   * carry.
   */
  readonly container?: true;
}

export const ENTITY_PREFIXES = {
  usr: { entity: 'user', singleton: false },
  rol: { entity: 'role assignment', singleton: false },
  idn: { entity: 'identity-provider link', singleton: false },
  // What an identity provider pushed over SCIM about one of its people: a `scim` entity.
  scu: { entity: 'provisioned user', singleton: false },
  // A group an identity provider pushed over SCIM: a `scim` entity.
  scg: { entity: 'provisioned group', singleton: false },
  inv: { entity: 'invite', singleton: false },
  ses: { entity: 'session', singleton: false },
  bud: { entity: 'budget', singleton: false },
  set: { entity: 'settings singleton', singleton: true },
  // The install as an organisation: the `org` spend scope, which no
  // workspaces record can be mistaken for.
  org: { entity: 'organisation', singleton: true },
  // The org policy: `cfg_default` in the workspaces namespace.
  cfg: { entity: 'org policy', singleton: true },
  // Key templates; the seeded ones use fixed ids (`seededEntityId`).
  tpl: { entity: 'key template', singleton: false },
  // Which workspaces may call one model: one per restricted model.
  mac: { entity: 'model access', singleton: false },
  // Which workspaces may call one upstream provider: one per restricted provider.
  pac: { entity: 'provider access', singleton: false },
  ws: { entity: 'workspace', singleton: true, container: true },
  // Where spend alerts are sent: a `limits` entity.
  ach: { entity: 'alert channel', singleton: false },
  // A spend alert and one of its deliveries are rows of the spend-alert
  // store, not access entities; they are registered so an id read in a URL
  // or an email's Message-ID says what it names.
  alr: { entity: 'spend alert', singleton: false },
  dlv: { entity: 'alert delivery', singleton: false },
} as const satisfies Readonly<Record<string, EntityPrefixSpec>>;

export type EntityPrefix = keyof typeof ENTITY_PREFIXES;

export type EntityId<P extends EntityPrefix = EntityPrefix> = `${P}_${string}`;

export const ENTITY_PREFIX_LIST = Object.keys(ENTITY_PREFIXES) as readonly EntityPrefix[];

function prefixSpec(prefix: EntityPrefix): EntityPrefixSpec {
  return ENTITY_PREFIXES[prefix];
}

export function isKeyId(value: string): boolean {
  return ULID_PATTERN.test(value);
}

export function isEntityPrefix(value: string): value is EntityPrefix {
  return Object.hasOwn(ENTITY_PREFIXES, value);
}

/** The prefix of a well-formed registered entity id, or undefined. */
export function entityPrefixOf(id: string): EntityPrefix | undefined {
  const match = ENTITY_ID_PATTERN.exec(id);
  if (match === null) return undefined;
  const prefix = id.slice(0, id.indexOf('_'));
  if (!isEntityPrefix(prefix)) return undefined;
  if (match[1] === 'default' && !prefixSpec(prefix).singleton) return undefined;
  return prefix;
}

/** A well-formed id with this prefix (a `_default` singleton only where registered). */
export function isEntityId<P extends EntityPrefix>(prefix: P, id: string): id is EntityId<P> {
  return entityPrefixOf(id) === prefix;
}

export function newEntityId<P extends EntityPrefix>(prefix: P, now?: number): EntityId<P> {
  return `${prefix}_${generateKeyId(now)}`;
}

export function singletonEntityId<P extends EntityPrefix>(prefix: P): EntityId<P> {
  if (!prefixSpec(prefix).singleton) throw new Error(`entity prefix "${prefix}" has no singleton`);
  return `${prefix}_default`;
}

// ── Seeded ids ───────────────────────────────────────────────────────────────

/**
 * Seeded records (built-in templates and policies) need ids that are identical
 * on every install and can never collide with a minted one. A ULID whose
 * timestamp is zero satisfies both: `generateKeyId` only produces one for a
 * clock reading of 0, and the ordinal in the low digits sorts seeded records
 * before every minted one.
 */
export function seededEntityId<P extends EntityPrefix>(prefix: P, ordinal: number): EntityId<P> {
  if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 9999) throw new RangeError(`seeded ordinal out of range: ${ordinal}`);
  return `${prefix}_${String(ordinal).padStart(26, '0')}`;
}

export function isSeededEntityId(id: string): boolean {
  const prefix = entityPrefixOf(id);
  return prefix !== undefined && id.slice(prefix.length + 1, prefix.length + 11) === '0000000000';
}

// ── Containers ───────────────────────────────────────────────────────────────

export function containerPrefixes(): readonly EntityPrefix[] {
  return ENTITY_PREFIX_LIST.filter((prefix) => (ENTITY_PREFIXES[prefix] as EntityPrefixSpec).container === true);
}

export function isContainerId(id: string): boolean {
  const prefix = entityPrefixOf(id);
  return prefix !== undefined && containerPrefixes().includes(prefix);
}
