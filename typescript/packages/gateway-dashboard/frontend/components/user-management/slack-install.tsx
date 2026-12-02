// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// Add to Slack in the browser. Continue in Slack starts a round trip and
// hands this tab to Slack; Slack sends the browser back to a page that only
// notes what came back in this tab's entry and moves on (`landFromSlack`,
// served by `slack-install-landing.tsx`); and the Alerts page, once the
// gateway has said who is signed in, finishes the round trip or lets it go
// (`useSlackInstallReturn`). The completion key lives only in this tab's
// sessionStorage, so only this tab can finish: a link opened anywhere else
// finds no entry and sends nothing.
//
// Letting go is best-effort: cancel burns the gateway's record of a round
// trip this tab will not finish (Slack said no to it, start's link was not
// Slack's, or a newer start replaced it), and a cancel that fails leaves the
// record to expire, unusable without the key the entry held. An answer that
// was not for it (another round trip's state, or none) leaves it waiting, so
// a stray link opened in this tab cannot end it. A round trip that has not come back, because the tab went
// Back from Slack, is left alone: it can still finish if the tab goes
// forward again. Someone who no longer administers alerts may not cancel, so
// their entry is dropped and the record left to expire.
//
// The handler, the landing and the return take the tab's storage, the
// gateway and the clock as arguments, so a test drives them without a
// browser.

import { useCallback, useEffect, useRef, useState } from 'react';
import { SLACK_INSTALL_REDIRECT_PATH, SLACK_INSTALL_RETURN_PATH, SLACK_INSTALL_STORAGE_KEY } from '../../../src/alert-slack-install-codes.js';
import type { RequestSpec } from '../../../src/client.js';
import {
  SLACK_INSTALL_RECHECK_DELAYS_MS,
  alertsRequests,
  isAlertAdmin,
  keepSlackInstallEntry,
  parseAlertChannel,
  parseSlackInstallEntry,
  parseSlackInstallStart,
  readSlackInstallEntry,
  slackInstallEntryAfterReturn,
  slackInstallEntryLive,
  slackInstallExpiredWords,
  slackInstallFinishedWords,
  slackInstallLandingWords,
  slackInstallOutcomeEnds,
  slackInstallOutcomeUnknown,
  slackInstallPageWords,
  slackInstallPurpose,
  slackInstallRecheckWords,
  slackInstallRefusalWords,
  slackInstallSettingsStale,
  slackInstallStartUsable,
  slackInstallUnknownWords,
  type SlackInstallEntry,
  type SlackInstallNotice,
  type SlackInstallPageRefusal,
  type SlackInstallPurpose,
  type SlackInstallStartBody,
  type SlackInstallStore,
} from '../../../src/user-management/alerts.js';
import type { AlertChannelView, AlertSlackInstallView } from '../../../src/user-management/shared-dto.js';
import { HttpError, needsStepUp, useGateway } from '../gateway.js';
import { useRequiredUserManagement } from './features.js';

/** Written and removed once before a round trip starts, to learn whether the browser keeps sessionStorage for the page. */
const PROBE_KEY = `${SLACK_INSTALL_STORAGE_KEY}-probe`;

/** What starting or finishing a round trip needs of the tab it runs in. */
export interface SlackInstallTab {
  /** This tab's sessionStorage; throws where the browser keeps none for the page. */
  readonly storage: () => SlackInstallStore;
  readonly request: (spec: RequestSpec) => Promise<unknown>;
  /** Runs a change, asking the person to confirm it is them when the gateway wants a fresh sign-in, then runs it once more. */
  readonly withStepUp: <T>(run: () => Promise<T>) => Promise<T>;
  readonly now: () => number;
  /** The Redirect URL the round trip runs with, for the words that ask for it to be added in Slack. */
  readonly redirectUrl: string | null;
}

function dropEntry(store: SlackInstallStore): void {
  try {
    store.removeItem(SLACK_INSTALL_STORAGE_KEY);
  } catch {
    // Storage that refuses even a removal keeps nothing to drop.
  }
}

/** Burns the gateway's record of a round trip this tab will not finish. Best-effort: its answer is never waited for. */
function letGo(tab: Pick<SlackInstallTab, 'request'>, entry: Pick<SlackInstallEntry, 'state' | 'completionKey'>): void {
  tab.request(alertsRequests.cancelSlackInstall({ state: entry.state, completionKey: entry.completionKey })).catch(() => undefined);
}

function pageNotice(refusal: SlackInstallPageRefusal, purpose: SlackInstallPurpose): SlackInstallNotice {
  return { tone: 'err', words: slackInstallPageWords(refusal, purpose), manageUrl: null };
}

function refusalNotice(error: unknown, redirectUrl: string | null, purpose: SlackInstallPurpose): SlackInstallNotice {
  if (error instanceof HttpError) return slackInstallRefusalWords(error, redirectUrl, purpose);
  return { tone: 'err', words: error instanceof Error ? error.message : String(error), manageUrl: null };
}

/** This tab's sessionStorage, once a probe written and removed shows the browser keeps it for the page; null where it does not. */
function usableStorage(storage: () => SlackInstallStore): SlackInstallStore | null {
  try {
    const store = storage();
    store.setItem(PROBE_KEY, '1');
    store.removeItem(PROBE_KEY);
    return store;
  } catch {
    return null;
  }
}

/**
 * Whether this tab can keep a round trip, by the same probe Continue in
 * Slack makes: asked before a Slack app is connected for one, so a browser
 * that keeps no sessionStorage for the page connects nothing it cannot use.
 */
export function slackInstallStorageUsable(storage: () => SlackInstallStore): boolean {
  return usableStorage(storage) !== null;
}

/**
 * Continue in Slack: start a round trip for a new channel, or for a channel
 * to choose a Slack channel for again, keep it in this tab, and send the tab
 * to Slack. Resolves with what to tell the person when the tab stays here,
 * and null once it is on its way, or once whoever asked stopped wanting it
 * (`signal`, as a drawer closed while start was under way): that round trip
 * is let go and the tab stays. Nothing is sent where the browser keeps no
 * sessionStorage for the page. An earlier round trip in this tab is let go
 * before the new one starts; one that cannot be kept, or whose link is not
 * Slack's authorize page for it, is let go at once and the tab stays. A
 * refusal saying the delivery settings the page read are out of date (the
 * Slack app is gone, or the replica cannot run Add to Slack) has them read
 * again (`settingsChanged`).
 */
export async function continueInSlack(
  tab: SlackInstallTab & { readonly assign: (url: string) => void; readonly settingsChanged: () => void },
  body: SlackInstallStartBody,
  signal?: AbortSignal,
): Promise<SlackInstallNotice | null> {
  const purpose = slackInstallPurpose(body);
  const store = usableStorage(tab.storage);
  if (store === null) return pageNotice('storage_unavailable', purpose);
  let earlier: string | null;
  try {
    earlier = store.getItem(SLACK_INSTALL_STORAGE_KEY);
  } catch {
    return pageNotice('storage_unavailable', purpose);
  }
  if (earlier !== null) {
    const entry = parseSlackInstallEntry(earlier);
    if (entry !== null) letGo(tab, entry);
    dropEntry(store);
  }
  let started: AlertSlackInstallView;
  try {
    started = parseSlackInstallStart(await tab.withStepUp(() => tab.request(alertsRequests.startSlackInstall(body))));
  } catch (error) {
    if (error instanceof HttpError && slackInstallSettingsStale(error)) tab.settingsChanged();
    return refusalNotice(error, tab.redirectUrl, purpose);
  }
  if (signal?.aborted === true) {
    letGo(tab, started);
    return null;
  }
  if (!slackInstallStartUsable(started)) {
    letGo(tab, started);
    return pageNotice('could_not_start', purpose);
  }
  try {
    keepSlackInstallEntry(store, { state: started.state, completionKey: started.completionKey, startedAt: tab.now(), purpose });
  } catch {
    letGo(tab, started);
    return pageNotice('storage_unavailable', purpose);
  }
  tab.assign(started.authorizeUrl);
  return null;
}

/** Continue in Slack, from a page: what to tell the person when the tab stays, or null once it is on its way to Slack or `signal` let it go. */
export type ContinueInSlack = (body: SlackInstallStartBody, signal?: AbortSignal) => Promise<SlackInstallNotice | null>;

/**
 * Continue in Slack from this browser tab, with the Redirect URL the replica
 * that answered runs Add to Slack with, and what reads the delivery settings
 * again when start says they are out of date.
 */
export function useContinueInSlack(redirectUrl: string | null, settingsChanged: () => void): ContinueInSlack {
  const { withStepUp } = useRequiredUserManagement();
  const { request } = useGateway();
  return useCallback(
    (body: SlackInstallStartBody, signal?: AbortSignal) =>
      continueInSlack(
        { storage: () => window.sessionStorage, request: (spec) => request(spec), withStepUp, now: Date.now, redirectUrl, assign: (url) => window.location.assign(url), settingsChanged },
        body,
        signal,
      ),
    [request, withStepUp, redirectUrl, settingsChanged],
  );
}

/**
 * Calls `restored` each time the browser brings the page back from its
 * back/forward cache, as Back on Slack's page may: a tab that left for Slack
 * is here again, as it was when it left. Returns what stops listening.
 */
export function onRestoredFromCache(target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>, restored: () => void): () => void {
  const listener = (event: Event): void => {
    if ((event as PageTransitionEvent).persisted) restored();
  };
  target.addEventListener('pageshow', listener);
  return () => target.removeEventListener('pageshow', listener);
}

/** What the page Slack sends the browser back to needs of its tab. */
export interface SlackLandingTab {
  /** This tab's sessionStorage; throws where the browser keeps none for the page. */
  readonly storage: () => SlackInstallStore;
  /** The query Slack sent the browser back with. */
  readonly search: string;
  readonly now: number;
  /** Sends the browser on, in place of the page's history entry. */
  readonly replace: (path: string) => void;
  /** Puts `path` in place of the page's URL in its history entry, without going anywhere. */
  readonly rewrite: (path: string) => void;
}

/**
 * Where the page Slack sends the browser back to leaves the tab: on its way
 * to Alerts, or staying with nothing noted, saying so for what the tab's
 * round trip was for (`add` when it keeps none it can read).
 */
export type SlackLanding = { readonly kind: 'returning' } | { readonly kind: 'not_started'; readonly purpose: SlackInstallPurpose };

/**
 * What the page Slack sends the browser back to does with what Slack sent:
 * notes it in this tab's entry and sends the tab on to Alerts (`returning`),
 * or, with no round trip of this tab's still waiting for Slack, or storage
 * that refuses, writes nothing and stays (`not_started`), rewriting its URL
 * so nothing Slack sent stays in the address. An entry it read but could not
 * use, too old or already noted, still says what it was for. It sends no
 * request either way.
 */
export function landFromSlack(tab: SlackLandingTab): SlackLanding {
  let found: SlackInstallEntry | null = null;
  let noted = false;
  try {
    const store = tab.storage();
    found = readSlackInstallEntry(store);
    const entry = slackInstallEntryAfterReturn(found, tab.search, tab.now);
    if (entry !== 'missing') {
      keepSlackInstallEntry(store, entry);
      noted = true;
    }
  } catch {
    // Storage that refuses notes nothing, so there is nothing for Alerts to finish.
  }
  if (noted) {
    tab.replace(SLACK_INSTALL_RETURN_PATH);
    return { kind: 'returning' };
  }
  tab.rewrite(SLACK_INSTALL_REDIRECT_PATH);
  return { kind: 'not_started', purpose: found?.purpose ?? 'add' };
}

/** What that page shows: on its way to Alerts, or why nothing was created or changed. It never shows a value Slack sent. */
export function SlackLandingPage({ landing }: { landing: SlackLanding }) {
  return (
    <main className="slack-landing">
      {landing.kind === 'returning' ? (
        <>
          <h1>Returning to the gateway…</h1>
          <a className="btn btn-secondary" href={SLACK_INSTALL_RETURN_PATH}>
            Continue
          </a>
        </>
      ) : (
        <>
          <h1>{landing.purpose === 'reconnect' ? 'Nothing changed' : 'Nothing was created'}</h1>
          <p>{slackInstallPageWords('not_started', landing.purpose)}</p>
          <a className="btn btn-secondary" href={SLACK_INSTALL_RETURN_PATH}>
            Open Alerts
          </a>
        </>
      )}
    </main>
  );
}

/** What the Alerts page shows once a round trip came back to it. */
export interface SlackInstallReturn {
  readonly notice: SlackInstallNotice;
  /** The channel added or reconnected; null when none was, or when the page cannot tell. */
  readonly channel: AlertChannelView | null;
  /** Whether complete's answer never reached the page, so the gateway may have added or reconnected the channel all the same. */
  readonly uncertain: boolean;
}

/** A refusal of complete after Slack made a webhook: the round trip is used up, so it is told as it is, never confirmed and sent again. */
class WebhookLeft extends Error {
  constructor(readonly refusal: HttpError) {
    super(refusal.message);
  }
}

/** What finishing says when complete's answer never reached the page. */
function unknownReturn(purpose: SlackInstallPurpose): SlackInstallReturn {
  return { notice: { tone: 'err', words: slackInstallUnknownWords(purpose), manageUrl: null }, channel: null, uncertain: true };
}

/**
 * Finish the round trip Slack sent back with a code: out of the tab before
 * the request, so a reload while it is under way never sends it twice, and
 * back in it while the person confirms it is them, since a confirmation
 * through their identity provider leaves the page and finishes when it
 * comes back. A confirmation declined leaves the round trip untouched, so it
 * is let go. A refusal saying Slack made a webhook is never a reason to
 * confirm, whatever its code: complete used the round trip up before asking
 * Slack, so only where to remove the webhook is left to say. An answer that
 * never arrived, or arrived as a proxy's or naming no channel, says the page
 * cannot tell what happened: complete may have saved the channel, and the
 * round trip is used up either way, so nothing is sent again.
 */
async function finish(tab: SlackInstallTab, store: SlackInstallStore, entry: SlackInstallEntry, code: string): Promise<SlackInstallReturn> {
  const body = { state: entry.state, code, completionKey: entry.completionKey };
  let confirming = false;
  const run = async (): Promise<unknown> => {
    dropEntry(store);
    confirming = false;
    try {
      return await tab.request(alertsRequests.completeSlackInstall(body));
    } catch (error) {
      if (error instanceof HttpError && error.extra['slackWebhookLeft'] === true) throw new WebhookLeft(error);
      if (needsStepUp(error)) {
        confirming = true;
        try {
          keepSlackInstallEntry(store, entry);
        } catch {
          // Without storage the round trip still finishes if the person confirms here.
        }
      }
      throw error;
    }
  };
  try {
    const channel = parseAlertChannel(await tab.withStepUp(run));
    if (channel.id === '') return unknownReturn(entry.purpose);
    return { notice: { tone: 'ok', words: slackInstallFinishedWords(channel, entry.purpose), manageUrl: null }, channel, uncertain: false };
  } catch (error) {
    if (!confirming) {
      if (error instanceof WebhookLeft) return { notice: refusalNotice(error.refusal, tab.redirectUrl, entry.purpose), channel: null, uncertain: false };
      if (slackInstallOutcomeUnknown(error instanceof HttpError ? error : null)) return unknownReturn(entry.purpose);
      return { notice: refusalNotice(error, tab.redirectUrl, entry.purpose), channel: null, uncertain: false };
    }
    dropEntry(store);
    letGo(tab, entry);
    return { notice: pageNotice('confirmation_declined', entry.purpose), channel: null, uncertain: false };
  }
}

/**
 * What the Alerts page does with the round trip this tab keeps, once the
 * gateway has said who is signed in (`admin`: whether they administer
 * alerts). Resolves with what to tell them, or null when there is nothing:
 * no entry, one that has not come back from Slack, or one dropped for
 * someone who no longer administers alerts. An entry too old to finish is
 * dropped, telling them only when it had come back; a code for this tab's
 * round trip is sent to complete; a cancel or refusal for it is let go. An
 * answer that was not for it (another round trip's state, or none) leaves it
 * waiting, so a stray link opened in this tab cannot end the one it started.
 */
export async function returnFromSlack(tab: SlackInstallTab & { readonly admin: boolean }): Promise<SlackInstallReturn | null> {
  let store: SlackInstallStore;
  let raw: string | null;
  try {
    store = tab.storage();
    raw = store.getItem(SLACK_INSTALL_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  const entry = parseSlackInstallEntry(raw);
  if (entry === null || !tab.admin) {
    dropEntry(store);
    return null;
  }
  if (!slackInstallEntryLive(entry, tab.now())) {
    dropEntry(store);
    return entry.outcome === undefined ? null : { notice: { tone: 'err', words: slackInstallExpiredWords(entry.purpose), manageUrl: null }, channel: null, uncertain: false };
  }
  if (entry.outcome === undefined) return null;
  if (entry.outcome === 'returned') return finish(tab, store, entry, entry.code);
  if (slackInstallOutcomeEnds(entry.outcome)) {
    dropEntry(store);
    letGo(tab, entry);
  } else {
    try {
      keepSlackInstallEntry(store, { state: entry.state, completionKey: entry.completionKey, startedAt: entry.startedAt, purpose: entry.purpose });
    } catch {
      // Storage that refuses now keeps nothing to finish, as at the landing; the gateway's record lapses on its own.
    }
  }
  return { notice: { tone: 'err', words: slackInstallLandingWords(entry.outcome, entry.purpose), manageUrl: null }, channel: null, uncertain: false };
}

export interface SlackInstallReturnState {
  /** What the round trip that came back ended with, until it is dismissed. */
  readonly returned: SlackInstallReturn | null;
  dismiss(): void;
}

/**
 * The Alerts page's side of a round trip that came back from Slack: acted on
 * once, as soon as the gateway has said who is signed in, whichever tab of
 * the page shows.
 */
export function useSlackInstallReturn(): SlackInstallReturnState {
  const { me, withStepUp } = useRequiredUserManagement();
  const { request } = useGateway();
  const [back, setBack] = useState<SlackInstallReturn | null>(null);
  const acted = useRef(false);
  useEffect(() => {
    if (me === null || acted.current) return;
    acted.current = true;
    void returnFromSlack({
      storage: () => window.sessionStorage,
      request: (spec) => request(spec),
      withStepUp,
      now: Date.now,
      redirectUrl: `${window.location.origin}${SLACK_INSTALL_REDIRECT_PATH}`,
      admin: isAlertAdmin(me),
    }).then((result) => result !== null && setBack(result));
  }, [me, request, withStepUp]);
  const dismiss = useCallback(() => setBack(null), []);
  return { returned: back, dismiss };
}

/**
 * Reads again (`reload`) at each of `delays`: by default the channels at
 * each of `SLACK_INSTALL_RECHECK_DELAYS_MS`, since complete goes on without
 * the browser, and one whose answer was lost may save its channel after the
 * read the page makes at once. Returns what stops the reads not yet made,
 * for when the notice is dismissed, what was awaited shows, or the tab is
 * left.
 */
export function watchSlackInstallRechecks(reload: () => void, delays: readonly number[] = SLACK_INSTALL_RECHECK_DELAYS_MS): () => void {
  const timers = delays.map((delay) => setTimeout(reload, delay));
  return () => {
    for (const timer of timers) clearTimeout(timer);
  };
}

/** Check again on a notice that cannot tell what complete did: the read it makes, whether one is under way, and when the last landed. */
export interface SlackInstallRecheck {
  readonly run: () => void;
  readonly checking: boolean;
  readonly readAt: number | null;
}

/**
 * A round trip's notice: its words, where to remove a webhook Slack made that
 * this gateway did not keep, a test send for a channel just added, and a
 * fresh read of the channels when the page cannot tell whether one was,
 * showing while it is under way and when the last one landed.
 */
export function SlackInstallNoticeBanner({ notice, onTest, recheck, onDismiss }: { notice: SlackInstallNotice; onTest?: () => void; recheck?: SlackInstallRecheck; onDismiss: () => void }) {
  const lastRead = recheck === undefined ? null : slackInstallRecheckWords(recheck.readAt);
  return (
    <div className={notice.tone === 'err' ? 'um-banner err' : 'um-banner'} role={notice.tone === 'err' ? 'alert' : 'status'}>
      <span>{notice.words}</span>
      {notice.manageUrl !== null && (
        <a className="doc-link" href={notice.manageUrl} target="_blank" rel="noopener noreferrer">
          Incoming Webhooks in Slack ↗
        </a>
      )}
      {onTest !== undefined && (
        <button type="button" className="btn btn-ghost" onClick={onTest}>
          Send test
        </button>
      )}
      {recheck !== undefined && (
        <button type="button" className="btn btn-ghost" disabled={recheck.checking} onClick={recheck.run}>
          {recheck.checking ? 'Checking…' : 'Check again'}
        </button>
      )}
      {lastRead !== null && <span className="notice">{lastRead}</span>}
      <button type="button" className="btn btn-ghost push-end" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}
