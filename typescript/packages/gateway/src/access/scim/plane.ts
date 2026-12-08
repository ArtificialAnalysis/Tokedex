// The SCIM plane, `/scim/v2/<providerId>`: where an identity provider pushes
// its people. It is a plane of its own, beside `/control` and `/auth`, with
// its own gate, because its caller is neither a person nor a management key:
// a provider, holding the bearer token the providers file names for it.
//
// The gate, registered on the root before any mount:
//   - accepts only that provider's token (the current or the next one during a
//     rotation), compared in constant time against digests; anything else, a
//     master or management key included, is 401, and a run of wrong tokens
//     from one address spends its auth-limiter window, which then refuses it before any compare;
//   - bounds the body at 1 MiB;
//   - reads the access store before any read or write, so a replica that cannot
//     reach it answers 503 and the provider retries, rather than acting on, or
//     answering from, a stale copy.
//
// One request is one access mutation, journaled as the provider
// (`identity_provider`, reason `scim_sync`); a retry that changes nothing
// writes nothing.

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { ControlChangedField } from '@tokedex/gateway-dashboard/control-events';
import { AccessApiError, isEntityId } from '../contract/index.js';
import { readBoundedBody } from '../../bounded-body.js';
import type { AccessService, FoundationAccessTx } from '../service.js';
import type { AuthLimiter } from '../identity/auth-limiter.js';
import { scimTokenDigest, type OidcProvider } from '../identity/oidc/config.js';
import { CONTROL_MAX_BODY_BYTES } from '../control-gate.js';
import { SCIM_PREFIX } from '../../control-plane/assemble.js';
import {
  badRequest,
  listResponse,
  parseFilter,
  parseGroupResource,
  parsePatch,
  parseUserResource,
  parseWindow,
  SCHEMA_LIST,
  SCIM_CONTENT_TYPE,
  SCIM_MAX_RESULTS,
  ScimError,
} from './protocol.js';
import { SCIM_KINDS, SCIM_NAMESPACE, type ScimGroupRecord, type ScimUserRecord } from './records.js';
import { scimGroupMembers, scimGroupsIn, scimRecordsIn } from './scim-tx.js';
import { bindingWorkspaces, groupResource, keptOwnerWarning, newScimGroupId, planGroupCreate, planGroupDelete, planGroupPatch, planGroupReplace, type GroupPush } from './groups.js';
import { newScimUserId, planCreate, planDelete, planPatch, planReplace, scimErrorFrom, userResource, type ScimProvider } from './users.js';

/** Every route the plane serves, under `/scim`; the coverage test holds the app to exactly these. */
export const SCIM_ROUTES = [
  { method: 'GET', path: '/v2/:providerId/ServiceProviderConfig' },
  { method: 'GET', path: '/v2/:providerId/ResourceTypes' },
  { method: 'GET', path: '/v2/:providerId/Schemas' },
  { method: 'GET', path: '/v2/:providerId/Users' },
  { method: 'POST', path: '/v2/:providerId/Users' },
  { method: 'GET', path: '/v2/:providerId/Users/:id' },
  { method: 'PUT', path: '/v2/:providerId/Users/:id' },
  { method: 'PATCH', path: '/v2/:providerId/Users/:id' },
  { method: 'DELETE', path: '/v2/:providerId/Users/:id' },
  { method: 'GET', path: '/v2/:providerId/Groups' },
  { method: 'POST', path: '/v2/:providerId/Groups' },
  { method: 'GET', path: '/v2/:providerId/Groups/:id' },
  { method: 'PUT', path: '/v2/:providerId/Groups/:id' },
  { method: 'PATCH', path: '/v2/:providerId/Groups/:id' },
  { method: 'DELETE', path: '/v2/:providerId/Groups/:id' },
] as const;

const LIMITED_ROUTE = '/scim/v2/:providerId';

export interface ScimPlaneOptions {
  readonly service: AccessService;
  readonly providers: readonly OidcProvider[];
  readonly limiter: AuthLimiter;
  /** The origin resource locations are built on. */
  origin(c: Context): string;
  /** Read the store now; throws when it cannot, so the request is answered 503. */
  fresh(): Promise<void>;
  readonly warn: (message: string) => void;
}

export interface ScimPlane {
  /** Mounted at `/scim`. */
  readonly app: Hono;
  /** Registered on the root for `/scim/*`, before any mount. */
  readonly gate: MiddlewareHandler;
}

type ScimEnv = { Variables: { scimProvider: ScimProvider } };

function scimJson(c: Context, body: unknown, status: 200 | 201 = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': SCIM_CONTENT_TYPE, 'cache-control': 'no-store', ...headers } });
}

function scimRefusal(error: ScimError, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(error.body()), { status: error.status, headers: { 'content-type': SCIM_CONTENT_TYPE, 'cache-control': 'no-store', ...headers } });
}

function bearerOf(c: Context): string | undefined {
  const header = c.req.header('authorization');
  const match = header === undefined ? null : /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}

function tokenAccepted(provider: ScimProvider, token: string): boolean {
  const presented = scimTokenDigest(token);
  let accepted = false;
  // Every digest is compared, so the time taken says nothing about which one matched.
  for (const digest of provider.scim.tokenDigests) accepted = timingSafeEqual(presented, digest) || accepted;
  return accepted;
}

const SERVICE_PROVIDER_CONFIG = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
  patch: { supported: true },
  bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
  filter: { supported: true, maxResults: SCIM_MAX_RESULTS },
  changePassword: { supported: false },
  sort: { supported: false },
  etag: { supported: false },
  authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'The token the gateway\'s providers file names for this provider (scim.tokenEnv).' }],
};

const USER_RESOURCE_TYPE = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
  id: 'User',
  name: 'User',
  endpoint: '/Users',
  schema: 'urn:ietf:params:scim:schemas:core:2.0:User',
};

const GROUP_RESOURCE_TYPE = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
  id: 'Group',
  name: 'Group',
  endpoint: '/Groups',
  schema: 'urn:ietf:params:scim:schemas:core:2.0:Group',
};

function attribute(name: string, type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, type, multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: 'none', ...extra };
}

const USER_SCHEMA = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
  id: 'urn:ietf:params:scim:schemas:core:2.0:User',
  name: 'User',
  attributes: [
    attribute('userName', 'string', { required: true, uniqueness: 'server' }),
    attribute('externalId', 'string', { required: true, caseExact: true, mutability: 'immutable', uniqueness: 'server' }),
    attribute('name', 'complex', { subAttributes: [attribute('givenName', 'string'), attribute('familyName', 'string')] }),
    attribute('displayName', 'string'),
    attribute('emails', 'complex', { multiValued: true, subAttributes: [attribute('value', 'string'), attribute('type', 'string'), attribute('primary', 'boolean')] }),
    attribute('active', 'boolean'),
  ],
};

const GROUP_SCHEMA = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
  id: 'urn:ietf:params:scim:schemas:core:2.0:Group',
  name: 'Group',
  attributes: [
    attribute('displayName', 'string', { required: true, uniqueness: 'server' }),
    attribute('externalId', 'string', { caseExact: true, uniqueness: 'server' }),
    attribute('members', 'complex', { multiValued: true, subAttributes: [attribute('value', 'string', { mutability: 'immutable' }), attribute('display', 'string', { mutability: 'readOnly' })] }),
  ],
};

function scimProviders(providers: readonly OidcProvider[]): ReadonlyMap<string, ScimProvider> {
  const out = new Map<string, ScimProvider>();
  for (const provider of providers) if (provider.scim !== null) out.set(provider.id, provider as ScimProvider);
  return out;
}

export function createScimPlane(options: ScimPlaneOptions): ScimPlane {
  const { service, limiter, warn } = options;
  const providers = scimProviders(options.providers);

  const gate: MiddlewareHandler = async (c, next) => {
    const segments = new URL(c.req.url).pathname.split('/');
    const provider = segments[2] === 'v2' ? providers.get(segments[3] ?? '') : undefined;
    const token = bearerOf(c);
    // A client whose wrong tokens spent its window is refused before any compare, so it learns nothing more.
    const held = limiter.blocked(c, LIMITED_ROUTE);
    if (!held.allowed) return scimRefusal(new ScimError(429, null, 'too many refused requests; retry later'), { 'retry-after': String(held.retryAfterSeconds) });
    // An unknown provider is refused as a wrong token is, after the same hash, so the plane says nothing about which ids exist.
    const accepted = token !== undefined && (provider === undefined ? (scimTokenDigest(token), false) : tokenAccepted(provider, token));
    if (provider === undefined || !accepted) {
      limiter.admit(c, LIMITED_ROUTE);
      return scimRefusal(new ScimError(401, null, 'unauthorized'), { 'www-authenticate': 'Bearer realm="scim"' });
    }
    const length = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(length) && length > CONTROL_MAX_BODY_BYTES) return scimRefusal(new ScimError(413, null, `a request body is at most ${CONTROL_MAX_BODY_BYTES} bytes`));
    try {
      await options.fresh();
    } catch {
      // A stable code, never the error's text, which could carry what a store said.
      warn(`[tokedex] SCIM ${provider.id} ${c.req.method} refused: 503 access_store_unavailable`);
      return scimRefusal(new ScimError(503, null, 'the gateway cannot read its store now; retry'), { 'retry-after': '5' });
    }
    (c as Context<ScimEnv>).set('scimProvider', provider);
    await next();
    return undefined;
  };

  const app = new Hono<ScimEnv>();

  async function body(c: Context): Promise<unknown> {
    const type = c.req.header('content-type') ?? '';
    if (!/^application\/(scim\+)?json\b/i.test(type)) throw badRequest('invalidSyntax', `send ${SCIM_CONTENT_TYPE}`);
    // Read no further than the cap, whether or not the request declares its length.
    const bytes = await readBoundedBody(c.req.raw, CONTROL_MAX_BODY_BYTES);
    if (bytes === undefined) throw new ScimError(413, null, `a request body is at most ${CONTROL_MAX_BODY_BYTES} bytes`);
    try {
      return JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
    } catch {
      throw badRequest('invalidSyntax', 'the body is not JSON');
    }
  }

  function handle(action: string, run: (c: Context<ScimEnv>, provider: ScimProvider) => Promise<Response> | Response) {
    return async (c: Context<ScimEnv>): Promise<Response> => {
      const provider = c.get('scimProvider');
      try {
        return await run(c, provider);
      } catch (error) {
        const refusal = error instanceof ScimError ? error : error instanceof AccessApiError ? scimErrorFrom(error) : undefined;
        if (refusal === undefined) {
          warn(`[tokedex] SCIM ${provider.id} ${action} failed: 503 internal_error`);
          return scimRefusal(new ScimError(503, null, 'the gateway could not complete this request; retry'));
        }
        if (refusal.status >= 500 || refusal.status === 409) warn(`[tokedex] SCIM ${provider.id} ${action} refused: ${refusal.status} ${refusal.scimType ?? (refusal.status >= 500 ? 'unavailable' : refusal.message.split(':')[0])}`);
        return scimRefusal(refusal);
      }
    };
  }

  /** A Groups route: only at a provider whose groups decide roles (`scim.groups`); anywhere else it is not there. */
  function groupRoute(action: string, run: (c: Context<ScimEnv>, provider: ScimProvider) => Promise<Response> | Response) {
    return handle(action, (c, provider) => {
      if (provider.scim.groups === null) throw new ScimError(404, null, 'this provider takes no groups');
      return run(c, provider);
    });
  }

  function base(c: Context, provider: ScimProvider): string {
    return `${options.origin(c)}${SCIM_PREFIX}/v2/${provider.id}`;
  }

  function entityOf(id: string) {
    return service.model().entities.get(`${SCIM_NAMESPACE}/${SCIM_KINDS.user}/${id}`);
  }

  function render(c: Context, provider: ScimProvider, record: ScimUserRecord): Record<string, unknown> {
    return userResource(record, entityOf(record.id), `${base(c, provider)}/Users/${record.id}`);
  }

  function liveRecords(provider: ScimProvider): readonly ScimUserRecord[] {
    return scimRecordsIn(service.model().entities, provider.id).filter((record) => record.state === 'live' && record.issuer === provider.issuer);
  }

  type PushAction = 'scim_user.create' | 'scim_user.update' | 'scim_user.delete' | 'scim_group.create' | 'scim_group.update' | 'scim_group.delete';

  function push<R>(provider: ScimProvider, action: PushAction, id: string, changedFields: readonly ControlChangedField[], plan: (tx: FoundationAccessTx) => R): Promise<R> {
    return service.mutate({ kind: 'system' }, {
      action,
      resource: { type: action.startsWith('scim_group.') ? 'scim_group' : 'scim_user', id },
      changedFields,
      reasonCode: 'scim_sync',
      plan,
    }, {
      auditActor: { kind: 'identity_provider', publicId: provider.id, authMethod: 'bearer' },
      requestId: randomUUID(),
      skipIfUnchanged: true,
    });
  }

  app.get('/v2/:providerId/ServiceProviderConfig', handle('read', (c, provider) => scimJson(c, { ...SERVICE_PROVIDER_CONFIG, meta: { resourceType: 'ServiceProviderConfig', location: `${base(c, provider)}/ServiceProviderConfig` } })));
  app.get('/v2/:providerId/ResourceTypes', handle('read', (c, provider) => {
    const types = provider.scim.groups === null ? [USER_RESOURCE_TYPE] : [USER_RESOURCE_TYPE, GROUP_RESOURCE_TYPE];
    return scimJson(c, {
      schemas: [SCHEMA_LIST],
      totalResults: types.length,
      startIndex: 1,
      itemsPerPage: types.length,
      Resources: types.map((type) => ({ ...type, meta: { resourceType: 'ResourceType', location: `${base(c, provider)}/ResourceTypes/${type.id}` } })),
    });
  }));
  app.get('/v2/:providerId/Schemas', handle('read', (c, provider) => {
    const schemas = provider.scim.groups === null ? [USER_SCHEMA] : [USER_SCHEMA, GROUP_SCHEMA];
    return scimJson(c, { schemas: [SCHEMA_LIST], totalResults: schemas.length, startIndex: 1, itemsPerPage: schemas.length, Resources: schemas });
  }));

  app.get('/v2/:providerId/Users', handle('read', (c, provider) => {
    const query = new URL(c.req.url).searchParams;
    const rawFilter = query.get('filter');
    const filter = rawFilter === null || rawFilter.trim() === '' ? [] : parseFilter(rawFilter, ['userName', 'externalId']);
    const matched = liveRecords(provider).filter((record) => filter.every((clause) => (clause.attribute === 'userName'
      ? record.userName.toLowerCase() === clause.value.toLowerCase()
      : record.externalId === clause.value)));
    return scimJson(c, listResponse(matched, parseWindow(query), (record) => render(c, provider, record)));
  }));

  app.post('/v2/:providerId/Users', handle('create', async (c, provider) => {
    const input = parseUserResource(await body(c));
    const id = newScimUserId(Date.now());
    const record = await push(provider, 'scim_user.create', id, ['provisioning', 'status', 'displayName'], (tx) => planCreate(tx, provider, input, id));
    const location = `${base(c, provider)}/Users/${record.id}`;
    return scimJson(c, render(c, provider, record), 201, { location });
  }));

  /**
   * A resource id from the path: one of the gateway's `scu_` ids, or 404 before
   * anything is journaled, so a connector that puts something else there (an
   * address, a token) never has it written to the audit log.
   */
  function resourceId(c: Context): string {
    const id = c.req.param('id') ?? '';
    if (!isEntityId('scu', id)) throw new ScimError(404, null, 'no such user');
    return id;
  }

  app.get('/v2/:providerId/Users/:id', handle('read', (c, provider) => {
    const id = resourceId(c);
    const record = liveRecords(provider).find((candidate) => candidate.id === id);
    if (record === undefined) throw new ScimError(404, null, 'no such user');
    return scimJson(c, render(c, provider, record));
  }));

  app.put('/v2/:providerId/Users/:id', handle('replace', async (c, provider) => {
    const id = resourceId(c);
    const input = parseUserResource(await body(c));
    const record = await push(provider, 'scim_user.update', id, ['provisioning', 'status', 'displayName'], (tx) => planReplace(tx, provider, id, input));
    return scimJson(c, render(c, provider, record));
  }));

  app.patch('/v2/:providerId/Users/:id', handle('patch', async (c, provider) => {
    const id = resourceId(c);
    const operations = parsePatch(await body(c));
    const record = await push(provider, 'scim_user.update', id, ['provisioning', 'status', 'displayName'], (tx) => planPatch(tx, provider, id, operations));
    return scimJson(c, render(c, provider, record));
  }));

  app.delete('/v2/:providerId/Users/:id', handle('delete', async (c, provider) => {
    const id = resourceId(c);
    await push(provider, 'scim_user.delete', id, ['provisioning', 'status'], (tx) => planDelete(tx, provider, id));
    return new Response(null, { status: 204 });
  }));

  function groupEntityOf(id: string) {
    return service.model().entities.get(`${SCIM_NAMESPACE}/${SCIM_KINDS.group}/${id}`);
  }

  /** A group as the provider reads it; `members` left out when it asked (`excludedAttributes=members`), as Entra does. */
  function renderGroup(c: Context, provider: ScimProvider, group: ScimGroupRecord): Record<string, unknown> {
    const excluded = (new URL(c.req.url).searchParams.get('excludedAttributes') ?? '').split(',').some((name) => name.trim().toLowerCase() === 'members');
    return groupResource(group, excluded ? null : scimGroupMembers(service.model().entities, group.id), groupEntityOf(group.id), `${base(c, provider)}/Groups/${group.id}`);
  }

  function groupId(c: Context): string {
    const id = c.req.param('id') ?? '';
    if (!isEntityId('scg', id)) throw new ScimError(404, null, 'no such group');
    return id;
  }

  // Roles and budgets follow a membership in the same commit, so a push names every field it can move.
  const GROUP_FIELDS: readonly ControlChangedField[] = ['provisioning', 'roleAssignments', 'budgetLimit'];

  app.get('/v2/:providerId/Groups', groupRoute('read', (c, provider) => {
    const query = new URL(c.req.url).searchParams;
    const rawFilter = query.get('filter');
    const filter = rawFilter === null || rawFilter.trim() === '' ? [] : parseFilter(rawFilter, ['displayName', 'externalId']);
    const matched = scimGroupsIn(service.model().entities, provider.id, provider.issuer).filter((group) => filter.every((clause) => (clause.attribute === 'displayName'
      ? group.displayName.toLowerCase() === clause.value.toLowerCase()
      : group.externalId === clause.value)));
    return scimJson(c, listResponse(matched, parseWindow(query), (group) => renderGroup(c, provider, group)));
  }));

  function reportKept(provider: ScimProvider, pushed: GroupPush): GroupPush {
    for (const userId of pushed.kept) warn(keptOwnerWarning(provider, userId));
    if (pushed.unbound !== undefined) warn(pushed.unbound);
    return pushed;
  }

  app.post('/v2/:providerId/Groups', groupRoute('create group', async (c, provider) => {
    const input = parseGroupResource(await body(c));
    const id = newScimGroupId(Date.now());
    const { group } = reportKept(provider, await push(provider, 'scim_group.create', id, GROUP_FIELDS, (tx) => planGroupCreate(tx, provider, input, id, bindingWorkspaces(tx))));
    return scimJson(c, renderGroup(c, provider, group), 201, { location: `${base(c, provider)}/Groups/${group.id}` });
  }));

  app.get('/v2/:providerId/Groups/:id', groupRoute('read', (c, provider) => {
    const id = groupId(c);
    const group = scimGroupsIn(service.model().entities, provider.id, provider.issuer).find((candidate) => candidate.id === id);
    if (group === undefined) throw new ScimError(404, null, 'no such group');
    return scimJson(c, renderGroup(c, provider, group));
  }));

  app.put('/v2/:providerId/Groups/:id', groupRoute('replace group', async (c, provider) => {
    const id = groupId(c);
    const input = parseGroupResource(await body(c));
    const { group } = reportKept(provider, await push(provider, 'scim_group.update', id, GROUP_FIELDS, (tx) => planGroupReplace(tx, provider, id, input, bindingWorkspaces(tx))));
    return scimJson(c, renderGroup(c, provider, group));
  }));

  // 204, as Entra expects of a group PATCH; Okta accepts it too.
  app.patch('/v2/:providerId/Groups/:id', groupRoute('patch group', async (c, provider) => {
    const id = groupId(c);
    const operations = parsePatch(await body(c));
    reportKept(provider, await push(provider, 'scim_group.update', id, GROUP_FIELDS, (tx) => planGroupPatch(tx, provider, id, operations, bindingWorkspaces(tx))));
    return new Response(null, { status: 204 });
  }));

  app.delete('/v2/:providerId/Groups/:id', groupRoute('delete group', async (c, provider) => {
    const id = groupId(c);
    reportKept(provider, await push(provider, 'scim_group.delete', id, GROUP_FIELDS, (tx) => planGroupDelete(tx, provider, id, bindingWorkspaces(tx))));
    return new Response(null, { status: 204 });
  }));

  // Anything else under a provider's base is SCIM's 404, never the dashboard's page.
  app.all('*', (c) => {
    void c;
    return scimRefusal(new ScimError(404, null, 'no such resource'));
  });

  return { app: app as unknown as Hono, gate };
}
