// The foundation's `/control/v1` routes: who am I, what is on, the catalogue,
// and the inference-key, management-key and playground-key lifecycles.
//
// Every route sits behind the single gate, which has already resolved the
// principal, chosen the body case and authorized the row's resource; a
// handler reads that decision and never re-derives authority. Every write
// goes through `AccessService.mutate` as that principal, so `assertKeyWrite`
// holds it to the same scope the gate did, and the audit event names it.
//
// Every response here is `no-store`: keys, grants and principals are not for
// caches. A response that reveals a token also carries `Pragma: no-cache`
// (the gate adds it for a revealing row), and the token appears in it exactly
// once.

import { randomUUID } from 'node:crypto';
import type { NodeUpgradeCheck } from '@tokedex/gateway-dashboard';
import { Hono, type Context, type Env } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AccessJson } from '@tokedex/ports';
import { generateKeyId } from '../auth/key-id.js';
import type { ControllerCatalogue } from '../control-plane/controller.js';
import {
  AccessApiError,
  DEFAULT_ROTATION_GRACE,
  PERMISSION_REGISTRY,
  PLAYGROUND_MAX_TTL_SECONDS,
  PRINCIPAL_CAPS,
  ROTATION_GRACE_MS,
  STEP_UP_WINDOW_MS,
  WORKSPACES_NAMESPACE,
  assertKeyPurge,
  assertKnownModels,
  assertKnownProviders,
  canonicalGrants,
  expandPreset,
  invalid,
  isEntityId,
  isKeyId,
  isPersonalAccessToken,
  isRecord,
  jsonBody,
  keyEffectiveStatus,
  keyResource,
  keyTransition,
  liveSecrets,
  onlyFields,
  parseGrantStatements,
  presetPermissionNames,
  principalAllows,
  principalUserId,
  send,
  withBaseline,
  type AccessKeyRecord,
  type AuthzResource,
  type ControlPrincipal,
  type FeaturesDto,
  type ReleaseDto,
  type GrantScope,
  type IdentityTier,
  type GrantStatement,
  type KeyDraft,
  type KeyOwner,
  type KeyType,
  type RevokeReason,
  type RotationGrace,
} from './contract/index.js';
import { gateDecision, type GateRequest, type GateResourceResolver, type GateResourceResolvers } from './control-gate.js';
import { accessErrorReply } from './http-errors.js';
import { principalSummary } from './identity/sessions.js';
import { keyView, listKeyPage, parseKeyListQuery, readKeyListQueryWire, type KeyUsageView } from './key-views.js';
import { PLAYGROUND_TAG, isReservedKeyTag, isSessionPlaygroundKey, playgroundModels, playgroundSessionTag } from './playground-keys.js';
import { PLAYGROUND_BUDGET_NANO_USD, keyHasOwnBudget } from '../limits/entities.js';
import { PLAYGROUND_WINDOW } from '../limits/snapshot.js';
import type { AccessService, FoundationKeyPatch } from './service.js';
import { DEFAULT_WORKSPACE_ID, canSelfServeKey, features, keyOutsideLimits, personalKeyHolder, templateBudget } from './workspaces/index.js';

export const SHOWN_ONCE = 'This token is shown once and cannot be retrieved again. Store it now.';

/**
 * The fixed budget a playground key is held to over its lifetime, echoed in
 * the mint response. Its spend is charged to its creator's chain like any of
 * their keys', so their own budgets bind it too.
 */
export { PLAYGROUND_BUDGET_NANO_USD } from '../limits/entities.js';

export interface AccessControlApiOptions {
  readonly service: AccessService;
  readonly catalogue: () => ControllerCatalogue | undefined;
  /** How long another replica may keep serving a key this one changed; 0 without replication. */
  readonly propagationBoundMs: number;
  readonly replicated: boolean;
  readonly now?: () => number;
  /** The operator log: where a fault's detail goes instead of the reply. */
  readonly warn?: (message: string) => void;
  /**
   * When the request's session would idle out if nothing else happened: a
   * playground key never outlives it, so a session that times out leaves no
   * key of its own behind. Undefined without a session.
   */
  readonly sessionIdleDeadline?: (c: Context) => Promise<number | undefined>;
  /** The identity tier `/features` reports, which counts invites and identity providers. */
  readonly identityTier: () => Promise<IdentityTier>;
  /** What `/release` reports; absent where the gateway does not serve its catalogue, such as catalogue recovery. */
  readonly release?: (verify: boolean) => ReleaseDto | Promise<ReleaseDto>;
  readonly managedNode?: ManagedNode;
}

export interface ManagedNode {
  launcher(): ReleaseDto['launcher'];
  check(principal: ControlPrincipal, service: AccessService): Promise<NodeUpgradeCheck>;
  upgrade(principal: ControlPrincipal, ticket: string, service: AccessService): Promise<void>;
}

export type AccessControlApi = ReturnType<typeof createAccessControlApi>;

type KeyFamily = { readonly type: KeyType; readonly path: string; readonly resource: 'inference_key' | 'management_key' };

const INFERENCE = { type: 'inference', path: 'inference-keys', resource: 'inference_key' } as const satisfies KeyFamily;
const MANAGEMENT = { type: 'management', path: 'management-keys', resource: 'management_key' } as const satisfies KeyFamily;

const EXPIRES_IN_MS: Readonly<Record<string, number | null>> = {
  '1d': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  '90d': 90 * 86_400_000,
  '1y': 365 * 86_400_000,
  never: null,
};

// ── Body parsing ─────────────────────────────────────────────────────────────

function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalid(field, `${field} must be a string`);
  return value;
}

function nullableString(body: Record<string, unknown>, field: string): string | null | undefined {
  return body[field] === null ? null : optionalString(body, field);
}

function stringList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw invalid(field, `${field} must be an array of strings`);
  return value as string[];
}

/** Tags a caller may set: the playground route's own are refused, so no key can pose as one of a session's. */
function callerTags(body: Record<string, unknown>): readonly string[] | undefined {
  if (body['tags'] === undefined) return undefined;
  const tags = stringList(body['tags'], 'tags');
  const reserved = tags.find(isReservedKeyTag);
  if (reserved !== undefined) throw invalid('tags', `the ${reserved} tag is reserved for playground keys`);
  return tags;
}

function parseTimestamp(value: unknown, field: string): number | null {
  if (value === null) return null;
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw invalid(field, `${field} must be an ISO-8601 time or null`);
  return ms;
}

/** `expiresIn` (a preset window) or `expiresAt`, never both; neither is never. */
function parseExpiry(body: Record<string, unknown>, now: number): number | null {
  if (body['expiresIn'] !== undefined && body['expiresAt'] !== undefined) throw invalid('expiresIn', 'give expiresIn or expiresAt, not both');
  if (body['expiresIn'] !== undefined) {
    const window = body['expiresIn'];
    if (typeof window !== 'string' || !Object.hasOwn(EXPIRES_IN_MS, window)) throw invalid('expiresIn', `expiresIn is one of ${Object.keys(EXPIRES_IN_MS).join(', ')}`);
    const ms = EXPIRES_IN_MS[window] ?? null;
    return ms === null ? null : now + ms;
  }
  return body['expiresAt'] === undefined ? null : parseTimestamp(body['expiresAt'], 'expiresAt');
}

function parseOwner(raw: unknown): KeyOwner {
  if (!isRecord(raw)) throw invalid('owner', 'owner must be an object');
  onlyFields(raw, ['kind', 'userId', 'workspaceId']);
  const kind = raw['kind'];
  if (kind !== 'personal' && kind !== 'service' && kind !== 'none') throw invalid('owner.kind', 'owner.kind is personal, service or none');
  const id = (field: string): string | null => {
    const value = raw[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw invalid(`owner.${field}`, `owner.${field} must be a string or null`);
    return value;
  };
  return { kind, userId: id('userId'), workspaceId: id('workspaceId') };
}

/** Where a new key lands when the body names no owner: a person's own key, or an unowned one. */
function defaultOwner(principal: ControlPrincipal): KeyOwner {
  return principal.kind === 'user' ? { kind: 'personal', userId: principal.userId, workspaceId: null } : { kind: 'none', userId: null, workspaceId: null };
}

/**
 * Where a minted key lands, resolved once for the gate (`key_body`) and the
 * handler alike: the owner the body names, or the default. An inference key
 * that names no workspace lands in the Default one (`createKey`), so it is
 * authorized there, where a workspace-scoped admin or developer of it holds
 * the right to mint. An admin key that names no owner belongs to no one and
 * to no workspace. A personal access token never reaches here: the gate's
 * `personal` case takes its owner from the caller.
 */
function mintOwner(type: KeyType, body: Record<string, unknown>, principal: ControlPrincipal): KeyOwner {
  if (type === 'management') return body['owner'] === undefined ? { kind: 'none', userId: null, workspaceId: null } : parseOwner(body['owner']);
  const owner = body['owner'] === undefined ? defaultOwner(principal) : parseOwner(body['owner']);
  return owner.workspaceId === null ? { ...owner, workspaceId: DEFAULT_WORKSPACE_ID } : owner;
}

function parseLimits(raw: unknown): { readonly rpm: number | null } {
  if (!isRecord(raw)) throw invalid('limits', 'limits must be an object');
  onlyFields(raw, ['rpm']);
  const rpm = raw['rpm'] ?? null;
  if (rpm !== null && typeof rpm !== 'number') throw invalid('limits.rpm', 'limits.rpm must be a number or null');
  return { rpm };
}

/** The draft fields an inference and a management mint read alike. */
function commonDraftFields(body: Record<string, unknown>, now: number): Pick<KeyDraft, 'expiresAt' | 'description' | 'limits' | 'tags' | 'extension' | 'heldByLabel'> {
  const tags = callerTags(body);
  const description = nullableString(body, 'description');
  const heldByLabel = nullableString(body, 'heldByLabel');
  return {
    expiresAt: parseExpiry(body, now),
    ...(description === undefined ? {} : { description }),
    ...(body['limits'] === undefined ? {} : { limits: parseLimits(body['limits']) }),
    ...(tags === undefined ? {} : { tags }),
    ...(body['extension'] === undefined ? {} : { extension: body['extension'] as AccessJson }),
    ...(heldByLabel === undefined ? {} : { heldByLabel }),
  };
}

/**
 * A person's key reveals its secret to that person only: nobody mints
 * or re-secrets a key another person holds and keeps its token. Someone
 * else offers it secretless instead, and the holder picks it up.
 */
function assertRevealsToHolder(holder: string | null, principal: ControlPrincipal, action: string): void {
  if (holder === null) return;
  if (principal.kind === 'user' && principal.userId === holder) return;
  throw new AccessApiError('permission_denied', `only the person who holds a personal key can ${action} it; offer it secretless and they pick it up`);
}

function parseInferenceCreateBody(body: object, principal: ControlPrincipal, catalogue: ControllerCatalogue | undefined, now: number) {
  onlyFields(body, ['name', 'description', 'allowedModels', 'allowedProviders', 'expiresIn', 'expiresAt', 'owner', 'limits', 'tags', 'extension', 'heldByLabel', 'secretless']);
  const name = optionalString(body, 'name');
  if (name === undefined) throw invalid('name', 'name is required');
  if (!('allowedModels' in body)) throw invalid('allowedModels', 'allowedModels is required: a list of models, or null for every model');
  const allowedModels = body['allowedModels'] === null ? null : stringList(body['allowedModels'], 'allowedModels');
  assertKnownModels(catalogue, allowedModels, 'allowedModels');
  const allowedProviders = body['allowedProviders'] === undefined || body['allowedProviders'] === null ? null : stringList(body['allowedProviders'], 'allowedProviders');
  assertKnownProviders(catalogue, allowedProviders, 'allowedProviders');
  const secretless = body['secretless'] ?? false;
  if (typeof secretless !== 'boolean') throw invalid('secretless', 'secretless must be a boolean');
  const owner = mintOwner('inference', body, principal);
  if (secretless && owner.kind !== 'personal') throw invalid('secretless', 'secretless requires a personal owner');
  if (!secretless) assertRevealsToHolder(owner.kind === 'personal' ? owner.userId : null, principal, 'mint a secret for');
  const { description, heldByLabel, limits, tags, extension } = commonDraftFields(body, now);
  const expiresAt = nullableString(body, 'expiresAt');
  const expiresIn = optionalString(body, 'expiresIn');
  return {
    name, allowedModels,
    ...(body['allowedProviders'] === undefined ? {} : { allowedProviders }),
    ...(body['secretless'] === undefined ? {} : { secretless: body['secretless'] === null ? null : secretless }),
    ...(description === undefined ? {} : { description }),
    ...(heldByLabel === undefined ? {} : { heldByLabel }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(expiresIn === undefined ? {} : { expiresIn }),
    ...(body['owner'] === undefined ? {} : { owner }),
    ...(limits === undefined ? {} : { limits }),
    ...(tags === undefined ? {} : { tags }),
    ...(extension === undefined ? {} : { extension }),
  };
}

function parseKeyRevokeBody(body: object) {
  onlyFields(body, ['reason']);
  const reason = body['reason'] ?? 'operator';
  // `policy` and `owner_offboarded` are the sweeps' and offboarding's own reasons.
  if (reason !== 'operator' && reason !== 'compromised') throw invalid('reason', 'reason is operator or compromised');
  return { ...(body['reason'] === undefined ? {} : { reason: body['reason'] === null ? null : reason } as const) };
}

function parseKeyRotateBody(body: object) {
  onlyFields(body, ['grace', 'endPreviousGrace']);
  const grace = body['grace'] ?? DEFAULT_ROTATION_GRACE;
  if (typeof grace !== 'string' || !Object.hasOwn(ROTATION_GRACE_MS, grace)) throw invalid('grace', `grace is one of ${Object.keys(ROTATION_GRACE_MS).join(', ')}`);
  const endPreviousGrace = body['endPreviousGrace'] ?? false;
  if (typeof endPreviousGrace !== 'boolean') throw invalid('endPreviousGrace', 'endPreviousGrace must be a boolean');
  return {
    ...(body['grace'] === undefined ? {} : { grace: body['grace'] === null ? null : grace as RotationGrace }),
    ...(body['endPreviousGrace'] === undefined ? {} : { endPreviousGrace: body['endPreviousGrace'] === null ? null : endPreviousGrace }),
  };
}

function parseScope(raw: unknown): GrantScope {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw invalid('scope', 'scope must be an object');
  onlyFields(raw, ['workspaceIds', 'userIds']);
  return {
    ...(raw['workspaceIds'] === undefined ? {} : { workspaceIds: stringList(raw['workspaceIds'], 'scope.workspaceIds') }),
    ...(raw['userIds'] === undefined ? {} : { userIds: stringList(raw['userIds'], 'scope.userIds') }),
  };
}

// ── The resource extractors this API serves ──────────────────────────────────

function keyRecord(type: KeyType, { params, model }: GateRequest): AccessKeyRecord | undefined {
  const keyId = params['keyId'] ?? '';
  const record = isKeyId(keyId) ? model.records.get(keyId) : undefined;
  return record === undefined || record.type !== type ? undefined : record;
}

function keyExtractor(type: KeyType): GateResourceResolver {
  return (request) => {
    const record = keyRecord(type, request);
    return record === undefined ? undefined : keyResource(record.owner);
  };
}

/** An offer is visible to its holder alone; to anyone else it is not there. */
const offerExtractor: GateResourceResolver = (request) => {
  const record = keyRecord('inference', request);
  const { principal } = request;
  return record !== undefined && principal.kind === 'user' && record.owner.kind === 'personal' && record.owner.userId === principal.userId ? keyResource(record.owner) : undefined;
};

/** A create is authorized where the key will land (`mintOwner`). */
function createResource({ row, body, principal }: GateRequest): AuthzResource | undefined {
  const type: KeyType = row.pattern.endsWith(`/${MANAGEMENT.path}`) ? 'management' : 'inference';
  return keyResource(mintOwner(type, isRecord(body) ? body : {}, principal));
}

// ── The API ──────────────────────────────────────────────────────────────────

export function createAccessControlApi(options: AccessControlApiOptions) {
  const { service } = options;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const app = new Hono();

  app.onError((error, c) => {
    const { status, body } = accessErrorReply(error, warn, clock);
    c.header('Cache-Control', 'no-store');
    return c.json(body, status as ContentfulStatusCode);
  });

  const principalOf = (c: Context): ControlPrincipal => gateDecision(c).principal;

  async function lastUse(keyIds: readonly string[]): Promise<ReadonlyMap<string, readonly KeyUsageView[]>> {
    if (keyIds.length === 0) return new Map();
    try {
      return await service.store.usage.read(keyIds);
    } catch (error) {
      throw Object.assign(new AccessApiError('access_store_unavailable', 'the access store could not be read or written'), { cause: error });
    }
  }

  async function view(record: AccessKeyRecord) {
    return keyView(record, (await lastUse([record.keyId])).get(record.keyId) ?? [], clock());
  }

  /** The record as the model holds it now: after a mutation, what the store committed. */
  function current(keyId: string): AccessKeyRecord {
    const record = service.model().records.get(keyId);
    if (record === undefined) throw new AccessApiError('not_found', `no key ${keyId}`);
    return record;
  }

  function audit(family: KeyFamily, verb: string, record: Pick<AccessKeyRecord, 'keyId' | 'owner'>, changedFields?: readonly string[]) {
    return {
      action: `${family.resource}.${verb}`,
      resource: { type: family.resource, id: record.keyId },
      scope: { workspaceId: record.owner.workspaceId },
      ...(changedFields === undefined ? {} : { changedFields }),
    };
  }

  function mutateOptions() {
    return { requestId: randomUUID() };
  }

  // ── Who am I, what is on ─────────────────────────────────────────────────

  const me = app.get('/me', (c) => {
    const principal = principalOf(c);
    const model = service.model();
    const permissions = principal.kind === 'master'
      ? [...PERMISSION_REGISTRY.permissions.keys()].sort()
      : [...new Set(withBaseline(principal.grants).flatMap((statement) => statement.permissions))].sort();
    return send(c, {
      object: 'principal',
      ...principalSummary(principal, model),
      via: principal.via.method,
      grants: principal.kind === 'master' ? null : canonicalGrants(principal.grants),
      permissions,
      // What it holds install-wide, as the gate judges an install-level
      // resource: a list served only to unscoped readers (the audit log, the
      // trace list) needs one, and the dashboard links to it only then.
      installPermissions: permissions.filter((name) => principalAllows(principal, name, {})),
      ...(principal.via.method === 'session' ? { csrfToken: principal.via.csrfToken, stepUpUntil: principal.kind === 'management_key' ? null : new Date(principal.via.authenticatedAt + STEP_UP_WINDOW_MS).toISOString() } : {}),
      ...(principal.kind === 'user' ? { selfServe: selfServeMode(principal.userId) } : {}),
      // When the key presenting this request ends: an admin key's or a
      // personal access token's own expiry. A session reports its own.
      ...(principal.via.method === 'session' ? {} : { expiresAt: credentialExpiry(principal, model) }),
    });
  });

  /** The presenting key's expiry, or null when it has none (the master key never does). */
  function credentialExpiry(principal: ControlPrincipal, model: ReturnType<typeof service.model>): string | null {
    const keyId = principal.kind === 'management_key' ? principal.keyId : principal.via.method === 'pat' ? principal.via.keyId : null;
    const expiresAt = keyId === null ? null : model.records.get(keyId)?.expiresAt ?? null;
    return expiresAt === null ? null : new Date(expiresAt).toISOString();
  }

  // A personal access token ends itself: how `tdx auth logout` revokes the
  // token a browser sign-in gave it. Any token may, whatever it may otherwise
  // do (`assertKeyWrite` lets a credential always revoke itself).
  const meRevoke = app.post('/me/revoke', async (c) => {
    const principal = principalOf(c);
    if (principal.kind !== 'user' || principal.via.method !== 'pat') {
      throw new AccessApiError('permission_denied', 'only a personal access token revokes itself here; revoke other keys by id');
    }
    const keyId = principal.via.keyId;
    const record = current(keyId);
    if (keyTransition(record, 'revoke', clock()).kind !== 'idempotent') {
      await service.mutate(principal, {
        ...audit(MANAGEMENT, 'revoke', record),
        plan: (tx) => tx.keys.revoke(keyId, 'operator'),
      }, mutateOptions());
    }
    return send(c, { object: 'management_key' as const, id: keyId, revoked: true as const });
  });

  /** Whether this person mints their own keys. */
  function selfServeMode(userId: string): string {
    const model = service.model();
    const user = model.identity.users.get(userId);
    if (user === undefined) return 'none';
    return canSelfServeKey(user, model.identity.assignments.get(user.id) ?? [], clock()).mode;
  }

  const featureDiscovery = app.get('/features', async (c) => {
    const principal = principalOf(c);
    const model = service.model();
    const now = clock();
    const location = service.store.location;
    // The store's backend and its write count say how the install runs and
    // how busy it is: for whoever reads the gateway's status, not for every
    // credential that may ask what to show.
    const readsStatus = principalAllows(principal, 'status.read', {});
    const reply = {
      object: 'features',
      identityTier: await options.identityTier(),
      tokenFormat: 'tokedex-v2',
      ...(readsStatus
        ? {
          accessStore: {
            backend: location.startsWith('memory:') ? 'memory' : options.replicated ? 'postgres' : 'sqlite',
            revision: model.revision,
            replicated: options.replicated,
            propagationBoundMs: options.propagationBoundMs,
            // A single-writer store's snapshot is current by construction, however
            // long nothing has been committed; only a follower's can lag.
            snapshotAgeMs: options.replicated ? Math.max(0, now - service.syncedAt()) : 0,
          },
        }
        : {}),
      workspaces: features(model.snapshot.workspaces, principal, now),
    } satisfies FeaturesDto;
    return send(c, reply);
  });

  // `/version` stays public and says less: the exact release only behind sign-in.
  const releaseRead = app.get('/release', async (c) => {
    if (options.release === undefined) throw new AccessApiError('not_found', 'this gateway does not report its release here');
    const release = await options.release(c.req.query('verify') === '1');
    const principal = principalOf(c);
    const launcher = principal.via.method === 'session' && principal.kind !== 'management_key' &&
      principalAllows(principal, 'identity.manage', {}) && principalAllows(principal, 'catalogue.manage', {})
      ? options.managedNode?.launcher() : undefined;
    return send(c, { ...release, ...(launcher === undefined ? {} : { launcher }) } satisfies ReleaseDto);
  });

  function localLauncher() {
    const launcher = options.managedNode;
    if (!launcher?.launcher()) throw new AccessApiError('not_found', 'local upgrades are unavailable');
    return launcher;
  }
  app.post('/release/check', async (c) => {
    const launcher = localLauncher();
    onlyFields(await jsonBody(c), []);
    if (new URL(c.req.url).search || !(await c.req.text())) throw invalid('body', 'expected an empty object');
    return send(c, await launcher.check(principalOf(c), service));
  });
  app.post('/release/upgrade', async (c) => {
    const launcher = localLauncher();
    const body = await jsonBody(c);
    onlyFields(body, ['ticket']);
    const ticket = body['ticket'];
    if (typeof ticket !== 'string' || new URL(c.req.url).search) throw invalid('body', 'expected only the upgrade ticket');
    await launcher.upgrade(principalOf(c), ticket, service);
    return send(c, { state: 'accepted' });
  });

  app.get('/permissions', (c) => send(c, {
    object: 'permissions',
    permissions: [...PERMISSION_REGISTRY.permissions.values()].map((spec) => ({ ...spec })),
    presets: [...PERMISSION_REGISTRY.presets.values()].map((preset) => ({
      id: preset.id,
      label: preset.label,
      description: preset.description,
      permissions: presetPermissionNames(preset),
      ...(preset.requiredScope === undefined ? {} : { requiredScope: preset.requiredScope }),
    })),
  }));

  const catalogueModels = app.get('/catalogue/models', (c) => send(c, {
    object: 'list',
    data: (options.catalogue()?.models ?? []).map((model) => ({ object: 'catalogue_model' as const, id: model.id, clientDialects: model.clientDialects, kind: model.kind, ...(model.codexSearch === undefined ? {} : { codexSearch: model.codexSearch }), ...(model.clientProfiles === undefined ? {} : { clientProfiles: model.clientProfiles }) })),
  }));

  app.get('/catalogue/providers', (c) => {
    // One view for every provider: each new view reads readiness again.
    const catalogue = options.catalogue();
    return send(c, {
      object: 'list',
      data: (catalogue?.providerIds ?? []).map((id) => ({ id, displayName: catalogue?.providers.find((provider) => provider.id === id)?.displayName ?? id })),
    });
  });

  app.get('/catalogue/groups', (c) => {
    const groups = options.catalogue()?.groups;
    if (groups === undefined) throw new AccessApiError('not_found', 'this runtime has no compiled groups; its models are at /control/v1/catalogue/models');
    // The data plane's inventory, under its names, so one reader reads either.
    return send(c, { object: 'list', ...groups });
  });

  app.get('/catalogue/custom-models', (c) => {
    const customModels = options.catalogue()?.customModels;
    if (customModels === undefined) throw new AccessApiError('not_found', 'this runtime serves no custom models');
    return send(c, { customModels });
  });

  // What one inference key's coding-agent setups may default from: computed
  // under the key's own providers, workspace and credentials, as its calls
  // are. Its readers are the key's own readers (the route's gate).
  app.get('/inference-keys/:keyId/setup-efforts', (c) => {
    const keyId = c.req.param('keyId');
    if (current(keyId).type !== 'inference') throw new AccessApiError('not_found', `no key ${keyId}`);
    const key = service.model().snapshot.keys.get(keyId);
    const setupEfforts = options.catalogue()?.setupEfforts;
    return send(c, {
      object: 'list',
      data: key === undefined || setupEfforts === undefined ? [] : setupEfforts(key).map((row) => ({ object: 'setup_efforts' as const, ...row })),
    });
  });

  // ── The two key families ─────────────────────────────────────────────────

  function registerFamily<const Path extends string>(family: KeyFamily & { readonly path: Path }) {
    const base = `/${family.path}`;
    // Preserve literal GET captures without changing the shared mutations'
    // original non-generic context. The detail handler needs only its suffix.
    const readPath = `/${family.path}` as const;

    const list = app.get(readPath, async (c) => {
      const decision = gateDecision(c);
      const query = parseKeyListQuery(new URL(c.req.url).searchParams, principalUserId(decision.principal));
      const now = clock();
      const filter = decision.listFilter ?? { kind: 'none' as const };
      const model = service.model();
      const page = await listKeyPage(model.records.values(), family.type, filter, query, now, lastUse, (record) => keyOutsideLimits(record, model.snapshot.workspaces, now));
      const usage = page.usage ?? await lastUse(page.records.map((record) => record.keyId));
      return send(c, {
        object: 'list',
        data: page.records.map((record) => keyView(record, usage.get(record.keyId) ?? [], now)),
        page: { next: page.next, hasMore: page.next !== null, limit: query.limit },
      });
    });

    const detail = app.get(`${readPath}/:keyId`, async (c: Context<Env, `${string}/:keyId`>) => send(c, await view(current(c.req.param('keyId')))));

    app.patch(`${base}/:keyId`, async (c) => {
      const principal = principalOf(c);
      const keyId = c.req.param('keyId');
      const body = await jsonBody(c);
      const policyFields = family.type === 'inference' ? ['allowedModels', 'allowedProviders'] : ['grants', 'preset', 'scope'];
      onlyFields(body, ['name', 'description', 'tags', 'expiresAt', 'limits', 'extension', ...policyFields]);
      const patch: { -readonly [K in keyof FoundationKeyPatch]: FoundationKeyPatch[K] } = {};
      // The audit vocabulary's names for what the patch touches.
      const changed = new Set<string>();
      const name = optionalString(body, 'name');
      if (name !== undefined) {
        patch.name = name;
        changed.add('name');
      }
      if (body['description'] !== undefined) {
        patch.description = nullableString(body, 'description') ?? null;
        changed.add('description');
      }
      if (body['tags'] !== undefined) {
        // A playground key keeps the tags that tie it to its session; no other key gains them.
        const kept = current(keyId).tags.filter(isReservedKeyTag);
        patch.tags = [...kept, ...(callerTags(body) ?? [])];
        changed.add('tags');
      }
      if (body['expiresAt'] !== undefined) {
        patch.expiresAt = parseTimestamp(body['expiresAt'], 'expiresAt');
        changed.add('expiresAt');
      }
      if (body['limits'] !== undefined) {
        patch.limits = parseLimits(body['limits']);
        changed.add('limits');
      }
      if (body['extension'] !== undefined) patch.extension = body['extension'] as AccessJson;
      if (body['allowedModels'] !== undefined) {
        patch.allowedModels = body['allowedModels'] === null ? null : stringList(body['allowedModels'], 'allowedModels');
        assertKnownModels(options.catalogue(), patch.allowedModels, 'allowedModels');
        changed.add('allowedModelIds');
      }
      if (body['allowedProviders'] !== undefined) {
        patch.allowedProviders = body['allowedProviders'] === null ? null : stringList(body['allowedProviders'], 'allowedProviders');
        assertKnownProviders(options.catalogue(), patch.allowedProviders, 'allowedProviders');
        changed.add('allowedProviderIds');
      }
      if (body['scope'] !== undefined && body['preset'] === undefined) throw invalid('scope', 'scope applies to a preset');
      if (body['grants'] !== undefined || body['preset'] !== undefined) {
        const scoped = parseManagementGrants(body, current(keyId));
        patch.grants = scoped.grants;
        patch.preset = scoped.preset;
        changed.add('grants');
      }
      const unchanged = (record: AccessKeyRecord): boolean => {
        const { extension, ...fields } = patch;
        const sameFields = Object.entries(fields).every(([field, value]) => JSON.stringify(record[field as keyof AccessKeyRecord]) === JSON.stringify(value));
        return sameFields && (extension === undefined || JSON.stringify(record.extensions[WORKSPACES_NAMESPACE]) === JSON.stringify(extension));
      };
      // A patch that changes nothing is answered without a write or an event.
      if (unchanged(current(keyId))) return send(c, await view(current(keyId)));
      const before = current(keyId);
      await service.mutate(principal, {
        ...audit(family, 'update', before, [...changed]),
        plan: (tx) => {
          const staged = tx.keys.get(keyId);
          if (staged === undefined) throw new AccessApiError('not_found', `no key ${keyId}`);
          if (!unchanged(staged)) tx.keys.update(keyId, patch);
        },
      }, { ...mutateOptions(), skipIfUnchanged: true });
      return send(c, await view(current(keyId)));
    });

    const toggle = async (principal: ControlPrincipal, keyId: string, action: 'disable' | 'enable') => {
      const record = current(keyId);
      // Already there: no write, no event, the same answer.
      if (keyTransition(record, action, clock()).kind !== 'idempotent') {
        await service.mutate(principal, {
          ...audit(family, action, record, ['status']),
          plan: (tx) => (action === 'disable' ? tx.keys.disable(keyId) : tx.keys.enable(keyId)),
        }, mutateOptions());
      }
      return view(current(keyId));
    };
    const disable = app.post(`${readPath}/:keyId/disable`, async (c: Context<Env, `${string}/:keyId/disable`>) =>
      send(c, { ...(await toggle(principalOf(c), c.req.param('keyId'), 'disable')), propagation: { boundMs: options.propagationBoundMs } }));
    const enable = app.post(`${readPath}/:keyId/enable`, async (c: Context<Env, `${string}/:keyId/enable`>) =>
      send(c, await toggle(principalOf(c), c.req.param('keyId'), 'enable')));

    const rotate = app.post(`${readPath}/:keyId/rotate`, async (c: Context<Env, `${string}/:keyId/rotate`>) => {
      const principal = principalOf(c);
      const keyId = c.req.param('keyId');
      const requested = parseKeyRotateBody(await jsonBody(c));
      const grace = requested.grace ?? DEFAULT_ROTATION_GRACE;
      const endPreviousGrace = requested.endPreviousGrace ?? false;
      const before = current(keyId);
      // The key's state answers first: an offer or a tombstone refuses a
      // rotation whoever asks.
      const transition = keyTransition(before, 'rotate', clock());
      if (transition.kind === 'refuse') throw new AccessApiError(transition.code, `cannot rotate a key that is ${keyEffectiveStatus(before, clock()).replace(/_/g, ' ')}`);
      if (!isPersonalAccessToken(before)) assertRevealsToHolder(personalKeyHolder(before), principal, 'rotate');
      const previous = liveSecrets(before).at(-1);
      // Last use is read before the commit, not after: a failed read once the
      // new secret has landed would lose the only copy of its token while the
      // rotation stands.
      const usage = (await lastUse([keyId])).get(keyId) ?? [];
      const { token } = await service.mutate(principal, {
        ...audit(family, 'rotate', before, ['secretGeneration', 'heldBy']),
        plan: (tx) => {
          const staged = tx.keys.get(keyId);
          const now = tx.now;
          const superseded = staged === undefined ? [] : liveSecrets(staged).filter((secret) => secret.notAfter !== null);
          // A superseded secret whose grace has ended is dead already; the
          // sweep would retire it, and the rotation does so first.
          for (const secret of superseded) if (secret.notAfter !== null && secret.notAfter <= now) tx.keys.retireSecret(keyId, secret.generation);
          // One still in grace is someone's working secret: ending it early is
          // an explicit choice, and without it the rotation is refused.
          const inGrace = superseded.filter((secret) => secret.notAfter !== null && secret.notAfter > now);
          if (inGrace.length > 0 && !endPreviousGrace) {
            throw new AccessApiError('rotation_in_progress', 'a previous secret is still in grace; end it (endPreviousGrace: true) to rotate again');
          }
          for (const secret of inGrace) tx.keys.retireSecret(keyId, secret.generation);
          return tx.keys.rotate(keyId, { grace });
        },
      }, mutateOptions());
      const after = current(keyId);
      const superseded = previous === undefined ? undefined : after.secrets.find((secret) => secret.generation === previous.generation);
      return send(c, {
        ...keyView(after, usage, clock()),
        token,
        shownOnce: SHOWN_ONCE,
        rotated: {
          generation: liveSecrets(after).at(-1)?.generation ?? null,
          previousGeneration: previous?.generation ?? null,
          previousNotAfter: superseded?.verifier === null || superseded?.notAfter == null ? null : new Date(superseded.notAfter).toISOString(),
        },
      }, 201);
    });

    app.post(`${base}/:keyId/secrets/:generation/retire`, async (c) => {
      const principal = principalOf(c);
      const keyId = c.req.param('keyId');
      const raw = c.req.param('generation');
      const generation = /^(0|[1-9][0-9]{0,8})$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(generation)) throw invalid('generation', 'generation is a non-negative integer');
      await service.mutate(principal, {
        ...audit(family, 'secret_retire', current(keyId), ['secretGeneration']),
        plan: (tx) => tx.keys.retireSecret(keyId, generation),
      }, mutateOptions());
      return send(c, await view(current(keyId)));
    });

    const revoke = app.post(`${readPath}/:keyId/revoke`, async (c: Context<Env, `${string}/:keyId/revoke`>) => {
      const principal = principalOf(c);
      const keyId = c.req.param('keyId');
      const reason = parseKeyRevokeBody(await jsonBody(c)).reason ?? 'operator';
      const record = current(keyId);
      if (keyTransition(record, 'revoke', clock()).kind !== 'idempotent') {
        await service.mutate(principal, {
          ...audit(family, 'revoke', record),
          // The key's own budget ends in the same commit, so the revocation is
          // the event that ends it, and says so, as the mint that set it does:
          // read from the model the commit plans on, whose budgets it ends.
          changedFields: (model) => keyHasOwnBudget(model.limitsRecords, keyId) ? ['status', 'secretGeneration', 'budgetLimit'] : ['status', 'secretGeneration'],
          plan: (tx) => tx.keys.revoke(keyId, reason as RevokeReason),
        }, mutateOptions());
      }
      return send(c, { ...(await view(current(keyId))), propagation: { boundMs: options.propagationBoundMs } });
    });

    app.delete(`${base}/:keyId`, async (c) => {
      const principal = principalOf(c);
      const keyId = c.req.param('keyId');
      const record = current(keyId);
      assertKeyPurge(record, clock());
      await service.mutate(principal, { ...audit(family, 'purge', record), plan: (tx) => tx.keys.purge(keyId) }, mutateOptions());
      return send(c, { object: family.resource, id: keyId, deleted: true });
    });
    return {
      keyList: { route: list, readQuery: readKeyListQueryWire }, keyDetail: { route: detail }, keyRevoke: { route: revoke, parseBody: parseKeyRevokeBody },
      keyDisable: { route: disable }, keyEnable: { route: enable }, keyRotate: { route: rotate, parseBody: parseKeyRotateBody },
    };
  }

  function parseManagementGrants(body: Record<string, unknown>, key: { readonly owner: KeyOwner }): { readonly grants: readonly GrantStatement[]; readonly preset: string | null } {
    if (body['grants'] !== undefined && body['preset'] !== undefined) throw invalid('grants', 'give grants or a preset, not both');
    const personal = isPersonalAccessToken({ type: 'management', owner: key.owner });
    if (body['grants'] !== undefined) {
      if (body['scope'] !== undefined) throw invalid('scope', 'scope applies to a preset; grants carry their own');
      return { grants: parseGrantStatements(body['grants'], { forKey: true, personal }), preset: null };
    }
    const preset = body['preset'];
    if (typeof preset !== 'string') throw invalid('preset', 'a management key needs grants or a preset');
    // Expanded now and stored explicitly: the name is display only, so a
    // later redefinition of the preset never widens this key.
    return { grants: expandPreset(preset, parseScope(body['scope']), { personal }), preset };
  }

  const inferenceReads = registerFamily(INFERENCE);
  registerFamily(MANAGEMENT);

  // ── Minting ────────────────────────────────────────────────────────────────

  const inferenceCreate = app.post(`/${INFERENCE.path}`, async (c) => {
    const principal = principalOf(c);
    const rawBody = await jsonBody(c);
    const now = clock();
    const body = parseInferenceCreateBody(rawBody, principal, options.catalogue(), now);
    const { name, allowedModels, allowedProviders } = body;
    const secretless = body.secretless ?? false;
    const owner = mintOwner('inference', body, principal);
    const draft: KeyDraft = { type: 'inference', name, owner, allowedModels, allowedProviders: allowedProviders ?? null, ...commonDraftFields(body, now) };
    const keyId = generateKeyId(now);
    // A template's budget commits with the key, so the key's creation is the
    // event that sets it, and says so.
    const setsBudget = templateBudget(draft.extension) !== null;
    const result = await service.mutate(principal, {
      ...audit(INFERENCE, 'create', { keyId, owner }, setsBudget ? ['budgetLimit'] : undefined),
      plan: (tx) => {
        const minted = tx.keys.create(draft, { keyId, secretless });
        const record = tx.keys.get(keyId);
        // Judged again as stored, after `validateKeyWrite` had its say.
        if (!secretless && record !== undefined) assertRevealsToHolder(personalKeyHolder(record), principal, 'mint a secret for');
        return { token: minted.token, adjustments: tx.adjustments };
      },
    }, mutateOptions());
    const shown = keyView(current(keyId), [], clock());
    const adjustments = result.adjustments.length === 0 ? {} : { adjustments: result.adjustments };
    if (result.token === null) return send(c, { ...shown, token: null, ...adjustments }, 201);
    return send(c, { ...shown, token: result.token, shownOnce: SHOWN_ONCE, ...adjustments }, 201);
  });

  app.post(`/${INFERENCE.path}/:keyId/pickup`, async (c) => {
    const principal = principalOf(c);
    const keyId = c.req.param('keyId');
    const record = current(keyId);
    const { token } = await service.mutate(principal, {
      ...audit(INFERENCE, 'pickup', record, ['secretGeneration', 'heldBy']),
      plan: (tx) => tx.keys.issueFirstSecret(keyId),
    }, mutateOptions());
    // An offer has had no secret to use, so its reply needs no read after
    // the commit, where a failure would lose the only copy of the token.
    return send(c, { ...keyView(current(keyId), [], clock()), token, shownOnce: SHOWN_ONCE }, 201);
  });

  app.post(`/${MANAGEMENT.path}`, async (c) => {
    const decision = gateDecision(c);
    const principal = decision.principal;
    const body = await jsonBody(c);
    onlyFields(body, ['name', 'description', 'grants', 'preset', 'scope', 'expiresIn', 'expiresAt', 'owner', 'personal', 'limits', 'tags', 'extension', 'heldByLabel']);
    const now = clock();
    const name = optionalString(body, 'name');
    if (name === undefined) throw invalid('name', 'name is required');
    // The case the gate chose decides whose key this is; the body never names
    // a personal owner, so nobody mints a token that acts as someone else.
    const owner: KeyOwner = decision.caseName === 'personal'
      ? { kind: 'personal', userId: principalUserId(principal), workspaceId: null }
      : mintOwner('management', body, principal);
    const { grants, preset } = parseManagementGrants(body, { owner });
    const draft: KeyDraft = { type: 'management', name, owner, grants, preset, ...commonDraftFields(body, now) };
    const { keyId, token, adjustments } = await mintManagementKey(principal, draft, now);
    return send(c, { ...keyView(current(keyId), [], clock()), token, shownOnce: SHOWN_ONCE, ...(adjustments.length === 0 ? {} : { adjustments }) }, 201);
  });

  async function mintManagementKey(principal: ControlPrincipal, draft: KeyDraft, now: number) {
    const keyId = generateKeyId(now);
    const result = await service.mutate(principal, {
      ...audit(MANAGEMENT, 'create', { keyId, owner: draft.owner }),
      plan: (tx) => {
        const minted = tx.keys.create(draft, { keyId });
        return { token: minted.token, adjustments: tx.adjustments };
      },
    }, mutateOptions());
    return { keyId, token: result.token, adjustments: result.adjustments };
  }

  /**
   * A personal access token for `principal`, minted as the Access tokens
   * drawer mints one: the person's own session, held to every rule a token
   * is. A CLI sign-in's redemption mints through here.
   */
  async function mintPersonalToken(principal: ControlPrincipal, request: { readonly name: string; readonly description: string; readonly grants: readonly GrantStatement[]; readonly expiresAt: number }) {
    const owner: KeyOwner = { kind: 'personal', userId: principalUserId(principal), workspaceId: null };
    const draft: KeyDraft = { type: 'management', name: request.name, owner, grants: request.grants, preset: null, expiresAt: request.expiresAt, description: request.description };
    const { keyId, token } = await mintManagementKey(principal, draft, clock());
    // Minted with its first secret, so the token is there: a secretless
    // offer is an inference key's alone.
    if (token === null) throw new Error(`personal access token ${keyId} was minted without a secret`);
    const expiresAt = current(keyId).expiresAt;
    return { keyId, token, expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString() };
  }

  app.post('/playground-keys', async (c) => {
    const decision = gateDecision(c);
    const principal = decision.principal;
    if (principal.via.method !== 'session') throw new AccessApiError('session_required', 'playground keys are minted from a dashboard session');
    const body = await jsonBody(c);
    onlyFields(body, ['workspaceId', 'allowedModels', 'ttlSeconds']);
    // The workspace the Playground is in: the key calls what it allows and is charged there.
    const workspaceId = body['workspaceId'];
    if (typeof workspaceId !== 'string' || !isEntityId('ws', workspaceId)) throw invalid('workspaceId', 'workspaceId is the workspace the Playground calls models in (ws_…)');
    // Left out, the key names every model this gateway knows (`playgroundModels`,
    // within a key's cap), so a provider connected later is callable without a
    // new key, and the dashboard needs no catalogue read to mint one. It still
    // names them: a playground key is never unrestricted.
    const catalogue = options.catalogue();
    const allowedModels = body['allowedModels'] === undefined ? (catalogue === undefined ? [] : playgroundModels(catalogue)) : stringList(body['allowedModels'], 'allowedModels');
    if (allowedModels.length === 0) {
      throw invalid('allowedModels', body['allowedModels'] === undefined ? 'this gateway has no models to call yet' : 'a playground key names the models it may call');
    }
    assertKnownModels(catalogue, allowedModels, 'allowedModels');
    const ttl = body['ttlSeconds'] ?? PLAYGROUND_MAX_TTL_SECONDS;
    if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 60 || ttl > PLAYGROUND_MAX_TTL_SECONDS) {
      throw invalid('ttlSeconds', `ttlSeconds is an integer from 60 to ${PLAYGROUND_MAX_TTL_SECONDS}`);
    }
    const now = clock();
    const sessionId = principal.via.sessionId;
    // The key never outlives the session's idle deadline as it stands now, so
    // a session that times out, which nothing observes, leaves no live key.
    const idleDeadline = await options.sessionIdleDeadline?.(c);
    const expiresAt = Math.min(now + ttl * 1000, idleDeadline ?? Number.POSITIVE_INFINITY);
    const keyId = generateKeyId(now);
    const owner: KeyOwner = principal.kind === 'user' ? { kind: 'personal', userId: principal.userId, workspaceId } : { kind: 'none', userId: null, workspaceId };
    const token = await service.mutate(principal, {
      ...audit(INFERENCE, 'create', { keyId, owner }),
      plan: (tx) => {
        // At the cap the session's oldest live key makes room, so a reload or
        // another tab, which cannot reuse a key held in a page's memory,
        // never locks the session out of the Playground.
        const live = tx.keys.list({ type: 'inference' })
          .filter((record) => isSessionPlaygroundKey(record, principal, sessionId) && record.status === 'active' && (record.expiresAt === null || record.expiresAt > now))
          .sort((left, right) => left.createdAt - right.createdAt || (left.keyId < right.keyId ? -1 : 1));
        for (const record of live.slice(0, Math.max(0, live.length - PRINCIPAL_CAPS.playgroundKeysPerSession + 1))) {
          tx.keys.retirePlaygroundKey(record.keyId);
        }
        return tx.keys.create({
          type: 'inference',
          name: 'Playground',
          owner,
          expiresAt,
          allowedModels,
          tags: [PLAYGROUND_TAG, playgroundSessionTag(sessionId)],
        }, { keyId }).token;
      },
    }, mutateOptions());
    return send(c, {
      ...keyView(current(keyId), [], clock()),
      token,
      shownOnce: SHOWN_ONCE,
      // Every playground key its creator mints draws on the one daily allowance.
      budget: { limitNanoUsd: PLAYGROUND_BUDGET_NANO_USD, window: PLAYGROUND_WINDOW, chargedTo: principalUserId(principal) },
    }, 201);
  });

  return {
    app,
    resources: { inference_key: keyExtractor('inference'), inference_key_offer: offerExtractor, management_key: keyExtractor('management'), key_body: createResource } satisfies GateResourceResolvers<'inference_key' | 'inference_key_offer' | 'management_key' | 'key_body'>,
    mintPersonalToken,
    httpRoutes: { me: { route: me }, meRevoke: { route: meRevoke }, catalogueModels: { route: catalogueModels }, features: { route: featureDiscovery }, release: { route: releaseRead }, ...inferenceReads, inferenceCreate: { route: inferenceCreate, parseBody: parseInferenceCreateBody } },
  };
}
