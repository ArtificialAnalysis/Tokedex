// User management's half of the standalone control plane, composed once at
// boot: the one gate (mounted on the root for `/control` and
// `/observability`), the foundation's `/control/v1` routes (keys, people,
// invites, sessions, sign-in settings) with the workspaces routes mounted
// beside them, the audit actor every legacy config route records its change
// under, and the browser side: the `/auth/v1` plane with its own gate and
// sign-in flows, cookie sessions (the control gate's ambient credential) and
// the dashboard's hardening, the leak report beside the data plane, and spend
// alerts, whose background work only the standalone runtime starts.

import { randomUUID } from 'node:crypto';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { EnvSource } from '@tokedex/engine';
import type { ObservabilityWriteStore } from '@tokedex/ports';
import type { DashboardAssets, DashboardServeOptions } from '../dashboard/serve.js';
import type { ControllerCatalogue } from '../control-plane/controller.js';
import type { CoordinatorActor, MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import type { ObservabilityReadAccess } from '../observability/read-api/router.js';
import { describeError, principalAllows, type RouteRow } from './contract/index.js';
import { createAccessControlApi, type AccessControlApiOptions } from './control-api.js';
import { createControlGate, gateDecision, type ControlGate, type GateEvent, type GateResourceResolver } from './control-gate.js';
import { coordinatorActorFor } from './coordinator-actor.js';
import { createAuthLimiter } from './identity/auth-limiter.js';
import { createAuthPlane } from './identity/auth-routes.js';
import { createScimPlane, type ScimPlane } from './scim/plane.js';
import { bindingWorkspaces, governingRecord, groupKeys, keptOwnerWarning, syncProvisionedPeople } from './scim/groups.js';
import { scimGroupsIn } from './scim/scim-tx.js';
import type { FoundationAccessTx } from './service.js';
import type { ScimProvider } from './scim/users.js';
import { addressPrefix, clientAddress, socketPeer, trustedProxiesFromEnv } from './identity/client-address.js';
import { createIdentityContext, inviteRef, type IdentityContext } from './identity/context.js';
import { createHttpGuards, dashboardSecurityHeaders, misdirectedPage, type HttpGuards } from './identity/http-guards.js';
import type { Fetcher } from './identity/oidc/network.js';
import type { ScryptParams } from './identity/passwords.js';
import { identityTierOf, registerPeopleRoutes } from './identity/people-routes.js';
import { registerSessionRoutes } from './identity/session-routes.js';
import { createSessionManager, type SessionManager } from './identity/sessions.js';
import { createQualificationDevice, QUALIFICATION_DEVICE_HEADER } from './identity/qualification-device.js';
import { createCliSignIn } from './identity/cli-sign-in.js';
import { createStagedChanges } from './identity/staged-changes.js';
import { createLeakReportPlane, REPORT_COMPROMISED_PATH, type LeakReportPlane } from './leak-report.js';
import { createObservabilityReadAccess } from './observability-access.js';
import { ROUTE_TABLE } from './route-table.js';
import type { AccessRuntime } from './runtime.js';
import { DEFAULT_WORKSPACE_ID, keyPreviewResource, registerWorkspaceRoutes, workspaceResource, workspaceSpendResource } from './workspaces/index.js';
import { createLimitsControlApi } from '../limits/control-api.js';
import { readSpendAlertsConfig } from './alerts/config.js';
import { createSpendAlertsPlane, type SpendAlertsOptions, type SpendAlertsPlane } from './alerts/plane.js';

export interface AccessControlPlaneOptions {
  readonly masterKeyVerifier: string;
  readonly env: EnvSource;
  /** The address the server binds: a loopback bind keeps loopback hosts allowed beside a public URL. */
  readonly bindHost: string;
  readonly catalogue: (workspaceId?: string) => ControllerCatalogue | undefined;
  /** What `GET /control/v1/release` reports; absent, it answers not found. */
  readonly release?: NonNullable<AccessControlApiOptions['release']>;
  readonly managedNode?: NonNullable<AccessControlApiOptions['managedNode']>;
  /** Journals the gate's refusals, sign-ins and sign-outs; absent in unaudited embeddings. */
  readonly coordinator?: MutationCoordinator;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  /** Test seam: the socket peer a request came from (the runtime reads `@hono/node-server`'s). */
  readonly peer?: (c: Context) => string | undefined;
  /** Test seam: what the control and auth gates did with each request. */
  readonly onDecision?: (event: GateEvent) => void;
  /** Test seams for the sign-in flows: cheap scrypt, an in-process identity provider, no real sleeping. */
  readonly identity?: {
    readonly scrypt?: ScryptParams;
    readonly oidcFetch?: Fetcher;
    readonly sleep?: (ms: number) => Promise<void>;
  };
  /** The key that seals alert secrets, among other seams; defaults read `env`. */
  readonly alerts?: SpendAlertsOptions;
  /** Where calls priced after the fact get their trace cost; absent without an observability store. */
  readonly traces?: () => Pick<ObservabilityWriteStore, 'fillCosts'> | undefined;
}

export interface AccessControlPlane {
  /** Registered on the standalone root, before any sub-app, for `/control/*` and `/observability/*`. */
  readonly gate: ControlGate;
  /** Mounted at `/control/v1` by the control plane. */
  readonly api: Hono;
  /** The table the gates enforce: foundation rows and the workspaces ones. */
  readonly table: readonly RouteRow[];
  /** The `/auth/v1` plane, mounted at `/auth` with its gate on the root for `/auth/*`. */
  readonly auth: { readonly app: Hono; readonly gate: MiddlewareHandler };
  /** The SCIM plane, mounted at `/scim` with its gate on the root for `/scim/*`. */
  readonly scim: ScimPlane;
  readonly sessions: SessionManager;
  readonly guards: HttpGuards;
  /** Passwords, throttling and identity providers, shared by the sign-in flows and the people routes. */
  readonly identity: IdentityContext;
  /** `POST /v1/keys/report-compromised`, mounted on the root before the data plane. */
  readonly leakReport: LeakReportPlane;
  /** How the dashboard (the export, or the fallback page when it is missing) is served: its CSP and headers, and the Host allow-list. */
  dashboard(assets: DashboardAssets): DashboardServeOptions;
  /** The audit actor for a request the gate authorized. */
  actor(c: Context): CoordinatorActor;
  /** Whether a request the gate allowed would still be allowed now. */
  stillAuthorized(c: Context): Promise<boolean>;
  /** Whether the request's principal may read the stored credential names. */
  readsCredentials(c: Context): boolean;
  /** Fixed human-device deadline, or the ordinary live browser session deadline. */
  sessionIdleDeadline(c: Context): Promise<number | undefined>;
  /**
   * What the observability read plane asks about each request the gate
   * allowed: the principal's span reach, how it sees money, the names of the
   * ids a report carries, and whether it may read captured text.
   */
  readonly observability: ObservabilityReadAccess;
  /** Spend alerts: their routes are registered; `start()` is the runtime's to call once it listens. */
  readonly alerts: SpendAlertsPlane;
}

export async function createAccessControlPlane(runtime: AccessRuntime, options: AccessControlPlaneOptions): Promise<AccessControlPlane> {
  const { service } = runtime;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  const table = ROUTE_TABLE;

  // The browser side reads its environment once, here, so a malformed public
  // URL or proxy list refuses the boot rather than the first sign-in, and a
  // malformed mail server or alert setting rather than the first alert.
  const guards = createHttpGuards({ env: options.env, bindHost: options.bindHost, warn });
  const trusted = trustedProxiesFromEnv(options.env);
  const alertsConfig = readSpendAlertsConfig(options.env);
  const sessions = await createSessionManager({
    service,
    env: options.env,
    masterKeyVerifier: options.masterKeyVerifier,
    guards,
    trusted,
    ...(runtime.holder.usage === undefined ? {} : { usage: runtime.holder.usage }),
    now: clock,
    warn,
    ...(options.peer === undefined ? {} : { peer: options.peer }),
  });
  const peer = options.peer === undefined ? {} : { peer: options.peer };
  const limiter = createAuthLimiter({ trusted, now: clock, warn, ...peer });
  const replication = runtime.replication;
  // The pepper and the providers file are read here too, so a missing pepper,
  // one that differs from the pepper the store's passwords were made under, or
  // a malformed provider refuses the boot rather than the first sign-in.
  const identity = await createIdentityContext({
    service,
    sessions,
    guards,
    trusted,
    env: options.env,
    ...(options.coordinator === undefined ? {} : { coordinator: options.coordinator }),
    now: clock,
    warn,
    ...peer,
    ...(replication === undefined ? {} : { catchUp: () => replication.catchUp() }),
    ...(options.identity?.scrypt === undefined ? {} : { scrypt: options.identity.scrypt }),
    ...(options.identity?.oidcFetch === undefined ? {} : { oidcFetch: options.identity.oidcFetch }),
    ...(options.identity?.sleep === undefined ? {} : { sleep: options.identity.sleep }),
  });
  const leakReport = createLeakReportPlane({
    service,
    env: options.env,
    limiter: createAuthLimiter({ trusted, now: clock, warn, surface: `leak reports to ${REPORT_COMPROMISED_PATH}`, ...peer }),
    now: clock,
    warn,
  });
  // Before serving: a report left pending by a journal outage is acted on
  // now, and never from the request path.
  await leakReport.retryPending().catch((error: unknown) => warn(`[tokedex] a retry of pending leak reports failed (${describeError(error)}); the keys they name are still live, and are tried again shortly`));

  const qualificationDevice = createQualificationDevice(identity, limiter);
  const api = createAccessControlApi({
    service,
    catalogue: options.catalogue,
    propagationBoundMs: runtime.propagationBoundMs,
    replicated: runtime.replication !== undefined,
    now: clock,
    warn,
    sessionIdleDeadline: async (c) => {
      const session = await sessions.resolve(c);
      return session === undefined ? undefined : Date.parse(session.view.idleExpiresAt);
    },
    identityTier: () => identityTierOf(identity),
    ...(options.release === undefined ? {} : { release: options.release }),
    ...(options.managedNode === undefined ? {} : { managedNode: options.managedNode }),
  });
  registerSessionRoutes(api.app, identity);
  qualificationDevice.register(api.app);
  const peerOf = options.peer ?? ((c: Context) => socketPeer(c.env));
  const cliSignIn = createCliSignIn(identity, limiter, {
    mint: (principal, draft) => api.mintPersonalToken(principal, draft),
    clientNetwork: (c) => addressPrefix(clientAddress(peerOf(c), c.req.header('x-forwarded-for'), trusted)),
  });
  cliSignIn.register(api.app);
  // Budgets, pricing and spend, over the ledger the gateway meters into.
  // The access service's transactions are foundation ones.
  const groupsProviders = () => identity.providers.filter((provider): provider is ScimProvider => provider.scim !== null && provider.scim.groups !== null);
  const limitsApi = createLimitsControlApi({
    service, limits: runtime.limits, catalogue: options.catalogue, now: clock, warn, ...(options.traces === undefined ? {} : { traces: options.traces }),
    afterPersonBudgetRemoved: (tx, userId) => {
      const foundation = tx as FoundationAccessTx;
      for (const provider of groupsProviders()) {
        const record = governingRecord(provider, foundation.scim.boundTo(userId));
        if (record !== undefined) syncProvisionedPeople(foundation, provider, [record.id], bindingWorkspaces(foundation));
      }
    },
  });
  limitsApi.register(api.app);
  // Where spend alerts go; install-wide, so the gate needs no resolver of theirs.
  const alerts = createSpendAlertsPlane({
    service,
    store: runtime.alertStore,
    ledger: runtime.limits.ledger,
    spend: runtime.spend,
    propagationBoundMs: runtime.propagationBoundMs,
    config: alertsConfig,
    env: options.env,
    publicUrl: guards.publicUrl,
    now: clock,
    warn,
    ...(options.alerts === undefined ? {} : { options: options.alerts }),
  });
  alerts.register(api.app);
  const people = registerPeopleRoutes(api.app, identity);

  const workspaceRoutes = registerWorkspaceRoutes(api.app, {
    snapshot: () => service.snapshot(),
    keys: () => [...service.model().records.values()],
    key: (keyId) => service.model().records.get(keyId),
    principal: (c) => gateDecision(c).principal,
    listFilter: (c) => gateDecision(c).listFilter ?? { kind: 'none' },
    mutate: (c, mutation) => service.mutate(gateDecision(c).principal, mutation, { requestId: randomUUID(), ...(mutation.nonce === undefined ? {} : { nonce: mutation.nonce }) }),
    spend: (c) => limitsApi.spendReader(c),
    identityProviders: () => identity.providers.map((provider) => provider.id),
    // The routes' commits run on the access service, whose transactions are foundation ones.
    syncProvisioned: (tx, workspaces) => {
      const warnings: string[] = [];
      for (const provider of identity.providers) {
        if (provider.scim === null || provider.scim.groups === null) continue;
        const foundation = tx as FoundationAccessTx;
        const scim = provider as ScimProvider;
        for (const userId of syncProvisionedPeople(foundation, scim, foundation.scim.usersOf(provider.id).map((record) => record.id), workspaces)) warnings.push(keptOwnerWarning(scim, userId));
      }
      return () => warnings.forEach((message) => warn(message));
    },
    pushedGroups: (providerId) => {
      const provider = identity.providers.find((entry) => entry.id === providerId);
      if (provider?.scim === undefined || provider.scim === null || provider.scim.groups === null) return undefined;
      const groups = scimGroupsIn(service.model().entities, providerId, provider.issuer);
      return new Map(groups.flatMap((group) => groupKeys(provider as ScimProvider, [group]).map((key) => [key, group.displayName] as const)));
    },
    catalogue: options.catalogue,
    deploymentPrices: () => limitsApi.deploymentPrices(),
    pendingInvitesInto: async (workspaceId) =>
      (await identity.liveInvites())
        .filter((invite) => invite.assignments.some((intent) => intent.scope.workspaceId === workspaceId))
        .sort((left, right) => (left.id < right.id ? -1 : 1))
        .map((invite) => ({ id: invite.id, email: invite.email, targetLabel: invite.targetLabel, ref: inviteRef(invite.id) })),
    now: clock,
  });
  createStagedChanges(identity, {
    personalTokenFresh: (userId, model) => people.personalTokenFresh(userId, model),
    clientNetwork: (c) => addressPrefix(clientAddress(peerOf(c), c.req.header('x-forwarded-for'), trusted)),
    workspaces: workspaceRoutes,
  }).register(api.app);
  const workspace: GateResourceResolver = ({ params, model }) => workspaceResource(params, model.snapshot.workspaces);
  const keyPreview: GateResourceResolver = ({ params, body, principal }) => keyPreviewResource(params, body, principal);
  const workspaceSpend: GateResourceResolver = ({ params, model, principal }) => workspaceSpendResource(params, model.snapshot.workspaces, principal);

  const gate = createControlGate({
    service,
    ...(replication === undefined ? {} : { catchUp: () => replication.catchUp() }),
    masterKeyVerifier: options.masterKeyVerifier,
    env: options.env,
    ...(runtime.holder.usage === undefined ? {} : { usage: runtime.holder.usage }),
    resources: { ...api.resources, ...limitsApi.resources, ...people.resources, workspace, workspace_spend: workspaceSpend, key_preview_body: keyPreview },
    adminGrade: people.adminGrade,
    personalTokenFresh: (userId, model) => people.personalTokenFresh(userId, model),
    ambient: { session: async (c, model, fresh, settled) => (await sessions.resolve(c, model, { fresh, settled }))?.principal, guards },
    qualificationDevice: (c, model, settled) => qualificationDevice.resolve(c, model, settled),
    warn,
    ...(options.coordinator === undefined
      ? {}
      : {
          recordDenial: (routeTemplate, reasonCode, principal) => identity.denied(routeTemplate, reasonCode, principal === undefined ? undefined : coordinatorActorFor(principal), 'control'),
        }),
    now: clock,
    ...(options.onDecision === undefined ? {} : { onDecision: options.onDecision }),
  });

  const auth = createAuthPlane({
    limiter,
    masterKeyVerifier: options.masterKeyVerifier,
    table: table.filter((row) => row.plane === 'auth'),
    identity,
    qualificationDevice,
    cliSignIn,
    ...(options.onDecision === undefined ? {} : { onDecision: options.onDecision }),
  });

  const scim = createScimPlane({
    service,
    providers: identity.providers,
    limiter: createAuthLimiter({ trusted, now: clock, warn, surface: 'SCIM requests with a wrong token', ...peer }),
    origin: (c) => identity.origin(c),
    // Without replicas this process is the store's one writer, so its model is the store.
    fresh: replication === undefined ? async () => undefined : () => service.serialiser.run(() => service.refreshUnserialized()),
    warn,
  });

  // Last, once nothing here can refuse the boot any more: a boot refused for
  // any reason leaves the store's pepper check values as it found them.
  await identity.pepper.commit();

  return {
    gate,
    api: api.app,
    table,
    auth,
    scim,
    sessions,
    guards,
    identity: identity as IdentityContext,
    leakReport,
    dashboard: (assets) => ({
      headers: dashboardSecurityHeaders(assets),
      admit: (request) => (guards.hostAllowed(new URL(request.url)) ? undefined : misdirectedPage()),
    }),
    actor: (c) => coordinatorActorFor(gateDecision(c).principal),
    stillAuthorized: (c) => gate.stillAuthorized(c),
    readsCredentials: (c) => principalAllows(gateDecision(c).principal, 'credentials.read', {}),
    sessionIdleDeadline: async (c) => {
      if (c.req.header(QUALIFICATION_DEVICE_HEADER) !== undefined) {
        return qualificationDevice.deadline(c);
      }
      const session = await sessions.resolve(c, undefined, { fresh: true });
      return session === undefined ? undefined : Date.parse(session.view.idleExpiresAt);
    },
    observability: createObservabilityReadAccess(service, clock),
    alerts,
  };
}
