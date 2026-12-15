// Home's quick start, three steps from a fresh install to a traced, costed
// request: connect a provider by pasting its key, run one command, open what
// it did. Each step's state is read from the gateway
// (`../../../src/quick-start.ts` decides), and the provider list is read
// again every few seconds while someone is looking, so a provider connected
// anywhere else (the Providers page, or the gateway's environment) ticks the
// first step on its own. Below it, a card that cannot be hidden points a
// coding agent at the gateway with the same key.

import Link from 'next/link';
import { createContext, useCallback, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { CODING_AGENTS, CODING_AGENT_LABELS, KEY_VARIABLE, maskKey, shellQuote, type CodingAgentId } from '../../../src/agent-configs.js';
import * as client from '../../../src/client.js';
import { catalogueCandidates, preferredConcreteModel } from '../../../src/model-choice.js';
import {
  QUICK_START_TAG,
  anyProviderConfigured,
  callableModelsText,
  connectedProvidersText,
  featuredProvidersText,
  firstRequestSummary,
  ownQuickStartKey,
  quickStartCommand,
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
import { controlRequests, firstKeyMode, parseKeyList, parseMintedKey, requestHref, scopedHref } from '../../../src/user-management/shared.js';
import type { KeyView } from '../../../src/user-management/shared-dto.js';
import { mintAdjustedNote } from '../../../src/user-management/workspaces.js';
import { AgentMark } from '../agent-icons.js';
import { Drawer, readPreference, writePreference } from '../common.js';
import { useGateway } from '../gateway.js';
import { HighlightedCode } from '../highlighted-code.js';
import { AgentSetupFor, AgentTiles } from './agent-setup.js';
import { CopyButton } from './copy-button.js';
import { FirstKeyWorkspacePicker } from './create-key-drawer.js';
import { useCatalogue, useRequiredUserManagement } from './features.js';
import { FirstRequestStep, useFirstRequest, watchWhileLooking } from './first-request.js';
import { useQueryState } from './page.js';
import { FixLinkContext, fixReaderOf } from '../failure-help.js';
import { useAction } from './use-loaded.js';
import { firstKeyDefaults } from './workspaces/data.js';

// ── The token of the key the quick start made ────────────────────────────────

interface HeldToken {
  readonly keyId: string;
  readonly token: string;
}

const TokenContext = createContext<[HeldToken | null, (held: HeldToken | null) => void] | null>(null);

/**
 * Holds the quick-start key's token in memory for the session, so leaving
 * Home and coming back keeps the command whole. Never stored: a reload,
 * signing out or another session forgets it, as the shown-once secret it is.
 */
export function QuickStartTokenProvider({ children }: { children: ReactNode }) {
  const { authSignal } = useGateway();
  const state = useState<HeldToken | null>(null);
  const [, setHeld] = state;
  useEffect(() => {
    setHeld(null);
    const forget = () => setHeld(null);
    authSignal.addEventListener('abort', forget);
    return () => authSignal.removeEventListener('abort', forget);
  }, [authSignal]);
  return <TokenContext.Provider value={state}>{children}</TokenContext.Provider>;
}

function useHeldToken(): [HeldToken | null, (held: HeldToken | null) => void] {
  const value = useContext(TokenContext);
  const fallback = useState<HeldToken | null>(null);
  return value ?? fallback;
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
  const um = useRequiredUserManagement();
  const { request, sendInference } = useGateway();
  const titleId = useId();
  const hiddenKey = quickStartHiddenKey(um.principal);
  // Hidden for good once someone hides it: nothing on Home brings it back in this browser.
  const [hidden, setHidden] = useState(() => readPreference<boolean>(hiddenKey, false));
  // Set by Reset: keys made before it are not this run's, and only this run's own key finishes it.
  const resetKey = quickStartResetKey(um.principal);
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
  const readsKeys = um.can('inference_keys.read');
  useEffect(() => {
    // Until the session's grants are read, nothing is known either way. A hidden card still finds its key: Home's agent setup uses it.
    if (um.me === null) return;
    if (!readsKeys) {
      setQuickKey(null);
      return;
    }
    const abort = new AbortController();
    const owner = um.principal.kind === 'user' ? { owner: 'self' } : {};
    request(controlRequests.keys('inference', { ...owner, tag: QUICK_START_TAG, status: 'active', limit: 200 }), abort.signal)
      .then(parseKeyList)
      .then(
        (list) => {
          if (!abort.signal.aborted) setQuickKey(ownQuickStartKey(list.data, { kind: um.principal.kind, id: um.principal.id }, resetAt));
        },
        () => {
          if (!abort.signal.aborted) setQuickKey(null);
        },
      );
    return () => abort.abort();
  }, [request, um.principal.kind, um.principal.id, um.me === null, readsKeys, resetAt]);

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

  const mint = useQuickStartMint(quickKey, (key, token) => {
    // A new key for a lost one leaves the lost one working: say so, as Reset does.
    if (quickKey !== null && quickKey !== undefined && quickKey.id !== key.id) setEarlierKey(quickKey);
    setQuickKey(key);
    setHeld({ keyId: key.id, token });
    setMadeHere(true);
  });
  const offered = (mintable || readsCredentials) && !hidden;
  // The harness whose setup is open, in the address so it survives a reload and can be linked.
  const query = useQueryState();
  const opened = query.get('agent');
  const openAgent = (CODING_AGENTS as readonly string[]).includes(opened) ? (opened as CodingAgentId) : null;
  const heldToken = held !== null && quickKey !== null && quickKey !== undefined && held.keyId === quickKey.id ? held.token : null;
  // Held back only when no provider is known to be connected; a reader who cannot tell is not held back.
  const enabled = provider === 'connected' || provider === 'unknown';
  const waiting = provider === 'none' ? (managesCredentials ? 'Connect a provider first.' : 'Waiting for an administrator to connect a provider.') : null;
  const done = providerDone && requestDone;
  // While the quick start's request step is there to make the key, the agent card points to it rather than offering a second way.
  // A hidden quick start reads no provider state, so the agent card is not held back for want of one.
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
          keyPanel={<QuickStartKeyPanel quickKey={quickKey} held={heldToken} issuedByAdministrator={!mintable || mint.places?.length === 0} mint={mint} enabled={hidden || enabled} waiting={waiting} />}
        />
      )}
    />
  );
  if (!offered) return agents;
  return (
    <>
    <section className="um-card quick-start" aria-labelledby={titleId}>
      <div className="quick-start-head">
        <h3 id={titleId}>{done ? "You're set up" : 'Quick start'}</h3>
        <span className="row">
          {done && (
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
                setQuickKey(null);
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
            title="Hide the quick start for good in this browser"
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
            void um.catalogue(true).catch(() => undefined);
          }}
        />
        <CommandStep
          enabled={enabled}
          waiting={waiting}
          mintable={mintable}
          quickKey={quickKey}
          held={heldToken}
          servedCall={servedCall}
          first={first}
          readsRequests={readsRequests}
          mint={mint}
          chooseModel={async (token) => {
            // The key's own discovery first: what it may call once its workspace's policy applies.
            if (token !== null) {
              const response = await sendInference(client.listModelsRequest(), token);
              if (response.ok) return preferredConcreteModel(client.playgroundModelCandidates(client.parseModels(await response.json()), 'chat'));
            }
            // Its token gone (a reload), the gateway's catalogue is the best guess left; without it, nobody here can tell.
            return um.can('catalogue.read') ? preferredConcreteModel(catalogueCandidates(await um.catalogue(true), 'chat')) : undefined;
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
  run(from: MintSource): Promise<void>;
}

type MintSource = 'command' | 'agent';

/**
 * Makes the quick start's key, from its command step or the agent card: the
 * one place a key is minted here, so where it lands follows one rule
 * (`firstKeyDefaults`, and the workspace a person picks when that asks).
 */
function useQuickStartMint(quickKey: KeyView | null | undefined, onMinted: (key: KeyView, token: string) => void): QuickStartMint {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const action = useAction();
  const [from, setFrom] = useState<MintSource>('command');
  const [adjusted, setAdjusted] = useState('');
  const places = firstKeyDefaults(um.me, um.features)?.choose;
  const [place, setPlace] = useState<string | null>(null);
  return {
    pending: action.pending,
    error: action.error ? { from, message: action.error } : null,
    adjusted,
    places,
    place,
    setPlace,
    async run(source) {
      // A new key for a lost one goes where that one is; a first key, where the person may mint one, or chose to.
      const defaults = firstKeyDefaults(um.me, um.features, place);
      const owner = quickKey?.owner ?? defaults?.owner;
      if ((quickKey === null || quickKey === undefined) && defaults?.choose !== undefined) return;
      setFrom(source);
      await action.run(async () => {
        const created = parseMintedKey(await request(controlRequests.createInferenceKey(quickStartKeyDraft(owner))));
        if (created.token === null) throw new Error('The gateway did not return the key.');
        setAdjusted(mintAdjustedNote(created.name, created.adjustments));
        onMinted(created, created.token);
      });
    },
  };
}

/**
 * The agent setup's key step: the quick start's own key, made here when there
 * is none yet, so the setup never sends its reader to another page first.
 */
function QuickStartKeyPanel({ quickKey, held, issuedByAdministrator, mint, enabled, waiting }: {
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
  if (quickKey === undefined) return <p className="notice">Reading your key…</p>;
  if (quickKey === null) {
    return (
      <div className="agent-key stack-tight">
        <p>Export your existing key as <code>{KEY_VARIABLE}</code>, or create a key for this agent. The key gets all permitted models and expires in 30 days, or sooner if your workspace sets a shorter limit or your access ends first. Save the key when it’s shown.</p>
        <details className="agent-setup-options">
          <summary>Using custom models?</summary>
          <p>Custom models need an inherited model list that includes them or a key created with <strong>Only the models I choose</strong>.</p>
        </details>
        {mint.places !== undefined && <FirstKeyWorkspacePicker choices={mint.places} value={mint.place} onChange={mint.setPlace} />}
        <span className="row">
          <button type="button" className="btn btn-secondary" disabled={!enabled || mint.pending || (mint.places !== undefined && mint.place === null)} onClick={() => void mint.run('agent')}>
            {mint.pending ? 'Creating key…' : 'Create API key'}
          </button>
          {!enabled && waiting !== null && <span className="field-hint">{waiting}</span>}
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
          <pre className="mono" aria-label="Key export line"><HighlightedCode text={shown ? line(held) : line(maskKey(held))} language="shell" /></pre>
          <span className="row">
            <button type="button" className="btn btn-ghost" aria-pressed={shown} onClick={() => setShown(!shown)}>
              {shown ? 'Hide key' : 'Show key'}
            </button>
            <CopyButton text={line(held)} label="Copy key line" />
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
      <span className="row">
        <button type="button" className="btn btn-ghost" disabled={mint.pending} onClick={() => void mint.run('agent')}>
          {mint.pending ? 'Making a key…' : 'Lost it? Make a new key'}
        </button>
      </span>
      {failure}
    </div>
  );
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

function CommandStep({ enabled, waiting, mintable, quickKey, held, servedCall, first, readsRequests, mint, chooseModel }: {
  enabled: boolean;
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
  chooseModel(token: string | null): Promise<string | null | undefined>;
}) {
  const um = useRequiredUserManagement();
  const readsCatalogue = um.can('catalogue.read');
  // Undefined until chosen, and when it cannot be told; null only when nothing is callable.
  const [model, setModel] = useState<string | null | undefined>(undefined);
  const [shown, setShown] = useState(false);
  // A person who mints keys of their own in several workspaces, none theirs by default, picks one first, as the first-key flow asks.
  const { places, place, setPlace } = mint;
  const error = mint.error?.from === 'command' ? mint.error.message : '';
  const keyId = quickKey?.id ?? null;
  useEffect(() => {
    let live = true;
    chooseModel(held).then(
      (chosen) => {
        if (live) setModel(chosen);
      },
      () => {
        if (live) setModel(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [keyId, held, enabled, readsCatalogue]);
  const done = servedCall !== null;
  const command = quickStartCommand({ origin: typeof window === 'undefined' ? '' : window.location.origin, model: model ?? null, token: held });
  const run = () => {
    setShown(false);
    void mint.run('command');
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
            <p>{held !== null ? 'Run this in a terminal. It holds the key itself, shown this once: copy it now if you want to keep it.' : 'Set TOKEDEX_API_KEY to your Quick start key, then run this in a terminal.'}</p>
            {model === null && <p className="notice">No model is callable on Chat Completions yet: connect a provider, or enable a model under Models.</p>}
            <div className="code-copy quick-start-command">
              <pre className="mono"><HighlightedCode text={held !== null && !shown ? command.masked : command.text} language="shell" /></pre>
              <span className="row">
                {held !== null && (
                  <button type="button" className="btn btn-ghost" aria-pressed={shown} onClick={() => setShown(!shown)}>
                    {shown ? 'Hide key' : 'Show key'}
                  </button>
                )}
                <CopyButton text={command.text} label="Copy command" />
                {held === null && keyId !== null && mintable && places?.length !== 0 && (
                  <button type="button" className="btn btn-ghost" disabled={mint.pending} onClick={run}>
                    {mint.pending ? 'Making a key…' : 'Lost it? Make a new key'}
                  </button>
                )}
              </span>
            </div>
            {!mintable || places?.length === 0 ? (
              <p className="notice">Keys here are issued by an administrator. Ask one for a key, then call a model with it.</p>
            ) : keyId === null && (
              <>
                <p>Create a key for all permitted models that expires in 30 days, or sooner if your workspace sets a shorter limit or your access ends first. It is shown once. Custom models need an inherited model list that includes them or a key created with <strong>Only the models I choose</strong>.</p>
                {places !== undefined && <FirstKeyWorkspacePicker choices={places} value={place} onChange={setPlace} />}
                <span className="row">
                  <button type="button" className="btn btn-primary" disabled={!enabled || mint.pending || quickKey === undefined || (places !== undefined && place === null)} onClick={run}>
                    {mint.pending ? 'Making a key…' : 'Create API key'}
                  </button>
                  {!enabled && waiting !== null && <span className="field-hint">{waiting}</span>}
                </span>
              </>
            )}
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
