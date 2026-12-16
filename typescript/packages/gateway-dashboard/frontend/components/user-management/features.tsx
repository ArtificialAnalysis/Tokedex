// User management on this gateway, and who is signed in: the features
// document (identity tier, workspace flags), the principal's permissions,
// and the step-up every sensitive action may need. Every tier-dependent
// element reads this, so progressive disclosure has one source.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  authRequests,
  controlRequests,
  disclosureFor,
  grantsDigest,
  meAllows,
  meHolds,
  navFor,
  parseCatalogueModels,
  parseKeySetupEfforts,
  parseProfile,
  parseSessionEstablished,
  readSessionContext,
  signInErrorMessage,
  withKeySetupEfforts,
  withoutKeySetupEfforts,
  type Disclosure,
  type NavEntryDescriptor,
  type PermissionResource,
} from '../../../src/user-management/shared.js';
import type {
  AuthConfigView,
  CatalogueModelView,
  FeaturesView,
  IdentityTier,
  MeView,
  PrincipalSummary,
  ProfileView,
} from '../../../src/user-management/shared-dto.js';
import { ALL_WORKSPACES } from '../../../src/user-management/workspaces.js';
import { useGateway, type UserManagementSession } from '../gateway.js';
import { authFetch, startSso } from './auth-fetch.js';
import { Modal } from './modal.js';
import { PasswordInput } from './password-field.js';
import { clearStepUpPending, rememberStepUpPending, retryAfterStepUp, stepUpMethods } from './step-up.js';
import { useWorkspaceScope } from './workspace-scope.js';
import { QualificationDeviceApproval } from './qualification-device.js';
import { CliSignInApproval } from './cli-sign-in.js';
import { StagedChangeApproval } from './approve.js';

export interface UserManagementValue {
  readonly config: AuthConfigView;
  readonly principal: PrincipalSummary;
  readonly features: FeaturesView | null;
  readonly me: MeView | null;
  /** What `/me` grants, as a string that changes with them (`grantsDigest`): a read whose reply says what the reader may do is read again when it does (`useCapabilityRead`). */
  readonly grants: string;
  /** Why the features document or the principal could not be read, or empty: shown with a retry (`refresh`). */
  readonly loadError: string;
  /** Solo until the features document says otherwise: the tier that discloses least. */
  readonly tier: IdentityTier;
  readonly disclosure: Disclosure;
  can(permission: string): boolean;
  /** Whether it holds `permission` install-wide: a link to a list served only to unscoped readers asks this, not `can`. */
  canInstallWide(permission: string): boolean;
  /** Whether it holds `permission` over one key or person, as the gateway judges it: a control that acts on one asks this, not `can`. */
  allows(permission: string, resource: PermissionResource): boolean;
  refresh(): void;
  /** Run an action; if the gateway asks for a fresh sign-in, confirm it and run it once more. */
  withStepUp<T>(run: () => Promise<T>): Promise<T>;
  /**
   * Ask "Confirm it's you" and nothing more: it resolves once a password
   * confirms it, and rejects on cancel. A confirmation through an identity
   * provider leaves the page, so it never resolves.
   */
  confirmIdentity(): Promise<void>;
  /**
   * The catalogue's models, read once per session and again on focus. `fresh`
   * reads again now: after a provider credential changes, which changes what
   * is callable.
   */
  catalogue(fresh?: boolean): Promise<readonly CatalogueModelView[]>;
  /**
   * The catalogue as one inference key's setups read it, with the setup
   * efforts its own providers, workspace and credentials reach. Read again
   * on each call, so a change to any of them shows the next time a setup
   * opens; a failed read leaves the catalogue as it is.
   */
  keyCatalogue(keyId: string): Promise<readonly CatalogueModelView[]>;
  /** Calls `listener` each time `catalogue(true)` reads again; answers the unsubscribe. */
  onCatalogueRead(listener: () => void): () => void;
  readonly session: UserManagementSession;
}

const Context = createContext<UserManagementValue | null>(null);

/** Null on a gateway without user management (the Python and Rust gateways): every caller keeps its master-key behaviour. */
export function useUserManagement(): UserManagementValue | null {
  return useContext(Context);
}

/** For the user-management pages, which render only with it on. */
export function useRequiredUserManagement(): UserManagementValue {
  const value = useContext(Context);
  if (value === null) throw new Error('user management is off');
  return value;
}

/**
 * The sidebar's entries for this principal, linked to the selected workspace
 * and judged in it; Home's feature cards link only where these lead. With
 * every workspace selected, a workspace page is shown to whoever holds its
 * permission anywhere, and Settings is the organisation's policies.
 */
export function useNavEntries(): readonly NavEntryDescriptor[] {
  const um = useRequiredUserManagement();
  const scope = useWorkspaceScope();
  const scopeId = scope?.id ?? null;
  return useMemo(() => {
    const me = um.me;
    return navFor({
      userManagement: {
        principal: um.principal.kind,
        permissions: um.principal.kind === 'master' ? 'all' : new Set(me?.permissions ?? []),
        installPermissions: um.principal.kind === 'master' ? 'all' : new Set(me?.installPermissions ?? []),
        scope:
          scopeId === null
            ? null
            : {
                id: scopeId,
                allowsHere: (permission) => (scopeId === ALL_WORKSPACES ? meHolds(me, permission) : meAllows(me, permission, { workspaceId: scopeId, userId: me?.id ?? null })),
              },
      },
    });
  }, [um.principal.kind, um.me, scopeId]);
}

/** Whether the catalogue is still being read, was read (possibly empty), or could not be read. */
export type CatalogueState =
  | { readonly status: 'loading' }
  | { readonly status: 'loaded'; readonly rows: readonly CatalogueModelView[] }
  | { readonly status: 'unavailable' };

/**
 * The catalogue as it is read, keeping a failed read apart from an empty one.
 * With a key, as that key's setups read it (`keyCatalogue`).
 */
export function useCatalogue(keyId: string | null = null): CatalogueState {
  const um = useUserManagement();
  const [read, setRead] = useState<CatalogueRead>({ keyId, state: { status: 'loading' } });
  // A provider connected meanwhile reads the catalogue again: the view follows it, keeping what it shows until then.
  const [generation, setGeneration] = useState(0);
  useEffect(() => um?.onCatalogueRead(() => setGeneration((value) => value + 1)), [um]);
  useEffect(() => {
    let live = true;
    if (um === null) return;
    (keyId === null ? um.catalogue() : um.keyCatalogue(keyId)).then(
      (rows) => live && setRead({ keyId, state: { status: 'loaded', rows } }),
      () => live && setRead({ keyId, state: { status: 'unavailable' } }),
    );
    return () => {
      live = false;
    };
  }, [um, keyId, generation]);
  return catalogueForKey(read, keyId);
}

/** The latest catalogue read, and the key it was read for (null: none). */
export interface CatalogueRead {
  readonly keyId: string | null;
  readonly state: CatalogueState;
}

/**
 * What a setup for `keyId` renders from the latest read, decided as it renders.
 * Another key's read never stands for this one: until this key's own read
 * settles, its setups take what every member shares.
 */
export function catalogueForKey(read: CatalogueRead, keyId: string | null): CatalogueState {
  if (read.keyId === keyId || read.state.status !== 'loaded') return read.state;
  return { status: 'loaded', rows: withoutKeySetupEfforts(read.state.rows) };
}

/** The catalogue's models once they are read; null while loading, and empty when it could not be read. */
export function useCatalogueModels(): readonly CatalogueModelView[] | null {
  const state = useCatalogue();
  return state.status === 'loading' ? null : state.status === 'loaded' ? state.rows : [];
}

interface PendingStepUp {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

export function UserManagementProvider({ session, theme, children }: { session: UserManagementSession; theme: string; children: ReactNode }) {
  const { request, ready } = useGateway();
  const [features, setFeatures] = useState<FeaturesView | null>(null);
  const [me, setMe] = useState<MeView | null>(null);
  const [loadError, setLoadError] = useState('');
  const [revision, setRevision] = useState(0);
  const [stepUp, setStepUp] = useState<PendingStepUp | null>(null);
  const [deviceApproval, setDeviceApproval] = useState(false);
  useEffect(() => { setDeviceApproval(new URLSearchParams(window.location.search).get('qualification-device') === '1'); }, []);
  // `tdx auth login` sends the person here; the page stands alone, like the device approval.
  const [cliSignIn, setCliSignIn] = useState(false);
  useEffect(() => { setCliSignIn(window.location.pathname.replace(/\/$/u, '') === '/cli-sign-in'); }, []);
  // A change a person's token staged is approved on a page of its own too.
  const [stagedApproval, setStagedApproval] = useState(false);
  useEffect(() => { setStagedApproval(window.location.pathname.replace(/\/$/u, '') === '/approve'); }, []);
  const catalogueCache = useRef<Promise<readonly CatalogueModelView[]> | null>(null);
  const catalogueListeners = useRef(new Set<() => void>());
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!ready) return;
    const abort = new AbortController();
    catalogueCache.current = null;
    void readSessionContext((spec) => request(spec, abort.signal)).then((reads) => {
      if (abort.signal.aborted) return;
      // A read that fails keeps what an earlier one found.
      if (reads.features !== null) setFeatures(reads.features);
      if (reads.me !== null) setMe(reads.me);
      setLoadError(reads.error);
    });
    return () => abort.abort();
  }, [ready, request, revision, session.principal.id, session.principal.kind]);

  // A person invited, a provider configured or a role changed elsewhere
  // changes what this page should disclose; reading again on focus is cheap.
  // A change to the reader's own grants also reads again what the gateway
  // said they may do (`useCapabilityRead`).
  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);

  const grants = useMemo(() => grantsDigest(me), [me]);
  const can = useCallback((permission: string) => meHolds(me, permission), [me]);
  const canInstallWide = useCallback((permission: string) => meHolds(me, permission, 'install'), [me]);
  const allows = useCallback((permission: string, resource: PermissionResource) => meAllows(me, permission, resource), [me]);

  const confirmIdentity = useCallback(() => new Promise<void>((resolve, reject) => setStepUp({ resolve, reject })), []);
  const withStepUp = useCallback(<T,>(run: () => Promise<T>): Promise<T> => retryAfterStepUp(run, confirmIdentity), [confirmIdentity]);

  const tier = features?.identityTier ?? 'solo';
  const value = useMemo<UserManagementValue>(() => {
    const catalogue = (fresh = false) => {
      if (fresh) catalogueCache.current = null;
      const cached = catalogueCache.current;
      if (cached !== null) return cached;
      const read = request(controlRequests.catalogueModels()).then(parseCatalogueModels);
      catalogueCache.current = read;
      // A failed read is not remembered: the next caller tries again.
      read.catch(() => {
        if (catalogueCache.current === read) catalogueCache.current = null;
      });
      if (fresh) for (const listener of catalogueListeners.current) listener();
      return read;
    };
    return {
      config: session.config,
      principal: session.principal,
      features,
      me,
      grants,
      loadError,
      tier,
      disclosure: disclosureFor(tier),
      can,
      canInstallWide,
      allows,
      refresh,
      withStepUp,
      confirmIdentity,
      session,
      catalogue,
      async keyCatalogue(keyId) {
        const [rows, efforts] = await Promise.all([
          catalogue(),
          request(controlRequests.keySetupEfforts(keyId)).then(parseKeySetupEfforts, () => null),
        ]);
        return withKeySetupEfforts(rows, efforts);
      },
      onCatalogueRead(listener) {
        catalogueListeners.current.add(listener);
        return () => {
          catalogueListeners.current.delete(listener);
        };
      },
    };
  }, [session, features, me, grants, loadError, tier, can, canInstallWide, allows, refresh, withStepUp, confirmIdentity, request]);

  return (
    <Context.Provider value={value}>
      {deviceApproval ? <QualificationDeviceApproval theme={theme} /> : cliSignIn ? <CliSignInApproval theme={theme} /> : stagedApproval ? <StagedChangeApproval theme={theme} /> : children}
      {stepUp !== null && (
        <StepUpDialog
          onDone={() => {
            stepUp.resolve();
            setStepUp(null);
          }}
          onCancel={() => {
            stepUp.reject(new Error('Cancelled: the change needs you to confirm it is you.'));
            setStepUp(null);
          }}
        />
      )}
    </Context.Provider>
  );
}

/**
 * "Confirm it's you": a person re-enters their password (or signs in again
 * through their provider), the master key's session pastes the key again.
 * Either re-issues the session, whose new CSRF token the shell adopts. A
 * management key's session never steps up. A person whose password cannot
 * sign them in (`stepUpByPassword`) is offered only the providers they are
 * linked to.
 */
function StepUpDialog({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const { session } = useRequiredUserManagement();
  const { request } = useGateway();
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const kind = session.principal.kind;
  // Undefined while it is read; null when it could not be, which offers every method.
  const [profile, setProfile] = useState<ProfileView | null | undefined>(kind === 'user' ? undefined : null);
  useEffect(() => {
    if (kind !== 'user') return;
    const abort = new AbortController();
    request(controlRequests.profile(), abort.signal).then(
      (json) => !abort.signal.aborted && setProfile(parseProfile(json)),
      () => !abort.signal.aborted && setProfile(null),
    );
    return () => abort.abort();
  }, [kind, request]);
  const methods = stepUpMethods(profile ?? null, session.config.methods);
  const reading = profile === undefined;
  const withPassword = kind !== 'user' || (!reading && methods.password);
  const providers = kind === 'user' && !reading ? methods.providers : [];
  /** Leave for the provider, noting the session this page rides, so what comes back is said to it alone. */
  async function confirmThrough(provider: { readonly id: string; readonly displayName: string }) {
    setError('');
    clearStepUpPending();
    try {
      const current = await authFetch(authRequests.session());
      const { principal, session: view } = parseSessionEstablished(current.json);
      if (current.ok && principal !== null && view !== null) {
        rememberStepUpPending({ sessionId: view.id, principalKind: principal.kind, principalId: principal.id, provider: provider.displayName, stepUpUntil: view.stepUpUntil, startedAt: Date.now() });
      }
    } catch {
      // Unnoted, whatever comes back is shown to nobody; the confirmation itself still works.
    }
    const problem = await startSso(provider.id, 'reauth', { csrfToken: session.csrfToken(), returnTo: window.location.pathname + window.location.search });
    if (problem === null) return;
    clearStepUpPending();
    setError(problem);
  }
  async function confirm() {
    if (pending || secret === '' || !withPassword) return;
    setPending(true);
    setError('');
    try {
      const reply = await authFetch(kind === 'user' ? authRequests.passwordReauth(secret) : authRequests.exchange(secret), session.csrfToken());
      if (!reply.ok) {
        const code = reply.error.code;
        setError(code === 'invalid_credentials' ? (kind === 'user' ? 'That password is not right.' : 'That key is not right.') : signInErrorMessage(code, { retryAfterSeconds: reply.error.retryAfterSeconds }));
        return;
      }
      session.adopt(parseSessionEstablished(reply.json));
      setSecret('');
      onDone();
    } catch {
      setError('The gateway could not be reached. Try again.');
    } finally {
      setPending(false);
    }
  }
  return (
    <Modal
      title="Confirm it's you"
      subtitle="This change needs a recent sign-in."
      onClose={onCancel}
      footer={
        kind === 'management_key' || (kind === 'user' && !reading && !withPassword) ? (
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            {kind === 'management_key' ? 'Close' : 'Cancel'}
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={pending}>
              Cancel
            </button>
            <button type="submit" form="step-up-form" className="btn btn-primary" disabled={pending || reading || secret === ''}>
              {pending ? 'Checking…' : 'Confirm'}
            </button>
          </>
        )
      }
    >
      {kind === 'management_key' ? (
        <p className="notice">An admin key's session cannot confirm this. Sign in as a person, or with the master key, to make this change.</p>
      ) : (
        <form
          id="step-up-form"
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void confirm();
          }}
        >
          {reading && (
            <p className="notice" role="status">
              Checking how you sign in…
            </p>
          )}
          {withPassword && (
            <div className="field">
              <label className="field-label" htmlFor="step-up-secret">
                {kind === 'user' ? 'Your password' : 'Master key'}
              </label>
              {kind === 'user' ? (
                <PasswordInput id="step-up-secret" autoComplete="current-password" value={secret} onChange={setSecret} />
              ) : (
                <input id="step-up-secret" className="input" type="password" autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} />
              )}
            </div>
          )}
          {kind === 'user' && !reading && !withPassword && providers.length === 0 && (
            <p className="notice">
              {profile?.kind === 'user' && profile.hasPassword ? 'Password sign-in is off for your account' : 'Your account has no password'}, and none of the identity providers it is linked to is set up on this gateway, so you
              cannot confirm it's you here. Ask an administrator for help.
            </p>
          )}
          {providers.length > 0 && (
            <div className="stack-tight">
              <span className="notice">
                {withPassword
                  ? 'Or confirm through your identity provider. You come back to this page, and make the change again.'
                  : `Your account signs in through ${providers.map((provider) => provider.displayName).join(' or ')}, so confirm it's you there. You come back to this page, and make the change again.`}
              </span>
              {providers.map((provider) => (
                <button
                  key={provider.id}
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void confirmThrough(provider)}
                >
                  Continue with {provider.displayName}
                </button>
              ))}
            </div>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
