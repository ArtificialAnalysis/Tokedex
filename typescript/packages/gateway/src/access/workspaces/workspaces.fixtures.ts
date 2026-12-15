// The workspaces model over the assembled standalone root, as its suites
// drive it: the canonical cast written into the store before boot (Northwind's
// people, or nobody for a fresh freelancer install), sessions through the
// real session manager, a price override so every call costs a known amount,
// and small helpers for the control API and `/v1`.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AccessStore } from '@tokedex/ports';
import {
  MASTER_AUTH,
  T0,
  assignmentEntity,
  accessHarness,
  accessModels,
  signIn,
  userEntity,
  type AccessHarness,
} from '../control-plane.fixtures.js';
import { limitsModel, type LimitsModel } from '../../limits/limits.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from '../../compiled/installed-authority.js';
import { defaultTestAuthority } from '../../compiled/installed-authority.fixtures.js';

export type Body = Record<string, unknown>;

/** Northwind: the canonical cast, as ids fixed for every run. */
export const PRIYA = 'usr_01J9ZX0000000000000000PR1A' as const;
export const TARIQ = 'usr_01J9ZX0000000000000000TAR1' as const;
export const ERIN = 'usr_01J9ZX0000000000000000ER1N' as const;
export const GRACE = 'usr_01J9ZX0000000000000000GRAC' as const;
export const DAN = 'usr_01J9ZX0000000000000000DAN1' as const;
export const FRANK = 'usr_01J9ZX0000000000000000FRNK' as const;
export const BOB = 'usr_01J9ZX0000000000000000B0B1' as const;

/** What a key may call on `installed`, and the provider and upstream model a price override names for it. */
export function servedModel(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): LimitsModel {
  return limitsModel(installed);
}

/** A model the gateway serves but no ceiling here lists, for the refusals. */
export function otherModel(): string {
  return accessModels().otherModel;
}

/** At a dollar a token, an upstream answer (one token in, one out) costs $2. */
export const CALL_NANO_USD = 2_000_000_000;

export async function seedNorthwind(store: AccessStore): Promise<void> {
  const people: readonly [`usr_${string}`, string, string | null][] = [
    [PRIYA, 'Priya', 'owner'],
    [BOB, 'Bob', 'admin'],
    [ERIN, 'Erin', 'viewer'],
    [TARIQ, 'Tariq', 'member'],
    [GRACE, 'Grace', 'member'],
    [DAN, 'Dan', 'member'],
    [FRANK, 'Frank', null],
  ];
  const ops = people.flatMap(([id, name, role], index) => [
    { op: 'put_entity' as const, entity: userEntity(id, name), expectedRevision: null },
    ...(role === null ? [] : [{ op: 'put_entity' as const, entity: assignmentEntity(`rol_01J9ZX00000000000000000N${String(index).padStart(2, '0')}`, id, role), expectedRevision: null }]),
  ]);
  await store.commit(randomUUID(), ops);
}

export async function workspacesHarness(options: { readonly fresh?: boolean; readonly record?: boolean; readonly shared?: boolean; readonly planeEnv?: Readonly<Record<string, string>>; readonly oidcFetch?: (url: string, init: RequestInit) => Promise<Response>; readonly customModels?: readonly Body[]; readonly installed?: InstalledCompiledGatewayAuthority; readonly providerEnv?: Readonly<Record<string, string>> } = {}): Promise<AccessHarness> {
  return accessHarness({
    ...(options.installed === undefined ? {} : { installed: options.installed }),
    ...(options.providerEnv === undefined ? {} : { providerEnv: options.providerEnv }),
    recordUsage: true,
    ...(options.customModels === undefined ? {} : { customModels: options.customModels }),
    ...(options.shared === undefined ? {} : { shared: options.shared }),
    ...(options.oidcFetch === undefined ? {} : { oidcFetch: options.oidcFetch }),
    ...(options.record === undefined ? {} : { record: options.record }),
    ...(options.planeEnv === undefined ? {} : { planeEnv: options.planeEnv }),
    ...(options.fresh === true ? { fresh: true } : { seed: seedNorthwind }),
  });
}

export async function json(response: Response): Promise<Body> {
  return (await response.json()) as Body;
}

/** A reply that must have succeeded, read as JSON. */
export async function ok(response: Response, status: number | readonly number[] = [200, 201]): Promise<Body> {
  const text = await response.text();
  const wanted = typeof status === 'number' ? [status] : status;
  assert.ok(wanted.includes(response.status), `${response.status} ${text}`);
  return (text === '' ? {} : JSON.parse(text)) as Body;
}

/** A refusal's status and code. */
export async function refusal(response: Response): Promise<{ readonly status: number; readonly code: string; readonly body: Body }> {
  const body = await json(response);
  return { status: response.status, code: String((body['error'] as Body | undefined)?.['code']), body };
}

export interface Api {
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
  put(path: string, body?: unknown): Promise<Response>;
  patch(path: string, body?: unknown): Promise<Response>;
  delete(path: string): Promise<Response>;
}

/** Control-plane calls with fixed headers: a signed-in page, or a bearer. */
export function api(harness: AccessHarness, headers: Record<string, string>): Api {
  const call = (method: string) => (path: string, body?: unknown) =>
    harness.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { get: (path) => call('GET')(path), post: call('POST'), put: call('PUT'), patch: call('PATCH'), delete: (path) => call('DELETE')(path) };
}

export async function as(harness: AccessHarness, userId: `usr_${string}` | null): Promise<Api> {
  return api(harness, await signIn(harness, userId));
}

export function master(harness: AccessHarness): Api {
  return api(harness, { ...MASTER_AUTH });
}

export async function priceEveryCall(harness: AccessHarness): Promise<void> {
  const { provider, upstream } = servedModel(harness.installed);
  await ok(await master(harness).post('/control/v1/pricing/overrides', { provider, model: upstream, price: { input: '1000000', output: '1000000' } }));
}

export async function infer(harness: AccessHarness, token: string, model: string): Promise<{ readonly status: number; readonly body: Body }> {
  const response = await harness.request('/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await response.text();
  return { status: response.status, body: (text.startsWith('{') ? JSON.parse(text) : {}) as Body };
}

/** Review a change, then apply it with the review's digest. */
export async function reviewThenApply(call: (query: string, extra: Body) => Promise<Response>): Promise<{ readonly review: Body; readonly applied: Body }> {
  const preview = await ok(await call('?dryRun=true', {}));
  const review = preview['review'] as Body;
  const applied = await ok(await call('', { acknowledge: review['digest'] }));
  return { review, applied };
}

export const DAY_MS = 86_400_000;

export { T0 };

export interface Northwind {
  readonly search: string;
  readonly support: string;
  readonly sandbox: string;
  readonly priya: Api;
}

/**
 * Northwind's workspaces, made through the API as Priya: Search and Support
 * (teams) and a Sandbox, with Tariq running Support, Dan
 * developing in Search, and Grace developing in both.
 */
export async function setUpNorthwind(harness: AccessHarness): Promise<Northwind> {
  const priya = await as(harness, PRIYA);
  const created = async (body: Body) => String((await ok(await priya.post('/control/v1/workspaces', body), 201))['id']);
  const search = await created({ name: 'Search', purpose: 'team' });
  const support = await created({ name: 'Support', purpose: 'team' });
  const sandbox = await created({ name: 'Sandbox', purpose: 'sandbox' });
  const roles = async (userId: string, assignments: readonly Body[]) => ok(await priya.put(`/control/v1/users/${userId}/role-assignments`, { assignments: [{ role: 'member' }, ...assignments] }));
  await roles(TARIQ, [{ role: 'workspace_admin', scope: { workspaceId: support } }]);
  await roles(DAN, [{ role: 'workspace_developer', scope: { workspaceId: search } }]);
  await roles(GRACE, [{ role: 'workspace_developer', scope: { workspaceId: search } }, { role: 'workspace_developer', scope: { workspaceId: support } }]);
  return { search, support, sandbox, priya };
}

/** Mint an inference key and hand back its id and token. */
export async function mint(caller: Api, body: Body): Promise<{ readonly id: string; readonly token: string; readonly body: Body }> {
  const minted = await ok(await caller.post('/control/v1/inference-keys', { allowedModels: null, ...body }), 201);
  return { id: String(minted['id']), token: String(minted['token']), body: minted };
}
