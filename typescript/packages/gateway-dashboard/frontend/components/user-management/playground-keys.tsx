// The playground's keys with user management on. `/v1` takes inference keys
// only, never the session, so the playground calls models with a key it
// holds in memory. It makes one itself: the session's playground key, minted
// when the Playground opens and again when it ends or is refused, so nobody
// has to handle a key to try a model. Someone can still paste an API key of
// their own instead. Nothing is stored: reloading the page, signing out or the
// session changing forgets them all, and the gateway revokes the minted ones
// when the session ends (and the oldest, past three in one session).

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { LEGACY_VIRTUAL_KEY_PREFIX, accessTokenPreview, classifyAccessToken, parseAccessToken } from '../../../src/access-token-grammar.js';
import { controlRequests, parseMintedKey, relativeTime } from '../../../src/user-management/shared.js';
import { ALL_WORKSPACES } from '../../../src/user-management/workspaces.js';
import { HttpError, useGateway } from '../gateway.js';
import { useRequiredUserManagement } from './features.js';
import { useWorkspaceScope } from './workspace-scope.js';

export interface HeldKey {
  readonly token: string;
  readonly preview: string;
  /** The session's own playground key, or an API key someone pasted. */
  readonly source: 'session' | 'pasted';
  readonly expiresAt: string | null;
  /** Set once `/v1` refused it: expired, revoked, or never a key here. */
  readonly rejected: boolean;
}

/** `refused`: the gateway will not make one for this caller in this workspace, however often asked (`mintFailure`). */
export type SessionKeyStatus = 'idle' | 'minting' | 'ready' | 'failed' | 'refused';

interface PlaygroundKeysValue {
  readonly keys: readonly HeldKey[];
  readonly selected: HeldKey | null;
  readonly usable: boolean;
  /**
   * Who the selection is, across renewals: the session's key stays `session`
   * when a fresh one replaces it, so a conversation carries on; a pasted key is
   * its token.
   */
  readonly identity: string | null;
  readonly sessionKey: { readonly status: SessionKeyStatus; readonly failure: string };
  /** The workspace the session's key is made in: the one selected; null while every workspace is, or none. */
  readonly workspaceId: string | null;
  /** Whether the page makes the session's key: for someone who may use the playground, in a workspace. Anyone else pastes one. */
  readonly makesSessionKey: boolean;
  /** Mint the session's key unless a usable one is held; `retry` also after a failure. */
  ensureSessionKey(retry?: boolean): void;
  select(token: string): void;
  add(key: HeldKey): void;
  forget(token: string): void;
  markRejected(token: string): void;
}

const Context = createContext<PlaygroundKeysValue | null>(null);

/** Null with user management off: the playground then calls models with the master key, as before. */
export function usePlaygroundKeys(): PlaygroundKeysValue | null {
  return useContext(Context);
}

/**
 * How many keys one page mints for its session in `MINT_WINDOW_MS` before it
 * stops and asks: enough for a renewal and a refusal or two, never a loop.
 */
export const MAX_AUTOMATIC_MINTS = 4;
export const MINT_WINDOW_MS = 10 * 60_000;

/** Only known local refusals and expiry disable a held key; the gateway still authorizes it. */
export function playgroundKeyUsable(key: HeldKey | null | undefined, now = Date.now()): boolean {
  return key !== null && key !== undefined && !key.rejected && (key.expiresAt === null || Date.parse(key.expiresAt) > now);
}

interface SessionKeyMint {
  readonly mayUse: boolean;
  readonly signedOut: boolean;
  /** Where the key would be made (`playgroundKeyWorkspace`): null while every workspace is selected. */
  readonly workspaceId: string | null;
  readonly status: SessionKeyStatus;
  readonly current: HeldKey | undefined;
  /** When this page minted its recent keys in this workspace. */
  readonly mintedAt: readonly number[];
  readonly retry: boolean;
  readonly now: number;
}

/**
 * Whether to mint the session's key now: only for someone who may, once their
 * grants are known, in one workspace, and never twice at once. When it says
 * yes, the workspace is known.
 */
export function shouldMintSessionKey<Mint extends SessionKeyMint>(input: Mint): input is Mint & { readonly workspaceId: string } {
  if (!input.mayUse || input.signedOut || input.workspaceId === null || input.status === 'minting' || input.status === 'refused') return false;
  if (playgroundKeyUsable(input.current, input.now)) return false;
  if (input.retry) return true;
  return input.status !== 'failed' && recentMints(input.mintedAt, input.now) < MAX_AUTOMATIC_MINTS;
}

/** The session key's mint in flight: which one, and the workspace and session it is for. */
export interface MintInFlight {
  readonly id: number;
  readonly workspaceId: string;
  readonly session: AbortSignal;
}

/**
 * Whether a mint is in flight for this workspace in this session. One for a
 * workspace no longer selected, or a session that has ended, holds nothing
 * back: its reply is dropped when it comes (`mintStillWanted`), and the page
 * mints its own.
 */
export function mintingFor(inFlight: MintInFlight | null, workspaceId: string | null, session: AbortSignal): boolean {
  return inFlight !== null && inFlight.workspaceId === workspaceId && inFlight.session === session && !session.aborted;
}

/** Whether a mint's reply, or its failure, is still the page's: the last mint started, for the workspace still selected. */
export function mintStillWanted(inFlight: MintInFlight | null, id: number, workspaceId: string | null): boolean {
  return inFlight !== null && inFlight.id === id && inFlight.workspaceId === workspaceId;
}

/**
 * What a failed mint leaves: a refusal no retry changes, since the caller
 * holds no role in that workspace that may hold keys (an org Viewer or
 * Member with no workspace role there), ends the automatic key there;
 * anything else may be tried again.
 */
export function mintFailure(error: unknown): { readonly status: 'failed' | 'refused'; readonly failure: string } {
  const failure = error instanceof Error ? error.message : String(error);
  return { status: error instanceof HttpError && error.code === 'holder_cannot_hold_keys' ? 'refused' : 'failed', failure };
}

function recentMints(mintedAt: readonly number[], now: number): number {
  return mintedAt.filter((at) => now - at < MINT_WINDOW_MS).length;
}

/** The workspace the session's key is made in: the one selected; none while every workspace is, or none yet. */
export function playgroundKeyWorkspace(scopeId: string | null | undefined): string | null {
  return scopeId === null || scopeId === undefined || scopeId === ALL_WORKSPACES ? null : scopeId;
}

/**
 * What the playground holds once another workspace is selected. The session's
 * key was made in the last one and calls what it allows, so it goes, and so
 * does the mint guard, which counts one workspace's keys. A pasted key calls
 * what it names wherever the page is: it stays, still selected if it was.
 */
export function heldInNewWorkspace(keys: readonly HeldKey[], selected: string | null): {
  readonly keys: readonly HeldKey[];
  readonly selected: string | null;
  readonly sessionKey: { readonly status: SessionKeyStatus; readonly failure: string };
  readonly mintedAt: readonly number[];
} {
  const pasted = keys.filter((key) => key.source === 'pasted');
  return { keys: pasted, selected: pasted.some((key) => key.token === selected) ? selected : null, sessionKey: { status: 'idle', failure: '' }, mintedAt: [] };
}

/**
 * Who the selection is (`identity`): a workspace's session key is one caller
 * across its renewals, so a conversation carries on; another workspace's is
 * another caller, so it starts again. A pasted key is its token.
 */
export function playgroundIdentity(selected: HeldKey | null, workspaceId: string | null): string | null {
  if (selected === null) return null;
  return selected.source === 'session' ? `session:${workspaceId ?? ''}` : selected.token;
}

export function PlaygroundKeysProvider({ generation, children }: { generation: number; children: ReactNode }) {
  const { authSignal, request } = useGateway();
  const um = useRequiredUserManagement();
  const [keys, setKeys] = useState<readonly HeldKey[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [sessionKey, setSessionKey] = useState<{ status: SessionKeyStatus; failure: string }>({ status: 'idle', failure: '' });
  const [clock, tick] = useState(0);
  // Read synchronously, so two calls in one render (a strict-mode effect run
  // twice) still mint once.
  const minting = useRef<MintInFlight | null>(null);
  const mints = useRef(0);
  const mintedAt = useRef<number[]>([]);
  const live = useRef<{ keys: readonly HeldKey[]; status: SessionKeyStatus; workspaceId: string | null }>({ keys, status: sessionKey.status, workspaceId: null });
  const selectedKey = keys.find((key) => key.token === selected) ?? null;
  const expiry = selectedKey?.expiresAt ?? null;
  useEffect(() => {
    if (expiry === null) return;
    const remaining = Date.parse(expiry) - Date.now();
    if (!(remaining > 0)) return;
    // The consumer, not just the picker, must rerender when the key expires.
    const timer = setTimeout(() => tick((n) => n + 1), Math.min(remaining, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [expiry, clock]);
  // A new session (sign-out, another person) starts with none, and so does a
  // re-issued one (a step-up, a new password): the gateway revoked the keys
  // the session it replaced had minted.
  useEffect(() => {
    const forgetAll = () => {
      setKeys([]);
      setSelected(null);
      setSessionKey({ status: 'idle', failure: '' });
      mintedAt.current = [];
    };
    forgetAll();
    authSignal.addEventListener('abort', forgetAll);
    return () => authSignal.removeEventListener('abort', forgetAll);
  }, [authSignal, generation]);

  // The session's key is made in the selected workspace; another one gets a key of its own.
  const scope = useWorkspaceScope();
  const workspaceId = playgroundKeyWorkspace(scope?.id);
  const [keyWorkspace, setKeyWorkspace] = useState(workspaceId);
  if (keyWorkspace !== workspaceId) {
    setKeyWorkspace(workspaceId);
    const held = heldInNewWorkspace(keys, selected);
    setKeys(held.keys);
    setSelected(held.selected);
    setSessionKey(held.sessionKey);
    mintedAt.current = [...held.mintedAt];
  }
  const mayUse = um.me !== null && um.can('playground.use');
  live.current = { keys, status: sessionKey.status, workspaceId };
  const ensureSessionKey = useCallback(
    (retry = false) => {
      const current = live.current.keys.find((key) => key.source === 'session');
      const status = mintingFor(minting.current, workspaceId, authSignal) ? 'minting' : live.current.status;
      const now = Date.now();
      const mint = { mayUse, signedOut: authSignal.aborted, workspaceId, status, current, mintedAt: mintedAt.current, retry, now };
      if (!shouldMintSessionKey(mint)) {
        // Held back only by the loop guard: say so, and offer to try again.
        if (mayUse && workspaceId !== null && status === 'ready' && !playgroundKeyUsable(current, now) && recentMints(mintedAt.current, now) >= MAX_AUTOMATIC_MINTS) {
          setSessionKey({ status: 'failed', failure: 'the keys made for this session keep being refused.' });
        }
        return;
      }
      const mintId = ++mints.current;
      minting.current = { id: mintId, workspaceId: mint.workspaceId, session: authSignal };
      mintedAt.current = [...mintedAt.current.filter((at) => now - at < MINT_WINDOW_MS), now];
      setSessionKey({ status: 'minting', failure: '' });
      const signal = authSignal;
      const madeIn = mint.workspaceId;
      void request(controlRequests.mintPlaygroundKey(madeIn))
        .then(parseMintedKey)
        .then((created) => {
          // A key for a workspace no longer selected is not this page's.
          if (signal.aborted || !mintStillWanted(minting.current, mintId, live.current.workspaceId)) return;
          if (created.token === null) throw new Error('The gateway did not return the key.');
          const token = created.token;
          const key: HeldKey = { token, preview: created.preview, source: 'session', expiresAt: created.expiresAt, rejected: false };
          const pasted = new Set(live.current.keys.filter((entry) => entry.source === 'pasted').map((entry) => entry.token));
          setKeys((held) => [key, ...held.filter((entry) => entry.source !== 'session')]);
          // Selected unless someone chose a pasted key meanwhile.
          setSelected((current) => (current !== null && pasted.has(current) ? current : token));
          setSessionKey({ status: 'ready', failure: '' });
        })
        .catch((error: unknown) => {
          if (!signal.aborted && mintStillWanted(minting.current, mintId, live.current.workspaceId)) setSessionKey(mintFailure(error));
        })
        .finally(() => {
          if (minting.current?.id === mintId) minting.current = null;
        });
    },
    [authSignal, mayUse, request, workspaceId],
  );

  const value: PlaygroundKeysValue = {
    keys,
    selected: selectedKey,
    usable: playgroundKeyUsable(selectedKey),
    identity: playgroundIdentity(selectedKey, workspaceId),
    sessionKey,
    workspaceId,
    makesSessionKey: mayUse && workspaceId !== null && sessionKey.status !== 'refused',
    ensureSessionKey,
    select: setSelected,
    add(key) {
      setKeys((held) => [...held.filter((entry) => entry.token !== key.token), key]);
      setSelected(key.token);
    },
    forget(token) {
      setKeys((held) => held.filter((entry) => entry.token !== token));
      setSelected((current) => (current === token ? null : current));
    },
    markRejected(token) {
      setKeys((held) => held.map((entry) => (entry.token === token ? { ...entry, rejected: true } : entry)));
    },
  };
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** The token as a key the playground can hold, or why it cannot be one; checked here, never sent. */
function pastedKey(raw: string): HeldKey | string {
  const token = raw.trim();
  const family = classifyAccessToken(token);
  if (family === 'vk' && token.startsWith(LEGACY_VIRTUAL_KEY_PREFIX)) return { token, preview: `${token.slice(0, 37)}…`, source: 'pasted', expiresAt: null, rejected: false };
  if (family === 'mk') return 'That is an admin key. The playground calls models, which take an API key (tokedex_ik_…).';
  const parsed = parseAccessToken(token, ['ik']);
  if (parsed === null) return family === 'ik' ? 'That key has a typo: its checksum does not match.' : 'That is not an API key (tokedex_ik_…).';
  return { token, preview: accessTokenPreview('ik', parsed.keyId), source: 'pasted', expiresAt: null, rejected: false };
}

function keyLabel(key: HeldKey): string {
  if (key.source === 'session') return key.expiresAt === null ? "This session's playground key" : `This session's playground key · ends ${relativeTime(key.expiresAt, Date.now())}`;
  return `${key.preview} · pasted API key`;
}

export function PlaygroundKeyPicker() {
  const id = useId();
  const held = usePlaygroundKeys();
  const scope = useWorkspaceScope();
  const place = held?.workspaceId == null || scope === null ? null : scope.name;
  const [draft, setDraft] = useState('');
  const [message, setMessage] = useState('');
  const [, setNow] = useState(() => Date.now());
  const [managing, setManaging] = useState(false);
  const pasteInput = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  // Opening the Playground is what makes the session's key, and a key that
  // ended or was refused is replaced the same way.
  const sessionUsable = playgroundKeyUsable(held?.keys.find((key) => key.source === 'session'));
  useEffect(() => {
    held?.ensureSessionKey();
  }, [held?.ensureSessionKey, sessionUsable]);
  if (held === null) return null;
  const sessionHeld = held.keys.find((key) => key.source === 'session');
  const pastedSelected = held.selected?.source === 'pasted';
  const status = held.sessionKey.status;
  function closeManagement() {
    setManaging(false);
    requestAnimationFrame(() => toggle.current?.focus());
  }
  return (
    <div className="key-picker" role="group" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}>
      <div className="key-picker-heading">
        <div className="key-picker-heading-copy">
          <span id={`${id}-title`} className="key-picker-title">
            Key for this playground
          </span>
          <p className="key-picker-summary" role="status" aria-live="polite">
            {held.selected !== null ? (
              <>
                <span>{keyLabel(held.selected)}</span>
                {held.selected.rejected && <span> · refused (expired or revoked)</span>}
              </>
            ) : status === 'minting' ? (
              <span>Creating this session's playground key…</span>
            ) : status === 'failed' ? (
              <span className="form-error">Couldn't create a playground key: {held.sessionKey.failure}</span>
            ) : status === 'refused' ? (
              <span>Your role {place === null ? 'here' : `in ${place}`} does not let you hold keys, so the playground cannot make one for you.</span>
            ) : !held.makesSessionKey ? (
              <span>Paste an API key to call models.</span>
            ) : (
              <span>Getting a key ready…</span>
            )}
          </p>
          <p id={`${id}-hint`} className="key-picker-hint">
            {status === 'refused'
              ? `Paste an API key, or ask an administrator for a Developer or Admin role ${place === null ? 'in this workspace' : `in ${place}`}.`
              : !held.makesSessionKey
              ? 'A pasted key is held in this tab only: it is forgotten when you sign out or reload.'
              : place === null
              ? 'Made for you and held in this tab only: it ends within the hour, when you sign out, or when you reload.'
              : `Made for you in ${place} and held in this tab only: it calls what ${place} allows, and its spend counts there. It ends within the hour, when you sign out, or when you reload.`}
          </p>
        </div>
        <div className="key-picker-actions">
          {status === 'failed' && (
            <button type="button" className="btn btn-secondary" onClick={() => held.ensureSessionKey(true)}>
              Try again
            </button>
          )}
          {pastedSelected && sessionHeld !== undefined && (
            <button type="button" className="btn btn-secondary" onClick={() => held.select(sessionHeld.token)}>
              Use the playground key
            </button>
          )}
          <button
            ref={toggle}
            type="button"
            className="btn btn-ghost key-picker-toggle"
            aria-expanded={managing}
            aria-controls={`${id}-management`}
            onClick={() => setManaging(!managing)}
          >
            {managing ? 'Close' : 'Use a different key'}
          </button>
        </div>
      </div>
      <div id={`${id}-management`} className="key-picker-management" hidden={!managing}>
        {held.keys.length > 1 && (
          <div className="key-picker-keys" role="group" aria-label="Held keys">
            {held.keys.map((key) => (
              <span key={key.token} className="key-picker-key" data-selected={held.selected?.token === key.token}>
                <button
                  type="button"
                  className="forget"
                  aria-pressed={held.selected?.token === key.token}
                  onClick={() => {
                    setMessage('');
                    held.select(key.token);
                    if (playgroundKeyUsable(key)) closeManagement();
                  }}
                >
                  {keyLabel(key)}
                  {key.rejected ? ' · refused (expired or revoked)' : ''}
                </button>
                {key.source === 'pasted' && (
                  <button
                    type="button"
                    className="forget"
                    aria-label={`Forget ${key.preview}`}
                    onClick={() => {
                      held.forget(key.token);
                      if (held.selected?.token === key.token && sessionHeld !== undefined) held.select(sessionHeld.token);
                      pasteInput.current?.focus();
                    }}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        <form
          className="key-picker-form"
          onSubmit={(event) => {
            event.preventDefault();
            const key = pastedKey(draft);
            setDraft('');
            if (typeof key === 'string') setMessage(key);
            else {
              setMessage('');
              held.add(key);
              closeManagement();
            }
          }}
        >
          <label className="sr-only" htmlFor={`${id}-paste`}>
            Paste an API key
          </label>
          <input ref={pasteInput} id={`${id}-paste`} className="input mono" type="password" autoComplete="off" spellCheck={false} placeholder="Paste an API key (tokedex_ik_…)" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <button type="submit" className="btn btn-secondary" disabled={draft.trim() === ''}>
            Use key
          </button>
        </form>
        <p className="field-hint">An API key of your own calls only the models it names, and its spend counts against its own budgets.</p>
      </div>
      <p className={message ? 'form-error' : 'sr-only'} role="status" aria-live="polite">
        {message}
      </p>
    </div>
  );
}
