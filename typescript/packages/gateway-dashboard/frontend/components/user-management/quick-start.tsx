// Home's quick start, three steps from a fresh install to a traced, costed
// request: connect a provider by pasting its key, run one command, open what
// it did. Each step's state is read from the gateway
// (`../../../src/quick-start.ts` decides), and the provider list is read
// again every few seconds while someone is looking, so a provider connected
// anywhere else (the Providers page, or the gateway's environment) ticks the
// first step on its own. Below it, a card that cannot be hidden points a
// coding agent at the gateway with the same key.

import Link from 'next/link';
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { CODING_AGENTS, CODING_AGENT_LABELS, KEY_VARIABLE, shellQuote, type CodingAgentId } from '../../../src/agent-configs.js';
import * as client from '../../../src/client.js';
import { preferredConcreteModel } from '../../../src/model-choice.js';
import {
  QUICK_START_TAG,
  anyProviderConfigured,
  callableModelsText,
  connectedProvidersText,
  featuredProvidersText,
  firstRequestSummary,
  ownQuickStartKey,
  quickStartCommand,
  quickStartModel,
  quickStartTarget,
  quickStartAgentReady,
  quickStartGrant,
  quickStartHiddenKey,
  quickStartKeyDraft,
  quickStartProviders,
  quickStartResetKey,
  quickStartResetPoint,
  providerState,
  type ProviderState,
  type QuickStartProvider,
} from '../../../src/quick-start.js';
import type { CallSummary } from '../../../src/observability-dto.js';
import { ONE_CLICK_KEY_EXPIRY, controlRequests, firstKeyMode, parseKeyList, parseMintedKey, requestHref, scopedHref } from '../../../src/user-management/shared.js';
import type { KeyView } from '../../../src/user-management/shared-dto.js';
import { keyWorkspaceId, mayCreateKey, mintAdjustedNote, parseKeyPreview, parseWorkspaceAvailability, workspacesRequests, type KeyPreviewView } from '../../../src/user-management/workspaces.js';
import { AgentMark } from '../agent-icons.js';
import { Drawer, readPreference, writePreference } from '../common.js';
import { HttpError, useGateway } from '../gateway.js';
import { HighlightedCode } from '../highlighted-code.js';
import { AgentSetupFor, AgentTiles } from './agent-setup.js';
import { CopyButton, copyText } from './copy-button.js';
import { FirstKeyWorkspacePicker } from './create-key-drawer.js';
import { useCatalogue, useRequiredUserManagement } from './features.js';
import { FirstRequestStep, useFirstRequest, watchWhileLooking } from './first-request.js';
import { useQueryState } from './page.js';
import { FixLinkContext, fixReaderOf } from '../failure-help.js';
import { useWorkspaceScope } from './workspace-scope.js';
import { useAction, useCapabilityRead } from './use-loaded.js';
import { firstKeyDefaults, useWorkspacesData, workspaceNameOf } from './workspaces/data.js';

// ── The token of the key the quick start made ────────────────────────────────

interface HeldToken {
  readonly keyId: string;
  readonly token: string;
  readonly workspace: string;
  readonly session: AbortSignal;
}

type QuickStartSession = { readonly id: number; readonly signal: AbortSignal };
type TokenState = [HeldToken | null, (held: HeldToken | null) => void];
const TokenContext = createContext<{ session: QuickStartSession | null; state: TokenState } | null>(null);

function useQuickStartSignal() {
  const { authSignal } = useGateway();
  return useContext(TokenContext)?.session?.signal ?? authSignal;
}

/**
 * Holds the quick-start key's token in memory for the session, so leaving
 * Home and coming back keeps the command whole. Never stored: a reload,
 * signing out or another session forgets it, as the shown-once secret it is.
 */
export function QuickStartTokenProvider({ session, children }: { session: QuickStartSession | null; children: ReactNode }) {
  const authSignal = session?.signal;
  const scope = useWorkspaceScope();
  const state = useState<HeldToken | null>(null);
  const [, setHeld] = state;
  useLayoutEffect(() => {
    setHeld(null);
    const forget = () => setHeld(null);
    authSignal?.addEventListener('abort', forget);
    return () => authSignal?.removeEventListener('abort', forget);
  }, [authSignal, scope?.id]);
  return <TokenContext.Provider value={{ session, state }}>{children}</TokenContext.Provider>;
}

function useHeldToken(): TokenState {
  const value = useContext(TokenContext);
  const fallback = useState<HeldToken | null>(null);
  return value?.state ?? fallback;
}

// ── Reads ────────────────────────────────────────────────────────────────────

/** The credential listing, read again while someone looks until a provider is configured. */
function useCredentialBindings(enabled: boolean, watch: boolean): { readonly bindings: readonly client.KeyView[] | null; readonly error: string; reload(): void } {
  const { request } = useGateway();
  const [bindings, setBindings] = useState<readonly client.KeyView[] | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    request(client.listKeysRequest(), abort.signal)
      .then(client.parseKeys)
      .then(
        (read) => {
          if (abort.signal.aborted) return;
          setBindings(read);
          setError('');
        },
        (e: unknown) => {
          // A gateway restarting refuses for a moment; the next look reads again.
          if (!abort.signal.aborted) setError(e instanceof Error ? e.message : String(e));
        },
      );
    return () => abort.abort();
  }, [enabled, revision, request]);
  // Once a provider is configured there is nothing left to watch for.
  const settled = bindings !== null && anyProviderConfigured(bindings);
  useEffect(() => {
    if (!enabled || !watch || settled) return;
    const watcher = watchWhileLooking({ window, document }, reload, () => undefined);
    return () => watcher.stop();
  }, [enabled, watch, settled, reload]);
  return { bindings, error, reload };
}

/**
 * How many models the gateway can call now, for a reader who cannot see the
 * credentials: the catalogue lists a model only once a provider serves it.
 * Read again while someone looks, until one is. `undefined` if it cannot be read.
 */
function useCallableModels(enabled: boolean, watch: boolean): number | null | undefined {
  const um = useRequiredUserManagement();
  const { catalogue } = um;
  const [count, setCount] = useState<number | null | undefined>(null);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    // After the first read, read the gateway again rather than the cached catalogue, so a provider connected meanwhile shows.
    catalogue(revision > 0).then(
      (models) => {
        if (live) setCount(models.length);
      },
      () => {
        if (live) setCount((current) => (current === null ? undefined : current));
      },
    );
    return () => {
      live = false;
    };
  }, [enabled, revision, catalogue]);
  // Once a model is callable there is nothing left to watch for.
  const settled = typeof count === 'number' && count > 0;
  useEffect(() => {
    if (!enabled || !watch || settled) return;
    const watcher = watchWhileLooking({ window, document }, reload, () => undefined);
    return () => watcher.stop();
  }, [enabled, watch, settled, reload]);
  return enabled ? count : undefined;
}

// ── The card ─────────────────────────────────────────────────────────────────

export function QuickStart() {
  const scope = useWorkspaceScope();
  const um = useRequiredUserManagement();
  const session = useContext(TokenContext)?.session;
  if (session === null || session?.signal.aborted || (scope && !scope.settled)) return null;
  return <ScopedStart key={JSON.stringify([session?.id, scope?.id, um.principal.kind, um.principal.id])} selected={scope?.id ?? null} />;
}

function ScopedStart({ selected }: { selected: string | null }) {
  const um = useRequiredUserManagement();
  const [place, setPlace] = useState<string | null>(null);
  const initial = quickStartTarget(selected, firstKeyDefaults(um.me, um.features, null, selected));
  const places = initial.defaults?.choose;
  const { workspace, defaults } = places && place
    ? quickStartTarget(place, firstKeyDefaults(um.me, um.features, place, selected))
    : initial;
  return <WorkspaceStart key={workspace} workspace={workspace} defaults={defaults} places={places} place={place} setPlace={setPlace} />;
}

function WorkspaceStart({ workspace, defaults, places, place, setPlace }: {
  workspace: string | null;
  defaults: ReturnType<typeof firstKeyDefaults>;
  places: QuickStartMint['places'];
  place: string | null;
  setPlace(place: string | null): void;
}) {
  const um = useRequiredUserManagement();
  const { request, sendInference } = useGateway();
  const authSignal = useQuickStartSignal();
  const titleId = useId();
  const hiddenKey = quickStartHiddenKey(um.principal);
  const [hidden, setHidden] = useState(() => readPreference<boolean>(hiddenKey, false));
  // Set by Reset: keys made before it are not this run's, and only this run's own key finishes it.
  const resetKey = `${quickStartResetKey(um.principal)}:${workspace}`;
  const [resetAt, setResetAt] = useState(() => {
    const saved = readPreference<unknown>(resetKey, null);
    return typeof saved === 'string' && Number.isFinite(Date.parse(saved)) ? saved : null;
  });
  // The key the last Reset left behind, still working, named until the next one is made.
  const [earlierKey, setEarlierKey] = useState<KeyView | null>(null);
  const readsCredentials = um.canInstallWide('credentials.read');
  const managesCredentials = um.canInstallWide('credentials.manage');
  const readsCatalogue = um.can('catalogue.read');
  const mintable = um.me !== null && firstKeyMode(um.me) === 'direct';
  const readsRequests = um.can('usage.read') || um.canInstallWide('traces.read');

  // The key this person's quick start made, found again by its tag and its maker: the newest, unless a reset came after it.
  const [quickKey, setQuickKey] = useState<KeyView | null | undefined>(undefined);
  const [madeHere, setMadeHere] = useState(false);
  const [held, setHeld] = useHeldToken();
  // One read for the view, shared by every harness its agent card opens; a new quick-start key reads again.
  const catalogue = useCatalogue(quickKey?.id ?? null);
  const [readFailed, setReadFailed] = useState(false);
  const readsKeys = um.can('inference_keys.read');
  const findKey = useCallback(async (signal?: AbortSignal) => {
    if (!workspace || !readsKeys) return null;
    const owner = um.principal.kind === 'user' ? { owner: 'self' } : {};
    const spec = controlRequests.keys('inference', { ...owner, workspaceId: workspace, tag: QUICK_START_TAG, status: 'active', limit: 200 });
    const list = parseKeyList(await request(spec, signal));
    const keys = list.data.filter((key) => keyWorkspaceId(key.owner) === workspace);
    const found = ownQuickStartKey(keys, { kind: um.principal.kind, id: um.principal.id }, resetAt);
    if (!found && list.next) throw new Error('Review the remaining API keys before continuing.');
    return found;
  }, [workspace, readsKeys, request, um.principal.kind, um.principal.id, resetAt]);
  useEffect(() => {
    if (!um.me) return;
    const abort = new AbortController();
    void findKey(abort.signal).then(
      (key) => { if (!abort.signal.aborted) setQuickKey(key); },
      () => { if (!abort.signal.aborted) setReadFailed(true); },
    );
    return () => abort.abort();
  }, [findKey, um.me === null]);

  const first = useFirstRequest(hidden ? null : (quickKey?.id ?? null), madeHere);
  // Only a request with this person's own quick-start key finishes their steps: someone else's request is not theirs.
  const servedCall = first.status?.kind === 'served' ? first.status.call : null;
  const requestDone = servedCall !== null;

  const credentials = useCredentialBindings(readsCredentials && !hidden, !requestDone);
  const providers = credentials.bindings === null ? null : quickStartProviders(credentials.bindings);
  // Without the credentials, the models the gateway can call tell whether a provider is connected.
  const callableModels = useCallableModels(!readsCredentials && readsCatalogue && !hidden, !requestDone);
  const provider = providerState({ requestDone, bindings: readsCredentials ? credentials.bindings : undefined, callableModels: readsCredentials ? undefined : callableModels });
  const providerDone = provider === 'connected';

  const availability = useCapabilityRead(workspace && um.can('workspaces.read') ? workspacesRequests.availability(workspace) : null, parseWorkspaceAvailability);
  const routes = availability.value?.workspaceId === workspace ? availability.value : null;
  const issuance = useQuickStartMint(quickKey, readFailed, defaults, findKey, (key, token) => {
    setQuickKey(key);
    if (workspace && token) setHeld({ keyId: key.id, token, workspace, session: authSignal });
    setMadeHere(token !== null);
  });
  const mint = { ...issuance, places, place, setPlace };
  const grant = mint.preview && quickStartGrant(mint.preview);
  const templateModel = routes && catalogue.status === 'loaded'
    ? quickStartModel(catalogue.rows, routes, quickKey ?? grant ?? { allowedModels: null, allowedProviders: null })
    : availability.failed || catalogue.status === 'unavailable' ? undefined : null;
  const offered = (mintable || readsCredentials) && !hidden;
  // The harness whose setup is open, in the address so it survives a reload and can be linked.
  const query = useQueryState();
  const opened = query.get('agent');
  const openAgent = (CODING_AGENTS as readonly string[]).includes(opened) ? (opened as CodingAgentId) : null;
  useLayoutEffect(() => {
    if (held && workspace && held.workspace !== workspace) setHeld(null);
  }, [held, workspace, setHeld]);
  const heldToken = held !== null && held.workspace === workspace && held.session === authSignal && !authSignal.aborted && quickKey !== null && quickKey !== undefined && held.keyId === quickKey.id ? held.token : null;
  // Held back only when no provider is known to be connected; a reader who cannot tell is not held back.
  const enabled = provider === 'connected' || provider === 'unknown';
  const waiting = provider === 'none' ? (managesCredentials ? 'Connect a provider first.' : 'Waiting for an administrator to connect a provider.') : null;
  const done = providerDone && requestDone;
  // Both entry points share the same workspace preview and pending action.
  const agents = (
    <AgentCard
      open={openAgent}
      onOpen={(agent) => query.set({ agent })}
      onClose={() => query.set({ agent: '' })}
      setupFor={(agent) => (
        <AgentSetupFor
          key={agent}
          agent={agent}
          catalogue={catalogue}
          token={heldToken}
          allowedModels={quickKey?.allowedModels ?? null}
          keyPanel={<QuickStartKeyPanel
            agent={agent}
            quickKey={quickKey}
            held={heldToken}
            issuedByAdministrator={!mintable || !defaults || places?.length === 0}
            mint={mint}
            enabled={(hidden || enabled) && catalogue.status === 'loaded' && !!routes && !!grant &&
              quickStartAgentReady(agent, catalogue.rows, routes, grant)}
            waiting={waiting}
          />}
        />
      )}
    />
  );
  if (!offered) return <>
    {hidden && (mintable || readsCredentials) && (
      <button type="button" className="btn btn-secondary" onClick={() => {
        writePreference(hiddenKey, false);
        setHidden(false);
      }}>Show Quick start</button>
    )}
    {agents}
  </>;
  return (
    <>
    <section className="um-card quick-start" aria-labelledby={titleId}>
      <div className="quick-start-head">
        <h3 id={titleId}>{done ? "You're set up" : 'Quick start'}</h3>
        <span className="row">
          {(done || (mintable && quickKey && !heldToken)) && (
            <button
              type="button"
              className="btn btn-ghost"
              title="Go through the quick start again, with a new key"
              onClick={() => {
                // Nothing on the gateway changes: a connected provider stays connected, and the earlier key keeps working.
                const point = quickStartResetPoint(quickKey ?? null, servedCall);
                writePreference(resetKey, point);
                setResetAt(point);
                setEarlierKey(quickKey ?? null);
                setQuickKey(undefined);
                setHeld(null);
                setMadeHere(false);
              }}
            >
              Reset
            </button>
          )}
          {/* Offered unfinished too: a quick start someone cannot or need not finish is theirs to put away. */}
          <button
            type="button"
            className="btn btn-ghost"
            title="Hide Quick start in this browser"
            onClick={() => {
              writePreference(hiddenKey, true);
              setHidden(true);
            }}
          >
            Hide
          </button>
        </span>
      </div>
      {!done && <p className="notice">Three steps to your first request through the gateway, with its tokens and cost.</p>}
      {earlierKey !== null && earlierKey.id !== quickKey?.id && (
        <p className="notice">
          The earlier Quick start key still works: revoke it if you no longer need it.{' '}
          {/* In the workspace the key is in, so the selector follows it there. */}
          <Link className="doc-link" href={scopedHref(`/api-keys/?key=${encodeURIComponent(earlierKey.id)}`, earlierKey.owner.workspaceId)}>
            Open that key
          </Link>
        </p>
      )}
      <FixLinkContext.Provider value={PageLink}>
      <ol className="checklist">
        <ProviderStep
          done={providerDone}
          state={provider}
          callableModels={callableModels}
          readsCatalogue={readsCatalogue}
          readsCredentials={readsCredentials}
          managesCredentials={managesCredentials}
          providers={providers}
          error={credentials.error}
          onSaved={() => {
            credentials.reload();
            availability.reload();
            void um.catalogue(true).catch(() => undefined);
          }}
        />
        <CommandStep
          enabled={enabled}
          waiting={waiting}
          mintable={mintable && !!defaults}
          quickKey={quickKey}
          held={heldToken}
          servedCall={servedCall}
          first={first}
          readsRequests={readsRequests}
          mint={mint}
          templateModel={templateModel}
          onReload={() => {
            availability.reload();
            void um.catalogue(true).catch(() => undefined);
          }}
          chooseModel={async (token) => {
            const response = await sendInference(client.listModelsRequest(), token, authSignal);
            if (!response.ok || authSignal.aborted) return undefined;
            const rows = client.parseModels(await response.json());
            return preferredConcreteModel(client.playgroundModelCandidates(rows, 'chat'));
          }}
        />
        <TraceStep call={servedCall} readsRequests={readsRequests} />
      </ol>
      </FixLinkContext.Provider>
    </section>
    {agents}
    </>
  );
}

/**
 * Home's "Connect your coding agent", under the quick start or on its own:
 * always shown, every harness a tile that opens its setup in a drawer.
 */
function AgentCard({ open, onOpen, onClose, setupFor }: {
  open: CodingAgentId | null;
  onOpen(agent: CodingAgentId): void;
  onClose(): void;
  setupFor(agent: CodingAgentId): ReactNode;
}) {
  const titleId = useId();
  return (
    <section className="um-card home-agents" aria-labelledby={titleId}>
      <div className="home-agents-head">
        <h3 id={titleId}>Connect your coding agent</h3>
        <p className="notice">Point Claude Code, Codex, Copilot, Cursor or another agent at this gateway: every request it makes is traced and costed here.</p>
      </div>
      <AgentTiles onOpen={onOpen} />
      {open !== null && (
        <Drawer
          className="agent-drawer"
          title={`Connect ${CODING_AGENT_LABELS[open]}`}
          headerIcon={<AgentMark id={open} />}
          subtitle={window.location.host}
          onClose={onClose}
        >
          {setupFor(open)}
        </Drawer>
      )}
    </section>
  );
}

// ── Making the quick-start key ───────────────────────────────────────────────

interface QuickStartMint {
  readonly pending: boolean;
  /** What went wrong, and where it was asked for, so only that place says so. */
  readonly error: { readonly from: MintSource; readonly message: string } | null;
  /** What workspace policy changed about the key, once made. */
  readonly adjusted: string;
  /** Where a person who mints in several workspaces, none theirs by default, may put it. */
  readonly places: NonNullable<ReturnType<typeof firstKeyDefaults>>['choose'];
  readonly place: string | null;
  setPlace(place: string | null): void;
  readonly destination: string | null;
  readonly blocked: boolean;
  readonly preview: KeyPreviewView | null | undefined;
  run(from: MintSource, agent?: CodingAgentId): Promise<boolean>;
}

type MintSource = 'command' | 'agent';

/**
 * Makes the quick start's key, from its command step or the agent card: the
 * one place a key is minted here, so where it lands follows one rule
 * (`firstKeyDefaults`, and the workspace a person picks when that asks).
 */
function useQuickStartMint(
  quickKey: KeyView | null | undefined,
  readFailed: boolean,
  defaults: ReturnType<typeof firstKeyDefaults>,
  findKey: () => Promise<KeyView | null>,
  onMinted: (key: KeyView, token: string | null) => void,
): Omit<QuickStartMint, 'places' | 'place' | 'setPlace'> {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const authSignal = useQuickStartSignal();
  const action = useAction();
  const [from, setFrom] = useState<MintSource>('command');
  const [adjusted, setAdjusted] = useState('');
  const data = useWorkspacesData();
  const owner = defaults?.owner;
  const permitted = um.me !== null && firstKeyMode(um.me) === 'direct' && mayCreateKey(um.me, 'inference', true, { kind: um.me.kind === 'user' ? 'me' : 'nobody' }, defaults);
  const workspace = owner && permitted ? keyWorkspaceId(owner) : null;
  const kind = owner?.kind === 'personal' ? 'personal' : 'workspace';
  const spec = workspace && quickKey === null ? workspacesRequests.keyPreview(workspace, { owner: kind, allowedModels: null, expiresIn: ONE_CLICK_KEY_EXPIRY }) : null;
  const checked = useCapabilityRead(spec, parseKeyPreview);
  const preview = spec ? checked.value ?? (checked.failed ? null : undefined) : undefined;
  const current = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const attempt = new AbortController();
    current.current = attempt;
    return () => attempt.abort();
  }, [workspace, authSignal, um.grants]);
  const [uncertain, setUncertain] = useState(false);
  const blocked = uncertain || readFailed || (permitted && quickKey === null && !um.can('inference_keys.read'));
  return {
    blocked,
    preview,
    destination: owner ? `${owner.kind === 'personal' ? 'Your personal key' : 'A key with no holder'} in ${workspaceNameOf(data, keyWorkspaceId(owner))}` : null,
    pending: action.pending,
    error: action.error ? { from, message: action.error } : null,
    adjusted: quickKey ? adjusted : '',
    async run(source, agent) {
      if (blocked || quickKey !== null || !owner || !workspace || !preview || !quickStartGrant(preview) || !spec) return false;
      setFrom(source);
      let issued = false;
      const attempt = current.current;
      if (!attempt) return false;
      const create = async () => {
        if (attempt.signal.aborted || authSignal.aborted) return;
        const existing = await findKey();
        if (attempt.signal.aborted || authSignal.aborted) return;
        if (existing) {
          onMinted(existing, null);
          return;
        }
        // Recheck after waiting for the lock or for step-up. A preview is not a reservation.
        const [policy, availability, rows] = await Promise.all([
          request(spec, attempt.signal).then(parseKeyPreview),
          request(workspacesRequests.availability(workspace), attempt.signal).then(parseWorkspaceAvailability),
          um.catalogue(true),
        ]);
        if (attempt.signal.aborted || authSignal.aborted) return;
        const grant = quickStartGrant(policy);
        const ready = grant && (agent ? quickStartAgentReady(agent, rows, availability, grant) : quickStartModel(rows, availability, grant) !== null);
        if (availability.workspaceId !== workspace || !ready) {
          checked.reload();
          throw new Error(policy.refusal?.message ?? 'No permitted model is ready. Check your workspace and provider.');
        }
        try {
          const created = parseMintedKey(await request(controlRequests.createInferenceKey(quickStartKeyDraft(owner))));
          if (attempt.signal.aborted || authSignal.aborted) return;
          if (keyWorkspaceId(created.owner) !== workspace || created.owner.userId !== owner.userId || !created.token) throw new Error('The gateway did not return the key.');
          setAdjusted(mintAdjustedNote(created.name, created.adjustments));
          const { token: secret, shownOnce: _shownOnce, adjustments: _adjustments, ...key } = created;
          onMinted(key, secret);
          issued = true;
        } catch (error) {
          if (error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
          setUncertain(true);
          throw new Error('Creation could not be confirmed. Check API keys before continuing.');
        }
      };
      // Serialise cooperating tabs. A fresh read also catches a completed mint after reload.
      await action.run(() => navigator.locks ? navigator.locks.request(`quick-start:${workspace}`, create) : create());
      return issued;
    },
  };
}

/**
 * The agent setup's key step: the quick start's own key, made here when there
 * is none yet, so the setup never sends its reader to another page first.
 */
function QuickStartKeyPanel({ agent, quickKey, held, issuedByAdministrator, mint, enabled, waiting }: {
  agent: CodingAgentId;
  quickKey: KeyView | null | undefined;
  held: string | null;
  /** This person cannot make a key of their own here. */
  issuedByAdministrator: boolean;
  mint: QuickStartMint;
  enabled: boolean;
  waiting: string | null;
}) {
  const [shown, setShown] = useState(false);
  const error = mint.error?.from === 'agent' ? mint.error.message : '';
  const failure = error && (
    <p className="form-error" role="alert">
      {error}
    </p>
  );
  if (issuedByAdministrator) {
    return <p className="notice">Export the key your administrator gave you as <code>{KEY_VARIABLE}</code> in the shell where you start your coding agent.</p>;
  }
  if (mint.blocked) return <CheckKeys />;
  if (quickKey === undefined) return <p className="notice">Reading your key…</p>;
  if (quickKey === null) {
    return (
      <div className="agent-key stack-tight">
        <p>Export your existing key as <code>{KEY_VARIABLE}</code>, or create a key for this agent. The key gets all permitted models and expires in 30 days, or sooner if your workspace sets a shorter limit or your access ends first. Save the key when it’s shown.</p>
        <details className="agent-setup-options">
          <summary>Using custom models?</summary>
          <p>Custom models need an inherited model list that includes them or a key created with <strong>Only the models I choose</strong>.</p>
        </details>
        {mint.destination && <p>{mint.destination}</p>}
        {mint.places !== undefined && <FirstKeyWorkspacePicker choices={mint.places} value={mint.place} onChange={mint.setPlace} />}
        <span className="row">
          <button type="button" className="btn btn-secondary" disabled={!enabled || !mint.destination || mint.pending || (mint.places !== undefined && mint.place === null)} onClick={() => void mint.run('agent', agent)}>
            {mint.pending ? 'Creating key…' : 'Create API key'}
          </button>
          {!enabled && <span className="field-hint">{waiting ?? mint.preview?.refusal?.message ?? 'Check workspace access and enable a model for this agent under Models.'}</span>}
        </span>
        {failure}
      </div>
    );
  }
  if (held !== null) {
    const line = (token: string) => `export ${KEY_VARIABLE}=${shellQuote(token)}`;
    return (
      <div className="agent-key stack-tight">
        <p>Add this line to your shell profile so your coding agent can read the Quick start key. Save it before reloading this page.</p>
        <div className="code-copy">
          <pre className="mono" aria-label="Key export line"><HighlightedCode text={shown ? line(held) : '# Key hidden. Use Copy key line or Show key.'} language="shell" /></pre>
          <span className="row">
            <button type="button" className="btn btn-ghost" aria-pressed={shown} onClick={() => setShown(!shown)}>
              {shown ? 'Hide key' : 'Show key'}
            </button>
            <CopyButton secret text={line(held)} label="Copy key line" />
          </span>
        </div>
        {mint.adjusted && <p className="notice">{mint.adjusted}</p>}
      </div>
    );
  }
  return (
    <div className="agent-key stack-tight">
      <p>
        Export your saved Quick start key as <code>{KEY_VARIABLE}</code> in the shell where you start your coding agent.
      </p>
      <CheckKeys existing />
      {failure}
    </div>
  );
}

function CheckKeys({ existing = false }: { existing?: boolean }) {
  return <p className="notice">
    {existing ? 'Your earlier key remains active. If you lost it, review and revoke it before creating another.' : 'Could not confirm your keys. Check for an active key before reloading.'}{' '}
    <Link className="doc-link" href="/api-keys/">Manage API keys</Link>
  </p>;
}

/** A fix link inside the dashboard, followed without a reload. */
function PageLink({ href, className, label }: { href: string; className: string; label: string }) {
  return (
    <Link className={className} href={href}>
      {label}
    </Link>
  );
}

function StepMark({ done }: { done: boolean }) {
  return (
    <span className="checklist-mark" aria-hidden="true">
      {done ? '✓' : ''}
    </span>
  );
}

function ProviderStep({ done, state, callableModels, readsCatalogue, readsCredentials, managesCredentials, providers, error, onSaved }: {
  done: boolean;
  state: ProviderState;
  callableModels: number | null | undefined;
  readsCatalogue: boolean;
  readsCredentials: boolean;
  managesCredentials: boolean;
  providers: readonly QuickStartProvider[] | null;
  error: string;
  onSaved(): void;
}) {
  return (
    <li className={done ? 'checklist-step done' : 'checklist-step'}>
      <StepMark done={done} />
      <div className="checklist-body">
        <span className="checklist-title">Connect a model provider</span>
        {!readsCredentials ? (
          state === 'reading' ? (
            <p className="notice">Reading which models are ready to call…</p>
          ) : state === 'connected' ? (
            <p className="notice">
              {callableModelsText(callableModels)}
              {readsCatalogue && (
                <>
                  {' '}
                  <Link className="doc-link" href="/models/">
                    Open Models
                  </Link>
                </>
              )}
            </p>
          ) : state === 'none' ? (
            <p className="notice">No provider is connected yet. An administrator connects them, and this step ticks itself once one is.</p>
          ) : (
            <p className="notice">An administrator connects providers. If your first request is refused for want of one, ask them.</p>
          )
        ) : providers === null ? (
          <p className="notice">{error ? `Waiting for the gateway to answer… (${error})` : 'Reading which providers are connected…'}</p>
        ) : done ? (
          <p className="notice">
            {connectedProvidersText(providers)} <Link className="doc-link" href="/providers/">Open Providers</Link>
          </p>
        ) : (
          <>
            {managesCredentials ? (
              <PasteProviderKey providers={providers} onSaved={onSaved} />
            ) : (
              <p className="notice">An administrator connects providers under Providers. Once one is connected, this step ticks itself.</p>
            )}
            {error && <p className="notice">Waiting for the gateway to answer… ({error})</p>}
          </>
        )}
      </div>
    </li>
  );
}

/**
 * The quick start's one way to connect a provider: paste its key, which the
 * gateway stores sealed and uses at once. Every provider it serves is offered,
 * the featured ones first. Keys set in the gateway's environment still work,
 * and tick the step when found, but setting them is for Providers and the guide.
 */
function PasteProviderKey({ providers, onSaved }: { providers: readonly QuickStartProvider[]; onSaved(): void }) {
  const action = useAction();
  const { request } = useGateway();
  const [chosen, setChosen] = useState(providers[0]?.id ?? '');
  const [value, setValue] = useState('');
  const provider = providers.find((provider) => provider.id === chosen);
  const variable = provider?.needsConfiguration === true ? undefined : provider?.variable;
  const featured = providers.filter((provider) => provider.featured);
  const more = providers.filter((provider) => !provider.featured);
  const featuredNames = featuredProvidersText(providers);
  if (providers.length === 0) return <p className="notice">This gateway serves no providers yet.</p>;
  const option = (provider: QuickStartProvider) => (
    <option key={provider.id} value={provider.id}>
      {provider.displayName}
    </option>
  );
  return (
    <form
      className="quick-start-paste"
      onSubmit={(event) => {
        event.preventDefault();
        if (variable === undefined) return;
        void action.run(() => request(client.setKeyRequest(variable, value.trim()))).then((ok) => {
          if (!ok) return;
          setValue('');
          onSaved();
        });
      }}
    >
      <p>Choose a provider and paste its API key. It is stored sealed in the gateway and works at once, with no restart.</p>
      <div className="quick-start-paste-row">
        <label className="sr-only" htmlFor="quick-start-provider">
          Provider
        </label>
        <div className="select">
          <select id="quick-start-provider" className="input" value={chosen} onChange={(event) => setChosen(event.target.value)}>
            {featured.map(option)}
            {more.length > 0 && (featured.length > 0 ? <optgroup label="More providers">{more.map(option)}</optgroup> : more.map(option))}
          </select>
        </div>
        {provider?.needsConfiguration === true ? <Link className="btn btn-secondary" href="/providers/">Configure in Providers</Link> : (
          <>
            <label className="sr-only" htmlFor="quick-start-key">API key</label>
            <input id="quick-start-key" className="input mono" type="password" autoComplete="off" spellCheck={false} placeholder="Paste the API key" value={value} onChange={(event) => setValue(event.target.value)} />
            <button type="submit" className="btn btn-primary" disabled={action.pending || value.trim() === '' || variable === undefined}>
              {action.pending ? 'Saving…' : 'Save key'}
            </button>
          </>
        )}
      </div>
      {featuredNames !== null && more.length > 0 && (
        <p className="field-hint">
          No key from {featuredNames}? The list has {more.length} more provider{more.length === 1 ? '' : 's'} this gateway serves.
        </p>
      )}
      {action.error && (
        <p className="form-error" role="alert">
          {action.error}
        </p>
      )}
    </form>
  );
}

function CommandStep({ templateModel, onReload, enabled, waiting, mintable, quickKey, held, servedCall, first, readsRequests, mint, chooseModel }: {
  enabled: boolean;
  templateModel: string | null | undefined;
  onReload(): void;
  /** Why the command waits, when it does. */
  waiting: string | null;
  mintable: boolean;
  quickKey: KeyView | null | undefined;
  held: string | null;
  servedCall: CallSummary | null;
  first: ReturnType<typeof useFirstRequest>;
  readsRequests: boolean;
  mint: QuickStartMint;
  /** The command's model: null when none is callable, undefined when this reader cannot tell. */
  chooseModel(token: string): Promise<string | null | undefined>;
}) {
  const um = useRequiredUserManagement();
  const authSignal = useQuickStartSignal();
  const [discovered, setDiscovered] = useState<string | null>();
  const [shown, setShown] = useState(false);
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  const { places, place, setPlace } = mint;
  const error = mint.error?.from === 'command' ? mint.error.message : '';
  const keyId = quickKey?.id ?? null;
  const template = useRef<HTMLPreElement>(null);
  const [selected, setSelected] = useState(false);
  const copyIntent = useRef(false);
  const [copyPending, setCopyPending] = useState<'waiting' | 'writing' | null>(null);
  const cancelCopy = useCallback(() => {
    copyIntent.current = false;
    setCopyPending((status) => status === 'writing' ? status : null);
  }, []);
  useLayoutEffect(() => {
    // A later native copy takes precedence over the pending clipboard write, even during issuance.
    document.addEventListener('copy', cancelCopy, true);
    document.addEventListener('visibilitychange', cancelCopy);
    window.addEventListener('pagehide', cancelCopy);
    return () => {
      cancelCopy();
      document.removeEventListener('copy', cancelCopy, true);
      document.removeEventListener('visibilitychange', cancelCopy);
      window.removeEventListener('pagehide', cancelCopy);
    };
  }, [authSignal, place, enabled, mint.destination, cancelCopy, um.grants]);
  useLayoutEffect(() => {
    let live = true;
    setShown(false);
    if (!held) setMessage('');
    setDiscovered(undefined);
    if (!enabled || !held || authSignal.aborted) return;
    void chooseModel(held).catch(() => undefined).then(async (chosen) => {
      if (!live || authSignal.aborted) return;
      setDiscovered(chosen ?? null);
      if (!copyIntent.current) return;
      copyIntent.current = false;
      if (!chosen || document.hidden) {
        cancelCopy();
        return;
      }
      setCopyPending('writing');
      const copied = await copyText(quickStartCommand({ origin: window.location.origin, model: chosen, token: held }).text, true);
      if (!live || authSignal.aborted) return;
      setCopyPending(null);
      setMessage(copied ? 'Key created. Command copied.' : 'Key created. Copy blocked. Retry copy or Show key to select it.');
    });
    return () => {
      live = false;
      setCopyPending((status) => status === 'writing' ? null : status);
    };
  }, [keyId, held, enabled, revision, authSignal]);
  const model = held ? discovered : templateModel;
  const done = servedCall !== null;
  const command = (quickKey !== undefined || mint.blocked) && enabled && model ? quickStartCommand({ origin: typeof window === 'undefined' ? '' : window.location.origin, model, token: held }) : null;
  const canCreate = Boolean(command && mint.preview?.allowed && mint.preview.draft && mint.destination && !mint.pending && quickKey === null && !mint.blocked && mintable && places?.length !== 0 && held === null && !done);
  useEffect(() => {
    if (!canCreate) return;
    const onSelection = () => {
      const selection = document.getSelection();
      setSelected(Boolean(template.current && selection && !selection.isCollapsed && selection.containsNode(template.current, true)));
    };
    onSelection();
    document.addEventListener('selectionchange', onSelection);
    return () => document.removeEventListener('selectionchange', onSelection);
  }, [canCreate]);
  const run = async () => {
    if (!command || mint.pending || copyIntent.current) return;
    copyIntent.current = true;
    setCopyPending('waiting');
    setMessage('');
    if (!(await mint.run('command'))) cancelCopy();
  };
  return (
    <FirstRequestStep
      label={<span className="checklist-title">Make your first request</span>}
      keyId={keyId}
      status={first.status}
      stoppedAt={first.stoppedAt}
      directory={first.directory}
      reader={fixReaderOf(um)}
      canOpenRequests={readsRequests}
      now={Date.now()}
      onCheckAgain={first.checkAgain}
      before={
        done ? null : (
          <>
            {copyPending === 'waiting' && <button type="button" className="btn btn-ghost" onClick={() => {
              cancelCopy();
              setMessage('Copy canceled. Save the created key or revoke it under API keys.');
            }}>Cancel copy</button>}
            {mint.blocked ? <CheckKeys /> : held === null && (
              !mintable || places?.length === 0 ? (
                <p className="notice">Keys here are issued by an administrator. Ask one for a key, then call a model with it.</p>
              ) : quickKey ? <CheckKeys existing /> : (
                <>
                  {places !== undefined && <FirstKeyWorkspacePicker choices={places} value={place} onChange={setPlace} />}
                  <p>{mint.destination ?? 'Choose a workspace'} · All permitted models for up to 30 days, less if your workspace limits the duration or your access ends sooner.</p>
                  <p>The command includes the secret. Clipboard and shell history can retain it. On a shared machine, use an existing key instead.</p>
                  <span className="row">
                    <button type="button" className="btn btn-primary" disabled={!canCreate} onClick={() => void run()}>
                      {mint.pending ? 'Making a key…' : 'Create API key & copy cURL'}
                    </button>
                  </span>
                </>
              )
            )}
            {mint.preview?.refusal && <p className="notice">{mint.preview.refusal.message}</p>}
            {quickKey === null && mintable && mint.preview === null && <p className="notice">Could not check workspace access. Review API keys or reload.</p>}
            {waiting && <p className="notice">{waiting}</p>}
            {enabled && !command && <p className="notice">
              {model === undefined && !held ? 'Could not verify model access. Check your key and try again.' : model === null ? 'No Chat Completions model is available. Connect a provider or enable a model under Models.' : 'Checking for a Chat Completions model. If none appears, check model access.'}{' '}
              <button type="button" className="btn btn-ghost" onClick={() => { cancelCopy(); if (!held) onReload(); setRevision(revision + 1); }}>Check models again</button>
            </p>}
            {held !== null ? <p>Save the key before reloading or <Link className="doc-link" href={scopedHref(`/api-keys/?key=${encodeURIComponent(keyId ?? '')}`, quickKey?.owner.workspaceId ?? null)}>review and revoke it</Link>. {shown ? 'The key is visible.' : 'Key hidden. Selecting the template never copies the key.'}</p> :
              <p>Use an existing key · Set <code>{KEY_VARIABLE}</code> in your terminal to a key with access to this model.</p>}
            <div className="code-copy quick-start-command">
              {command ? <pre ref={template} className="mono"><HighlightedCode text={shown ? command.text : command.masked} language="shell" /></pre> :
                held && shown && <pre className="mono">{held}</pre>}
              {canCreate && selected && (
                <span role="tooltip">Don’t have an API key? Click <strong>Create API key &amp; copy cURL</strong>.</span>
              )}
              <span className="row">
                {held !== null && (
                  <button type="button" className="btn btn-ghost" aria-pressed={shown} onClick={() => setShown(!shown)}>
                    {shown ? 'Hide key' : 'Show key'}
                  </button>
                )}
                {command && !mint.pending && !copyPending && (
                  <CopyButton
                    key={keyId ?? 'template'}
                    text={command.text}
                    secret={held !== null}
                    label={held ? 'Copy command with key' : 'Copy template'}
                    onCopied={() => setMessage('')}
                    onCopyFailed={() => setMessage('')}
                    failureAction={held ? 'Retry or Show key to select it.' : 'Select the template.'}
                  />
                )}
              </span>
            </div>
            {held && <p role="status">{message}</p>}
            {mint.adjusted && <p className="notice">{mint.adjusted}</p>}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
          </>
        )
      }
    />
  );
}

function TraceStep({ call, readsRequests }: { call: CallSummary | null; readsRequests: boolean }) {
  const summary = call === null ? null : firstRequestSummary(call);
  return (
    <li className={call !== null ? 'checklist-step done' : 'checklist-step'}>
      <StepMark done={call !== null} />
      <div className="checklist-body">
        <span className="checklist-title">See its trace and cost</span>
        {call === null ? (
          <p className="notice">Once a request is served, its tokens, cost and trace appear here.</p>
        ) : (
          <>
            <p>
              Your first request used {summary!.tokens}
              {summary!.cost !== null && <>, costing {summary!.cost}</>}.
            </p>
            {readsRequests && (
              <span className="row">
                <Link className="btn btn-secondary" href={requestHref(call.id, call.workspaceId)}>
                  Open its trace →
                </Link>
              </span>
            )}
          </>
        )}
      </div>
    </li>
  );
}
