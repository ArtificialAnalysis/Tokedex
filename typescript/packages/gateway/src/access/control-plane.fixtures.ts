// A standalone root assembled in process, as the standalone runtime wires
// it: the access runtime over the workspaces model, the single gate on the
// root, the control plane with the foundation routes, the `/auth/v1` plane
// with its own gate, the observability read plane, the dashboard and the leak
// report, over the compiled gateway. The clock is the test's (the ephemeral
// store's too), a file journal records every change, and `signIn` issues a
// real cookie session through the session manager, as a sign-in route would.
// Requests go to `http://gateway.test`, which the harness names as its public
// URL, unless a test sends one to another origin (an https public URL its
// plane is composed under, or a loopback name), and a signed-in page's
// headers name the origin it is served from. A call the gateway sends
// upstream is answered in process (an OpenAI chat completion, or a Gemini
// response for a Google call). With `record`, the gateway's observability
// recorder writes what it serves into the same store the read plane serves,
// as the runtime's embedded store does. `accessReplica` boots a second root
// over the same access store, as a replica sharing one database: neither
// polls on a timer, so a replica reads another's commits when a write catches
// it up or a test refreshes it, and `holdNextCommit` holds one replica's
// planned commit still while another commits.

import { randomUUID } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { createInMemoryAccessStore, createInMemoryObservabilityStore, type AccessStore, type ObservabilityWriteStore, type SpendAlertStore, type SpendStore, type StoredEntity } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { qualifiedOperatorFixtureState } from '../compiled/operator/qualification.fixtures.js';
import type { CompiledGroupManager } from '../compiled/group-authoring.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { type InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { servesOwnId } from '../compiled/served-groups.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import {
  AUTH_PREFIX,
  DEFAULT_CONTROL_PREFIX,
  DEFAULT_OBSERVABILITY_PREFIX,
  assembleGatedRoot,
  assembleStandaloneApp,
  standaloneGates,
  SCIM_PREFIX,
  type StandaloneMount,
} from '../control-plane/assemble.js';
import type { ControllerCatalogue, GatewayController } from '../control-plane/controller.js';
import { createTestCompiledController } from '../control-plane/controller-hosts.fixtures.js';
import { createAdminCustomModelManager } from '../compiled/admin-custom-models.js';
import { reviewedCredentialNamesOf } from '../compiled/from-store.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { setSealedKey } from '../control-plane/operations.js';
import { createMutationCoordinator, type MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import { createDashboardApp, type DashboardAssets } from '../dashboard/serve.js';
import { createDisabledObservabilityReadApp, createObservabilityReadApp } from '../observability/read-api/router.js';
import { loadDashboardAssets } from '../runtime/dashboard.js';
import { testEnv } from '../test-env.fixtures.js';
import { workspacesComposition } from './access.fixtures.js';
import { DEFAULT_WORKSPACE_ID, serializeWorkspace, defaultWorkspace, type WorkspaceRecord } from './workspaces/model.js';
import type { EntityId, GrantStatement, KeyOwner, RoleAssignment, UserRecord } from './contract/index.js';
import { createAccessControlPlane, type AccessControlPlane, type AccessControlPlaneOptions } from './control-plane.js';
import type { SpendAlertsOptions } from './alerts/plane.js';
import type { GateEvent } from './control-gate.js';
import { createEmbeddedStoreDrain } from '../observability/store/drain.js';
import { createObservabilityRecorder, type GatewayObservability } from '../observability/observability-recorder.js';
import type { ObservabilityReadAccess } from '../observability/read-api/router.js';
import { SESSION_KIND, SESSION_NAMESPACE, type IssuedSession, type SessionMethod, type SessionSubject } from './identity/sessions.js';
import { bootAccessAuthority, startAccessRuntime, type AccessRuntime } from './runtime.js';
import type { LimitsGate } from '../limits/port.js';
import type { DeploymentPriceInputs } from '../pricing/pricer.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

export const ENV = testEnv({ OPENAI_API_KEY: 'sk-test', GEMINI_API_KEY: 'gemini-test' });
export const MASTER_TOKEN = 'gate-master';
export const MASTER_VERIFIER = computeMasterKeyVerifier(MASTER_TOKEN, ENV);
export const MASTER_AUTH = { authorization: `Bearer ${MASTER_TOKEN}` } as const;
export const T0 = Date.UTC(2026, 8, 29, 12);
const selectedModels = new WeakMap<InstalledCompiledGatewayAuthority, { readonly model: string; readonly otherModel: string }>();

/**
 * Two models the harness's upstream answers on every client dialect: each is addressed by its own id, and every
 * deployment of its Groups speaks Google's wire. Chosen by trait from `installed`, so any catalogue serves.
 */
export function accessModels(installed: InstalledCompiledGatewayAuthority = defaultTestAuthority()): { readonly model: string; readonly otherModel: string } {
  const cached = selectedModels.get(installed);
  if (cached !== undefined) return cached;
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const clientDialects = new Set(compiled.deploymentGroups.map((group) => group.clientDialectId));
  const dialectsByModel = new Map<string, Set<string>>();
  const disqualified = new Set<string>();
  for (const group of compiled.deploymentGroups) {
    if (!servesOwnId(group)) continue;
    const googleWire = group.deploymentIds.every((id) => deployments.get(id)?.operations.every((operation) => operation.providerDialectId === 'google.generate-content') === true);
    if (!googleWire) { disqualified.add(group.publicModelId); continue; }
    dialectsByModel.set(group.publicModelId, (dialectsByModel.get(group.publicModelId) ?? new Set()).add(group.clientDialectId));
  }
  const matches = [...dialectsByModel].filter(([model, dialects]) => !disqualified.has(model) && dialects.size === clientDialects.size).map(([model]) => model).sort();
  if (matches.length < 2) throw new Error(`the catalogue serves ${matches.length} Google-wire models on every client dialect by their own id; the access harness needs two`);
  const selected = { model: matches[0]!, otherModel: matches[1]! };
  selectedModels.set(installed, selected);
  return selected;
}

/** The origin every harness request goes to, and the public URL the harness names. */
export const ORIGIN = 'http://gateway.test';
/** The suite's password pepper, so no test reads or writes a pepper file. */
export const TEST_PASSWORD_PEPPER = 'b'.repeat(64);
/**
 * What the plane is composed under: the fixture env, the public URL, the
 * pepper, and the opt-in that lets the harness's plain-http public URL carry
 * passwords (a test of that refusal composes without it).
 */
export const PLANE_ENV = { ...ENV, TOKEDEX_PUBLIC_URL: ORIGIN, TOKEDEX_PASSWORD_PEPPER: TEST_PASSWORD_PEPPER, TOKEDEX_ALLOW_HTTP_SIGN_IN: '1' };
/** Scrypt at a cost a test can afford; the floor refuses it anywhere else. */
export const TEST_SCRYPT = { ln: 4, r: 8, p: 1 } as const;

export const ADMIN_USER: `usr_${string}` = 'usr_01J9ZX0000000000000000ADM1';
export const MEMBER_USER: `usr_${string}` = 'usr_01J9ZX0000000000000000MEM1';
export const OTHER_MEMBER: `usr_${string}` = 'usr_01J9ZX0000000000000000MEM2';
export { DEFAULT_WORKSPACE_ID };

/** A person's own key in the Default workspace, where the seeded members develop. */
export function personalOwner(userId: `usr_${string}`): KeyOwner {
  return { kind: 'personal', userId, workspaceId: DEFAULT_WORKSPACE_ID };
}

/** A project workspace beside the Default one. */
export const PROJECT_WORKSPACE = 'ws_01J9ZX0000000000000000CAB1';
/** A person who reads the project workspace only: its workspace viewer. */
export const PROJECT_VIEWER: `usr_${string}` = 'usr_01J9ZX0000000000000000CV01';

/** The write-only ingest token both harnesses mount `POST /observability/v1/traces` with. */
export const INGEST_TOKEN = 'ingest-token';

const PASS: MiddlewareHandler = async (_c, next) => next();
const [CONTROL_GATE, AUTH_GATE] = standaloneGates({ gate: PASS, auth: { app: new Hono(), gate: PASS }, scim: { app: new Hono(), gate: PASS } });

/** Where the standalone root registers the control gate: the control plane and the observability API. */
export const GATED_PREFIXES: readonly string[] = CONTROL_GATE!.prefixes;

/** Where it registers the auth plane's gate. */
export const AUTH_GATED_PREFIXES: readonly string[] = AUTH_GATE!.prefixes;

export type MountName = 'control' | 'auth' | 'dashboard' | 'observability';

export const DEFAULT_MOUNT_ORDER: readonly MountName[] = ['control', 'auth', 'dashboard', 'observability'];

/** A fresh install of the reviewed catalogue, with `virtualKeys` when given. */
function gatewayState(installed: InstalledCompiledGatewayAuthority, virtualKeys: StoreState['config']['virtualKeys'], customModels?: readonly unknown[]): StoreState {
  return initializeAdminState({
    config: { server: { port: 0, masterKeyVerifier: MASTER_VERIFIER }, ...(virtualKeys === undefined ? {} : { virtualKeys }) },
  }, installed, undefined, customModels);
}

function entity(kind: string, id: string, body: Record<string, unknown>): Omit<StoredEntity, 'recordRevision'> {
  const at = new Date(T0).toISOString();
  return { namespace: 'identity', kind, id, uniqueKey: null, parentId: null, status: null, body: body as StoredEntity['body'], createdAt: at, updatedAt: at, deletedAt: null };
}

/** A user record as the identity namespace stores it, written before the runtime loads the store. */
export function userEntity(id: `usr_${string}`, displayName: string): Omit<StoredEntity, 'recordRevision'> {
  const { id: _id, ...body } = {
    id, email: `${displayName.toLowerCase()}@example.test`, emailVerified: true, displayName, status: 'active', statusChangedAt: null, statusChangedBy: null,
    breakGlass: false, authEpoch: 0, via: 'invite', createdAt: T0, createdBy: { kind: 'master_key', id: null },
  } satisfies UserRecord;
  return entity('user', id, body);
}

/** A role assignment as the identity namespace stores it; `expiresAt` is the role's end, when it has one. */
export function assignmentEntity(id: string, userId: `usr_${string}`, role: string, scope: RoleAssignment['scope'] = {}, expiresAt: number | null = null): Omit<StoredEntity, 'recordRevision'> {
  const body: Omit<RoleAssignment, 'id'> = { userId, role, scope, source: 'manual', providerId: null, expiresAt, createdAt: T0, createdBy: { kind: 'master_key', id: null } };
  return entity('role_assignment', id, body as unknown as Record<string, unknown>);
}

/** A project workspace as the workspaces namespace stores it. */
export function workspaceEntity(id: string, name: string, options: { readonly status?: WorkspaceRecord['status']; readonly idpBindings?: WorkspaceRecord['idpBindings'] } = {}): Omit<StoredEntity, 'recordRevision'> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const record = { ...defaultWorkspace(), slug, name, purpose: 'project' as const, status: options.status ?? 'active', idpBindings: options.idpBindings ?? [], createdAt: T0 };
  return { ...entity('workspace', id, serializeWorkspace(record) as Record<string, unknown>), namespace: 'workspaces', uniqueKey: `slug:${slug}`, status: record.status };
}

/**
 * An org owner, two members who develop in the Default workspace, and a
 * project workspace, written before the runtime loads the store; with
 * `projectViewer`, also a person who views that workspace.
 */
export async function seedIdentity(store: AccessStore, options: { readonly projectViewer?: boolean } = {}): Promise<void> {
  const developer = { workspaceId: DEFAULT_WORKSPACE_ID };
  await store.commit(randomUUID(), [
    { op: 'put_entity', entity: userEntity(ADMIN_USER, 'Ada'), expectedRevision: null },
    { op: 'put_entity', entity: userEntity(MEMBER_USER, 'Mo'), expectedRevision: null },
    { op: 'put_entity', entity: userEntity(OTHER_MEMBER, 'Noor'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA01', ADMIN_USER, 'owner'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA02', MEMBER_USER, 'member'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA03', OTHER_MEMBER, 'member'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA05', MEMBER_USER, 'workspace_developer', developer), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA06', OTHER_MEMBER, 'workspace_developer', developer), expectedRevision: null },
    { op: 'put_entity', entity: workspaceEntity(PROJECT_WORKSPACE, 'Project'), expectedRevision: null },
    ...(options.projectViewer === true
      ? [
          { op: 'put_entity' as const, entity: userEntity(PROJECT_VIEWER, 'Vic'), expectedRevision: null },
          { op: 'put_entity' as const, entity: assignmentEntity('rol_01J9ZX0000000000000000RA04', PROJECT_VIEWER, 'workspace_viewer', { workspaceId: PROJECT_WORKSPACE }), expectedRevision: null },
        ]
      : []),
  ]);
}

/** Issue a session through the real manager, from a request to the harness origin. */
export async function issueSession(plane: AccessControlPlane, subject: SessionSubject, method: SessionMethod, authenticatedAt?: number, headers: Record<string, string> = {}): Promise<IssuedSession> {
  const app = new Hono();
  let issued: IssuedSession | undefined;
  app.post('/', async (c) => {
    issued = await plane.sessions.issue(c, subject, method, authenticatedAt === undefined ? {} : { authenticatedAt });
    return c.body(null, 204);
  });
  await app.request(`${ORIGIN}/`, { method: 'POST', headers });
  if (issued === undefined) throw new Error('the session was not issued');
  return issued;
}

/** A person's session subject at the epoch the model has for them now, as a sign-in that just proved them would carry. */
export function userSubject(plane: AccessControlPlane, userId: EntityId<'usr'>): Extract<SessionSubject, { readonly kind: 'user' }> {
  const user = plane.identity.user(userId);
  if (user === undefined) throw new Error(`no user ${userId} to sign in`);
  return { kind: 'user', userId, authEpoch: user.authEpoch };
}

/** The request headers a signed-in page at `origin` sends: its cookie, CSRF token and origin. */
export function sessionHeaders(issued: IssuedSession, origin: string = ORIGIN): Record<string, string> {
  return { cookie: issued.setCookie.split(';')[0]!, 'x-tokedex-csrf': issued.csrfToken, 'content-type': 'application/json', origin };
}

/** Sign a user (or, with null, the master key) in to a real session, from a page at `origin`. */
export async function signIn(harness: Pick<AccessHarness, 'plane'>, userId: EntityId<'usr'> | null, authenticatedAt?: number, origin: string = ORIGIN): Promise<Record<string, string>> {
  const issued = userId === null
    ? await issueSession(harness.plane, { kind: 'master' }, 'master_key', authenticatedAt)
    : await issueSession(harness.plane, userSubject(harness.plane, userId), 'password', authenticatedAt);
  return sessionHeaders(issued, origin);
}

/** When a person's newest session was last counted as active: what its idle deadline runs from. */
export async function sessionLastSeen(harness: Pick<AccessHarness, 'store' | 'now'>, userId: EntityId<'usr'>): Promise<number> {
  const records = await harness.store.ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, userId, new Date(harness.now).toISOString(), 10);
  const newest = records.map((record) => record.body).sort((left, right) => Number(right['createdAt']) - Number(left['createdAt']))[0];
  return Number(newest!['lastSeenAt']);
}

/** Upstream calls the gateway made, each answered in process. */
export interface UpstreamLog {
  calls: number;
  readonly urls: string[];
}

export interface AccessHarness {
  readonly app: Hono;
  /** The installed authority this harness (and any replica of it) serves. */
  readonly installed: InstalledCompiledGatewayAuthority;
  readonly upstream: UpstreamLog;
  /** The observability store the read plane serves; record calls here to read them back. */
  readonly traces: ReturnType<typeof createInMemoryObservabilityStore>;
  /** With `record`, hands what the gateway recorded to `traces`; a no-op otherwise. */
  flushTraces(): void;
  readonly runtime: AccessRuntime;
  /** What the gateway's controller tells the control plane it serves, as the plane reads it. */
  catalogue(workspaceId?: string): ControllerCatalogue | undefined;
  readonly plane: AccessControlPlane;
  readonly coordinator: MutationCoordinator;
  readonly store: AccessStore;
  /** Every gate decision, in order. */
  readonly decisions: GateEvent[];
  /** The request clock: move it to expire keys and end grace windows. */
  now: number;
  /** The socket peer the next request comes from; undefined, as in-process requests have none. */
  peer: string | undefined;
  /** Everything the plane warned. */
  readonly warnings: string[];
  /** A request to `path` at `origin`: the harness's own, unless the test reaches this gateway by another name. */
  request(path: string, init?: RequestInit, origin?: string): Promise<Response>;
  journal(): Promise<readonly Record<string, unknown>[]>;
  close(): Promise<void>;
}

/**
 * The runtime's gate, reached through the runtime as the holder is, so a gateway
 * built before the runtime exists still admits through the one gate.
 */
function lazyLimits(runtime: () => AccessRuntime | undefined): LimitsGate {
  const gate = (): LimitsGate => runtime()!.limits.gate;
  return {
    admit: (auth, options) => gate().admit(auth, options),
    selfView: (auth) => gate().selfView(auth),
    estimateInputTokens: (body) => gate().estimateInputTokens(body),
    priceSnapshot: (sources) => gate().priceSnapshot(sources),
    pricerFor: (prices) => gate().pricerFor(prices),
  };
}

/** The gateway's controller from the shared controller fixtures; `userManagement` is absent without a runtime. */
function controllerFor(
  state: StoreState,
  harness: { readonly installed: InstalledCompiledGatewayAuthority; readonly baseEnv?: Readonly<Record<string, string>>; readonly runtime?: () => AccessRuntime | undefined; readonly now: () => number; readonly upstream: UpstreamLog; readonly deploymentPrices?: DeploymentPriceInputs; readonly observability?: GatewayObservability; readonly recordUsage?: boolean; readonly customModels?: boolean },
): GatewayController {
  const runtime = harness.runtime;
  return createTestCompiledController(state, {
    baseEnv: harness.baseEnv ?? ENV,
    installed: harness.installed,
    ...(harness.deploymentPrices === undefined ? {} : { deploymentPrices: harness.deploymentPrices }),
    dataPlane: {
      now: harness.now,
      logger: () => undefined,
      fetchImpl: async (input) => {
        harness.upstream.calls += 1;
        // A compiled Gemini group calls Google whichever wire it is served on.
        const url = String(input instanceof Request ? input.url : input);
        harness.upstream.urls.push(url);
        if (url.includes(':generateContent')) {
          return Response.json({
            responseId: 'google-upstream', modelVersion: /models\/([^/:]+):/u.exec(url)?.[1] ?? 'upstream',
            candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          });
        }
        return Response.json({
          id: 'chatcmpl-upstream', object: 'chat.completion', created: 1, model: 'gpt-4o-mini',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
      ...(runtime === undefined
        ? {}
        : {
            userManagement: {
              access: { current: () => runtime()!.holder.current(), ...(harness.recordUsage === true && runtime()?.holder.usage !== undefined ? { usage: runtime()!.holder.usage } : {}) },
              limits: lazyLimits(runtime),
            },
          }),
      ...(harness.observability === undefined ? {} : { observability: harness.observability }),
      // Every custom model's host answers from loopback, so none is ever looked up.
      ...(harness.customModels === true ? { operatorModels: { policy: CUSTOM_MODEL_POLICY, resolve: (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => callback(null, [{ address: '127.0.0.1', family: 4 }]) } } : {}),
    },
  });
}

/** What a harness's custom models may name: the default, public https origins only. */
const CUSTOM_MODEL_POLICY = { allowPrivateNetworkOrigins: false } as const;

/**
 * The observability read plane both harnesses mount, over an in-memory store
 * with ingest on. `captureText` is the server's capture switch; gated, the
 * access plane says who may read what it captured.
 */
function observabilityApp(
  read: ReturnType<typeof createInMemoryObservabilityStore>,
  options: { readonly observability?: 'enabled' | 'disabled'; readonly captureText?: boolean; readonly gated?: { readonly access: ObservabilityReadAccess; readonly now: () => number } },
): Hono {
  if (options.observability === 'disabled') return createDisabledObservabilityReadApp(MASTER_VERIFIER, ENV, () => false, options.gated !== undefined);
  const captureText = options.captureText ?? false;
  return createObservabilityReadApp({
    masterKeyVerifier: MASTER_VERIFIER,
    env: ENV,
    readModel: read,
    captureText,
    status: () => ({
      enabled: true,
      captureText,
      stats: { traces: 0, spans: 0, oldestStartedAt: null, newestStartedAt: null, storageBytes: null, lastPrunedAt: null },
      retention: { maxAgeSeconds: null, maxBytes: null, maxTraces: null },
      ingest: { queueDepth: 0, queueCapacity: 0, droppedSinceStart: 0, degraded: false, lastErrorAt: null },
    }) as never,
    ingest: { token: INGEST_TOKEN, captureText, record: (calls) => read.recordBatch(calls) },
    ...(options.gated === undefined ? {} : { attribution: { readModel: read, access: options.gated.access, now: options.gated.now } }),
  });
}

/** Registered so the Group routes answer as the runtime's do; never mutated here. */
const COMPILED_GROUPS: CompiledGroupManager = {
  mutate: () => { throw new Error('not in this fixture'); },
  mutateToggles: () => { throw new Error('not in this fixture'); },
  group: () => { throw new Error('not in this fixture'); },
};

export async function accessHarness(
  options: {
    /** Mount the sub-apps in this order; the default is the runtime's own assembly (`assembleStandaloneApp`). */
    readonly mounts?: readonly MountName[];
    readonly observability?: 'enabled' | 'disabled';
    /** The observability store's server-side capture switch; off by default. */
    readonly captureText?: boolean;
    /** The dashboard export; defaults to the built one. */
    readonly dashboardAssets?: DashboardAssets;
    /** `tokedex_vk_` entries written into the store config, which store mode does not read. */
    readonly virtualKeys?: StoreState['config']['virtualKeys'];
    /** Record what the gateway serves into the store the read plane serves. */
    readonly record?: boolean;
    /** Seed a viewer of the project workspace. */
    readonly projectViewer?: boolean;
    /** Optional local launcher with the harness's real audit journal. */
    readonly releaseControl?: (coordinator: MutationCoordinator) => Promise<Pick<AccessControlPlaneOptions, 'release' | 'managedNode'>>;
    /** The env the plane is composed under, in place of `PLANE_ENV`. */
    readonly planeEnv?: Readonly<Record<string, string>>;
    /** Where the plane's identity-provider requests go (an in-process provider). */
    readonly oidcFetch?: (url: string, init: RequestInit) => Promise<Response>;
    /** Skip the identity seed: an install on its first run, with no account yet. */
    readonly fresh?: boolean;
    /** What the store holds before boot, in place of the default people (unless `fresh`). */
    readonly seed?: (store: AccessStore) => Promise<void>;
    /** Boot over this store as it is, seeding nothing: another replica of the harness that made it (`accessReplica`). */
    readonly store?: AccessStore;
    /** Other replicas write the store, as on a shared database: each write catches this one up first. */
    readonly shared?: boolean;
    /** Note each key's use as the runtime does, so a flush shows `lastUsedAt` per generation. */
    readonly recordUsage?: boolean;
    /** The spend store the ledger writes; an in-memory one by default. */
    readonly spend?: SpendStore;
    /** The spend-alert store; an in-memory one by default. */
    readonly alertStore?: SpendAlertStore;
    /** Spend-alert seams; by default channel secrets are sealed with an in-memory key, never a key file. */
    readonly alerts?: SpendAlertsOptions;
    /** Provider credentials in the gateway's environment, beside the harness's own. */
    readonly providerEnv?: Readonly<Record<string, string>>;
    /** Provider credentials sealed into the store, by name. */
    readonly credentials?: Readonly<Record<string, string>>;
    /** The installed authority to serve; defaultTestAuthority() by default. */
    readonly installed?: InstalledCompiledGatewayAuthority;
    /** Enables the custom-model API and seeds these declarations before boot. */
    readonly customModels?: readonly Record<string, unknown>[];
    /** Each deployment's own price, in the gateway snapshot; none by default. */
    readonly deploymentPrices?: DeploymentPriceInputs;
  } = {},
): Promise<AccessHarness> {
  const dashboardAssets = options.dashboardAssets ?? loadDashboardAssets();
  const dir = mkdtempSync(join(tmpdir(), 'aa-gate-'));
  const harness = { now: T0, peer: undefined, upstream: { calls: 0, urls: [] } } as { now: number; peer: string | undefined; readonly upstream: UpstreamLog };
  const clock = () => harness.now;
  const store = options.store ?? createInMemoryAccessStore({ now: clock });
  if (options.fresh !== true && options.store === undefined) {
    if (options.seed !== undefined) await options.seed(store);
    else await seedIdentity(store, { projectViewer: options.projectViewer === true });
  }
  const decisions: GateEvent[] = [];
  const warnings: string[] = [];
  const installed = options.installed ?? defaultTestAuthority();
  const declared = options.customModels ?? [];
  const customModels = options.customModels === undefined ? undefined : createAdminCustomModelManager(installed, {
    policy: CUSTOM_MODEL_POLICY, reservedCredentialNames: reviewedCredentialNamesOf(installed.authority), providerCredentials: { baseEnv: ENV },
  });
  const declaredState = gatewayState(installed, options.virtualKeys, options.customModels);
  let state = declared.length === 0 ? declaredState : qualifiedOperatorFixtureState(declaredState, installed, ENV);
  const custody = testCredentialCustody();
  for (const [name, value] of Object.entries(options.credentials ?? {})) {
    const staged = await custody.seal(state, name, value);
    state = setSealedKey(state, name, staged.stored, staged.credentialVersion);
    staged.commit();
  }
  let runtime: AccessRuntime | undefined;
  const traces = createInMemoryObservabilityStore();
  // Flushed by hand, so a test reads exactly what the requests it made recorded.
  const drain = options.record === true ? createEmbeddedStoreDrain(traces, { masterCapture: options.captureText ?? false, flushIntervalMs: 3_600_000, warn: () => undefined }) : undefined;
  const recorder = drain === undefined ? undefined : createObservabilityRecorder({ otelDrains: [drain.drain], now: () => new Date(clock()), warn: () => undefined });

  const stores = {
    ...workspacesComposition(store),
    ...(options.spend === undefined ? {} : { spend: options.spend }),
    ...(options.alertStore === undefined ? {} : { alerts: options.alertStore }),
  };
  const keyWrapper = new InMemoryKeyWrapper();
  const boot = await bootAccessAuthority(stores, clock(), { clock, warn: () => undefined });
  const coordinator = createMutationCoordinator({ journalDir: join(dir, 'journal'), mode: 'local-required' });
  runtime = await startAccessRuntime(boot, { env: ENV, coordinator, shared: options.shared === true, pollIntervalMs: 2_000, manualPolls: true, now: clock, warn: () => undefined });
  const controller = controllerFor(state, { installed, ...(options.providerEnv === undefined ? {} : { baseEnv: { ...ENV, ...options.providerEnv } }), runtime: () => runtime, now: clock, upstream: harness.upstream, ...(recorder === undefined ? {} : { observability: recorder }), ...(options.recordUsage === true ? { recordUsage: true } : {}), ...(customModels === undefined ? {} : { customModels: true }), ...(options.deploymentPrices === undefined ? {} : { deploymentPrices: options.deploymentPrices }) });

  const plane = await createAccessControlPlane(runtime, {
    masterKeyVerifier: MASTER_VERIFIER,
    env: options.planeEnv ?? PLANE_ENV,
    ...(await options.releaseControl?.(coordinator)),
    bindHost: '127.0.0.1',
    catalogue: (workspaceId?: string) => controller.catalogue?.(workspaceId),
    coordinator,
    now: clock,
    warn: (message) => warnings.push(message),
    peer: () => harness.peer,
    onDecision: (event) => decisions.push(event),
    identity: { scrypt: TEST_SCRYPT, sleep: async () => undefined, ...(options.oidcFetch === undefined ? {} : { oidcFetch: options.oidcFetch }) },
    alerts: { keyWrapper: () => keyWrapper, ...options.alerts },
    traces: () => traces,
  }).catch(async (error: unknown) => {
    // A boot the plane refuses (a test of that refusal) leaves nothing open.
    await runtime?.close();
    await coordinator.close();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  });
  const control = createControlPlaneApp({
    controller,
    masterKeyVerifier: MASTER_VERIFIER,
    persist: () => undefined,
    coordinator,
    custody,
    env: ENV,
    warn: () => undefined,
    compiledGroups: COMPILED_GROUPS,
    ...(customModels === undefined ? {} : { customModels }),
    access: { api: plane.api, actor: plane.actor, stillAuthorized: plane.stillAuthorized, readsCredentials: plane.readsCredentials },
  });
  const observability = observabilityApp(traces, {
    ...(options.observability === undefined ? {} : { observability: options.observability }),
    ...(options.captureText === undefined ? {} : { captureText: options.captureText }),
    gated: { access: plane.observability, now: clock },
  });
  const dashboard = createDashboardApp(dashboardAssets, plane.dashboard(dashboardAssets));
  const accessMounts = { gate: plane.gate.middleware, auth: plane.auth, scim: plane.scim, leakReport: plane.leakReport.app };
  const byName: Readonly<Record<MountName, StandaloneMount>> = {
    control: { prefix: DEFAULT_CONTROL_PREFIX, app: control },
    auth: { prefix: AUTH_PREFIX, app: plane.auth.app },
    dashboard: { prefix: '/', app: dashboard },
    observability: { prefix: DEFAULT_OBSERVABILITY_PREFIX, app: observability },
  };
  const order = options.mounts ?? DEFAULT_MOUNT_ORDER;
  // The runtime's order is the runtime's own assembly, so what the tests
  // prove of it is what the standalone server serves; any other order is
  // assembled under the same gates, with the leak report's one fixed `/v1`
  // path last as the runtime mounts it.
  const app = order.join() === DEFAULT_MOUNT_ORDER.join()
    ? assembleStandaloneApp(controller, control, { dashboard, observability, ...accessMounts })
    : assembleGatedRoot(controller, [...order.map((name) => byName[name]), { prefix: SCIM_PREFIX, app: plane.scim.app }, { prefix: '/', app: plane.leakReport.app }], standaloneGates(accessMounts));

  return Object.assign(harness, {
    app,
    installed,
    traces,
    flushTraces: () => {
      drain?.flush();
    },
    runtime,
    catalogue: (workspaceId?: string) => controller.catalogue?.(workspaceId),
    plane,
    coordinator,
    store,
    decisions,
    warnings,
    request: async (path: string, init?: RequestInit, origin: string = ORIGIN) => app.request(`${origin}${path}`, init),
    journal: async () => ((await coordinator.journal?.readAll()) ?? []).map((entry) => entry.record as Record<string, unknown>),
    close: async () => {
      drain?.stop();
      await plane.alerts.close();
      await runtime?.close();
      await coordinator.close();
      rmSync(dir, { recursive: true, force: true });
    },
  });
}

/**
 * A second root over `harness`'s access store, as another replica sharing its
 * database (boot `harness` with `shared` too). It holds its own copy of the
 * store's methods, so `holdNextCommit` on one replica leaves the other's
 * commits alone.
 */
export function accessReplica(harness: AccessHarness, options: Omit<NonNullable<Parameters<typeof accessHarness>[0]>, 'store' | 'seed' | 'fresh' | 'projectViewer' | 'shared'> = {}): Promise<AccessHarness> {
  return accessHarness({ installed: harness.installed, ...options, store: { ...harness.store }, shared: true });
}

/**
 * Hold this replica's next access-store commit, once its plan is made, until
 * released: the moment between a replica planning a change and committing it,
 * held still for another replica to commit in. A replica is anything that
 * reaches the store through its own object (`accessReplica`, or a service
 * over `{ ...store }`).
 */
export function holdNextCommit(replica: { readonly store: AccessStore }): { readonly planned: Promise<void>; release(): void } {
  const store = replica.store as { commit: AccessStore['commit'] };
  const commit = store.commit;
  let reached!: () => void;
  let release!: () => void;
  const planned = new Promise<void>((resolve) => (reached = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  store.commit = async (...args) => {
    store.commit = commit;
    reached();
    await released;
    return commit(...args);
  };
  return { planned, release };
}

export function bearer(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra };
}

/** Mint a management key as the master key, straight through the service. */
export async function mintManagementKey(
  harness: AccessHarness,
  grants: readonly GrantStatement[],
  owner: KeyOwner = { kind: 'none', userId: null, workspaceId: null },
): Promise<{ readonly keyId: string; readonly token: string }> {
  const response = await harness.request('/control/v1/management-keys', {
    method: 'POST',
    headers: bearer(MASTER_TOKEN),
    body: JSON.stringify({ name: 'ops', grants, owner }),
  });
  const body = (await response.json()) as { id: string; token: string };
  if (response.status !== 201) throw new Error(`mint failed: ${response.status} ${JSON.stringify(body)}`);
  return { keyId: body.id, token: body.token };
}

/**
 * A chunked request with no Content-Length: `prefix`, then filler up to
 * `total` bytes, produced only as the server reads it, so `pulled()` says how
 * much of the body the server consumed.
 */
export function chunkedPost(headers: Record<string, string>, prefix: string, total: number): { readonly init: RequestInit; pulled(): number } {
  const head = new TextEncoder().encode(prefix);
  const filler = new Uint8Array(64 * 1024).fill(0x78);
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) {
        controller.close();
        return;
      }
      const chunk = pulled === 0 ? head : filler;
      controller.enqueue(chunk);
      pulled += chunk.byteLength;
    },
  }, { highWaterMark: 0 });
  return { init: { method: 'POST', headers, body, duplex: 'half' } as RequestInit, pulled: () => pulled };
}
