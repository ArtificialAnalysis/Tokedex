// What every identity route shares, composed once at boot: the password
// hasher and its pepper, bound in the access store, the sign-in throttle, the
// identity providers, SSO transactions, sign-in activity, and the facts about
// people the routes keep asking of the live model (who holds what, who is
// linked to a provider, whether anyone has an account yet).

import { randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import type { EnvSource } from '@tokedex/engine';
import type { ControlApprovalRequestedData, ControlApprovalResolvedData, ControlAuthSucceededMethod, ControlSessionRevokedReason } from '@tokedex/gateway-dashboard/control-events';
import { verifierRoot } from '../../auth/verifier-root.js';
import type { MutationCoordinator } from '../../control-plane/mutation-coordinator.js';
import {
  AccessApiError,
  describeError,
  firstAccountExists,
  type AuthDeniedReasonCode,
  isEntityId,
  type ControlPrincipal,
  type EntityId,
  type RoleAssignment,
  type UserRecord,
} from '../contract/index.js';
import { coordinatorActorFor } from '../coordinator-actor.js';
import type { CoordinatorActor } from '../../control-plane/mutation-coordinator.js';
import type { AccessService } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { createUserActivityStore, type UserActivityStore } from './activity.js';
import type { TrustedProxies } from './client-address.js';
import { isLoopbackHostname, type HttpGuards } from './http-guards.js';
import { liveInviteFloor } from './invites.js';
import { createOidcClient, oidcRedirectUri, type OidcClient } from './oidc/client.js';
import { loadProviders, type OidcProvider } from './oidc/config.js';
import type { Fetcher } from './oidc/network.js';
import { createTransactionStore, oidcTxKey, type TransactionStore } from './oidc/transaction.js';
import { bindPepper, boundHasher, storedPepperVersions, type PepperBinding } from './pepper-binding.js';
import { passwordPepper } from './password-pepper.js';
import { createPasswordHasher, type PasswordHasher, type ScryptParams } from './passwords.js';
import {
  IDENTITY_KINDS,
  IDENTITY_NAMESPACE,
  SETTINGS_ID,
  credentialFromEntity,
  identityRecordId,
  inviteFromEntity,
  linkFromEntity,
  settingsFromBody,
  type IdentitySettings,
  type StoredCredential,
  type StoredIdentityLink,
  type StoredInvite,
} from './records.js';
import type { SessionManager } from './sessions.js';
import { createSignInThrottle, throttleKey, type SignInThrottle } from './throttle.js';
import { SUPER_ROLE } from '../workspaces/index.js';

/**
 * Password and SSO sign-in send a secret over the wire. On a public URL that
 * is plain http to anywhere but this machine, both are refused unless the
 * operator says, with this, that they know.
 */
export const ALLOW_HTTP_SIGN_IN_ENV = 'TOKEDEX_ALLOW_HTTP_SIGN_IN';

export interface IdentityContext {
  readonly service: AccessService;
  readonly sessions: SessionManager;
  readonly guards: HttpGuards;
  /** The env every verifier is computed under, the request path's. */
  readonly env: EnvSource;
  /** Checks the store's binding of this pepper before every verify, and pins it before every hash. */
  readonly hasher: PasswordHasher;
  /**
   * The store's binding of this replica's pepper: committed as the boot's
   * last step, and checked again before a password attempt is admitted to
   * the throttle, so a replica that lost it never counts an attempt against
   * anyone.
   */
  readonly pepper: PepperBinding;
  readonly throttle: SignInThrottle;
  readonly activity: UserActivityStore;
  readonly transactions: TransactionStore;
  readonly txKey: Buffer;
  /** Every configured provider, whether or not SSO can run. */
  readonly providers: readonly OidcProvider[];
  /** The providers SSO runs through; empty while `TOKEDEX_PUBLIC_URL` is unset. */
  readonly clients: ReadonlyMap<string, OidcClient>;
  readonly coordinator: MutationCoordinator | undefined;
  readonly now: () => number;
  readonly warn: (message: string) => void;

  settings(model?: AccessModel): IdentitySettings;
  user(userId: string, model?: AccessModel): UserRecord | undefined;
  assignments(userId: string, model?: AccessModel): readonly RoleAssignment[];
  links(userId: string, model?: AccessModel): readonly StoredIdentityLink[];
  /** A person's credential, read from the store: the snapshot never holds one. */
  readCredential(userId: string): Promise<StoredCredential | undefined>;
  /** An invite, read from the store; undefined for anything that is not an invite id. */
  readInvite(inviteId: string | undefined): Promise<StoredInvite | undefined>;
  /**
   * The invites still live: pending in the store and unexpired, in id order.
   * Read from the first id one of them can have (`liveInviteFloor`), so the
   * read is bounded by the invites of the last `INVITE_MAX_TTL_HOURS`, not by
   * every invite the install has sent.
   */
  liveInvites(): Promise<readonly StoredInvite[]>;
  /**
   * Read into the model every commit another replica made before this call,
   * as the control gate does before it judges a write, so a decision is made
   * on what the store holds rather than on a snapshot up to a poll old.
   * Nothing to read when this replica is the store's only writer. Resolves
   * either way: a read that fails leaves the last snapshot.
   */
  catchUp(): Promise<void>;
  /** Whether bootstrap is over: someone who is not deprovisioned holds the super role, live now (`firstAccountExists`). */
  accountsExist(model?: AccessModel): boolean;
  /** A person with an identity-provider link keeps a local password only as break-glass or by setting. */
  mayHoldPassword(user: UserRecord, model?: AccessModel): boolean;
  /** Whether this person may sign in, or step up, with a password under the current settings. */
  passwordSignInAllowed(user: UserRecord): boolean;
  /** Whether this person can confirm it is them with a password now: they hold one, and may sign in with it. */
  passwordStepUp(user: UserRecord, credential: StoredCredential | undefined): boolean;
  /** The origin links and redirects are built on: the public URL, or the request's own on loopback. */
  origin(c: Context): string;
  /** Refuse a password or SSO sign-in over plain http to a remote address. */
  assertSecureTransport(c: Context): void;
  /** Journal a sign-in; a sign-in the journal cannot record is refused by the caller. */
  signedIn(principal: ControlPrincipal, method: ControlAuthSucceededMethod, providerId?: string): Promise<void>;
  /**
   * Journal a refusal by either gate (`plane`, a sign-in's by default). Not
   * awaited: a journal that cannot record it is logged, and the refusal stands.
   */
  denied(routeTemplate: string, reasonCode: AuthDeniedReasonCode, actor?: CoordinatorActor, plane?: 'auth' | 'control'): void;
  /**
   * Journal a session's end. The session is already over: a journal that
   * cannot record that is logged, and neither keeps it alive nor fails the
   * request.
   */
  sessionRevoked(principal: ControlPrincipal, sessionId: EntityId<'ses'>, reasonCode: ControlSessionRevokedReason): Promise<void>;
  /**
   * Journals a staged change's request or its end, install-scoped. Unlike a
   * session's end, a failure reaches the caller: `local-required` refuses a
   * stage it could not journal.
   */
  approvalRequested(principal: ControlPrincipal, data: ControlApprovalRequestedData): Promise<void>;
  approvalResolved(principal: ControlPrincipal, data: ControlApprovalResolvedData): Promise<void>;
}

export interface IdentityContextOptions {
  readonly service: AccessService;
  readonly sessions: SessionManager;
  readonly guards: HttpGuards;
  readonly trusted: TrustedProxies;
  readonly env: EnvSource;
  readonly coordinator?: MutationCoordinator;
  readonly now: () => number;
  readonly warn: (message: string) => void;
  readonly peer?: (c: Context) => string | undefined;
  /** Test seams: cheap scrypt, a fetch that reaches an in-process provider, and no real sleeping. */
  readonly scrypt?: ScryptParams;
  readonly oidcFetch?: Fetcher;
  readonly sleep?: (ms: number) => Promise<void>;
  /** The replication's catch-up, when other replicas share the access store (`catchUp`). */
  readonly catchUp?: () => Promise<void>;
}

export async function createIdentityContext(options: IdentityContextOptions): Promise<IdentityContext> {
  const { service, sessions, guards, env } = options;
  const root = verifierRoot(env);
  // Once the store holds a password, a missing pepper file is never replaced
  // by a new one; and every replica sharing the store is held to the key the
  // store records for each pepper version (`pepper-binding.ts`).
  const stored = await storedPepperVersions(service.store);
  const pepper = passwordPepper(env, { create: stored.size === 0 });
  const binding = await bindPepper({ store: service.store, ring: pepper, stored, now: options.now, warn: options.warn });
  const hasher = boundHasher(createPasswordHasher({
    pepper,
    ...(options.scrypt === undefined ? {} : { params: options.scrypt, forTests: true }),
  }), binding);
  const throttle = createSignInThrottle({
    ephemeral: service.store.ephemeral,
    key: throttleKey(root),
    trusted: options.trusted,
    // Named after this instance's session cookie, as the SSO transaction's is.
    knownDevice: { name: sessions.cookieName.replace('tokedex_s_', 'tokedex_kd_'), attributes: (c) => sessions.cookieAttributes(c) },
    now: options.now,
    warn: options.warn,
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.peer === undefined ? {} : { peer: options.peer }),
  });
  const providers = loadProviders({ env, warn: options.warn });
  const clients = new Map<string, OidcClient>();
  if (providers.length > 0 && guards.publicUrl === undefined) {
    options.warn(`[tokedex] ${providers.length} identity provider(s) are configured, but single sign-on stays off until TOKEDEX_PUBLIC_URL names the URL browsers use: the provider must redirect back to it.`);
  }
  if (guards.publicUrl !== undefined) {
    for (const provider of providers) {
      clients.set(provider.id, createOidcClient({
        provider,
        redirectUri: oidcRedirectUri(guards.publicUrl.origin, provider.id),
        now: options.now,
        ...(options.oidcFetch === undefined ? {} : { fetch: options.oidcFetch }),
      }));
    }
  }
  // The IdP lock follows the file: an assignment a provider synchronises at
  // every sign-in is that provider's alone to change.
  service.configureIdentity({ providerSync: (providerId) => providers.find((provider) => provider.id === providerId)?.roleMapping.sync });

  const modelOf = (model?: AccessModel): AccessModel => model ?? service.model();

  function links(userId: string, model?: AccessModel): readonly StoredIdentityLink[] {
    return (modelOf(model).identityLinks.get(userId) ?? []).map(linkFromEntity);
  }

  function assignments(userId: string, model?: AccessModel): readonly RoleAssignment[] {
    return modelOf(model).identity.assignments.get(userId) ?? [];
  }

  const context: IdentityContext = {
    service,
    sessions,
    guards,
    env,
    hasher,
    pepper: binding,
    throttle,
    activity: createUserActivityStore(service.store.ephemeral, options.now),
    transactions: createTransactionStore(service.store.ephemeral),
    txKey: oidcTxKey(root),
    providers,
    clients,
    coordinator: options.coordinator,
    now: options.now,
    warn: options.warn,
    settings: (model) => settingsFromBody(modelOf(model).entities.get(identityRecordId(IDENTITY_KINDS.settings, SETTINGS_ID))?.body),
    user: (userId, model) => modelOf(model).identity.users.get(userId),
    assignments,
    links,
    async readCredential(userId) {
      const entity = await service.store.getEntity(IDENTITY_NAMESPACE, IDENTITY_KINDS.credential, userId);
      return entity === undefined || entity.deletedAt !== null ? undefined : credentialFromEntity(entity);
    },
    async readInvite(inviteId) {
      if (inviteId === undefined || !isEntityId('inv', inviteId)) return undefined;
      const entity = await service.store.getEntity(IDENTITY_NAMESPACE, IDENTITY_KINDS.invite, inviteId);
      return entity === undefined || entity.deletedAt !== null ? undefined : inviteFromEntity(entity);
    },
    async liveInvites() {
      // Nothing moves an expired invite out of pending, so the read starts
      // where a live one can begin, and goes to the last page from there.
      const now = options.now();
      const page = 1000;
      const invites: StoredInvite[] = [];
      let afterId = liveInviteFloor(now);
      for (;;) {
        const entities = await service.store.listEntities(IDENTITY_NAMESPACE, IDENTITY_KINDS.invite, { status: 'pending', limit: page, afterId });
        for (const invite of entities.map(inviteFromEntity)) if (now < invite.expiresAt) invites.push(invite);
        if (entities.length < page) return invites;
        afterId = entities[entities.length - 1]!.id;
      }
    },
    catchUp: options.catchUp ?? (async () => undefined),
    accountsExist(model) {
      return firstAccountExists(modelOf(model).identity.users.values(), (userId) => assignments(userId, model), SUPER_ROLE, options.now());
    },
    mayHoldPassword(user, model) {
      if (user.breakGlass || context.settings(model).allowLocalPasswordForSsoUsers) return true;
      return !links(user.id, model).some((link) => link.status === 'linked');
    },
    passwordSignInAllowed(user) {
      const settings = context.settings();
      return (user.breakGlass || (settings.passwordLogin && !settings.ssoRequired)) && context.mayHoldPassword(user);
    },
    passwordStepUp(user, credential) {
      return credential?.password != null && context.passwordSignInAllowed(user);
    },
    origin: (c) => guards.publicUrl?.origin ?? new URL(c.req.url).origin,
    assertSecureTransport(c) {
      const url = new URL(c.req.url);
      const remoteHttp = guards.publicUrl === undefined
        ? url.protocol === 'http:' && !isLoopbackHostname(url.hostname)
        : !guards.publicUrl.https && !guards.publicUrl.loopback;
      if (remoteHttp && env[ALLOW_HTTP_SIGN_IN_ENV] !== '1') {
        throw new AccessApiError('insecure_transport', `password and single sign-on need https; serve the gateway over https (TOKEDEX_PUBLIC_URL), or set ${ALLOW_HTTP_SIGN_IN_ENV}=1 if you accept sending passwords in the clear`);
      }
    },
    async signedIn(principal, method, providerId) {
      if (options.coordinator === undefined) return;
      await options.coordinator.recordSecurityEvent({
        eventType: 'control.auth.succeeded',
        source: 'control_http',
        actor: coordinatorActorFor(principal),
        method,
        ...(providerId === undefined ? {} : { providerId }),
        requestId: randomUUID(),
      });
    },
    denied(routeTemplate, reasonCode, actor, plane = 'auth') {
      void options.coordinator?.recordSecurityEvent({ eventType: 'control.auth.denied', source: 'control_http', routeTemplate, reasonCode, ...(actor === undefined ? {} : { actor }) })
        .catch((error: unknown) => options.warn(`[tokedex] a ${plane === 'auth' ? 'sign-in' : 'control-plane'} refusal could not be journaled: ${describeError(error)}`));
    },
    async approvalRequested(principal, data) {
      await options.coordinator?.recordSecurityEvent({ eventType: 'control.approval.requested', source: 'control_http', actor: coordinatorActorFor(principal), data, requestId: randomUUID() });
    },
    async approvalResolved(principal, data) {
      await options.coordinator?.recordSecurityEvent({ eventType: 'control.approval.resolved', source: 'control_http', actor: coordinatorActorFor(principal), data, requestId: randomUUID() });
    },
    async sessionRevoked(principal, sessionId, reasonCode) {
      await options.coordinator?.recordSecurityEvent({ eventType: 'control.session.revoked', source: 'control_http', actor: coordinatorActorFor(principal), sessionId, reasonCode, requestId: randomUUID() })
        .catch((error: unknown) => options.warn(`[tokedex] a session revocation could not be journaled: ${describeError(error)}`));
    },
  };
  return context;
}

/** The entity reference a mutation prefetches for a user's credential. */
export function credentialRef(userId: string): { readonly namespace: string; readonly kind: string; readonly id: string } {
  return { namespace: IDENTITY_NAMESPACE, kind: IDENTITY_KINDS.credential, id: userId };
}

export function inviteRef(inviteId: string): { readonly namespace: string; readonly kind: string; readonly id: string } {
  return { namespace: IDENTITY_NAMESPACE, kind: IDENTITY_KINDS.invite, id: inviteId };
}
