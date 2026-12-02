// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SLACK_AUTHORIZE_URL, SLACK_INSTALL_RETURN_PATH, SLACK_INSTALL_STORAGE_KEY, SLACK_INSTALL_TTL_MS } from '../../../src/alert-slack-install-codes.js';
import type { RequestSpec } from '../../../src/client.js';
import {
  SLACK_APP_RECHECK_DELAYS_MS,
  SLACK_INSTALL_RECHECK_DELAYS_MS,
  slackInstallExpiredWords,
  slackInstallLandingWords,
  slackInstallPageWords,
  slackInstallRecheckWords,
  slackInstallUnknownWords,
  type SlackInstallEntry,
  type SlackInstallStore,
} from '../../../src/user-management/alerts.js';
import { HttpError, controlRefusal } from '../gateway.js';
import {
  SlackInstallNoticeBanner,
  SlackLandingPage,
  continueInSlack,
  landFromSlack,
  onRestoredFromCache,
  returnFromSlack,
  watchSlackInstallRechecks,
  type SlackInstallTab,
  type SlackLanding,
} from './slack-install.js';
import { retryAfterStepUp } from './step-up.js';

const STATE = `S${'t'.repeat(42)}`;
const KEY = `K${'k'.repeat(42)}`;
const NEW_STATE = `N${'n'.repeat(42)}`;
const NEW_KEY = `M${'m'.repeat(42)}`;
const NOW = 5_000_000;
const REDIRECT = 'https://gw.example.com/alerts/slack/';
const INSTALLS = '/control/v1/alert-slack/installs';

function authorizeUrl(state: string, host = SLACK_AUTHORIZE_URL): string {
  return `${host}?client_id=1.2&scope=${encodeURIComponent('incoming-webhook,team:read')}&redirect_uri=${encodeURIComponent(REDIRECT)}&state=${state}`;
}

const STARTED = { object: 'alert_slack_install', authorizeUrl: authorizeUrl(NEW_STATE), state: NEW_STATE, completionKey: NEW_KEY };

/** A connection as complete answers with it. */
const ADDED = {
  object: 'alert_channel',
  id: 'ach_01J9ZX0000000000000000CH03',
  kind: 'slack',
  name: 'finance-alerts',
  enabled: true,
  filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false },
  email: null,
  slack: { channelName: 'finance-alerts', teamName: 'Acme', manageUrl: 'https://api.slack.com/apps/A0CANARYAPP/incoming-webhooks', currentApp: true },
  destinationSetBy: { kind: 'user', id: 'usr_1', displayName: 'Ada', current: true },
};

/** A tab's sessionStorage, in memory, or one that refuses as a browser blocking it does. */
function memoryStore(entry?: SlackInstallEntry | string): SlackInstallStore & { readonly items: Map<string, string> } {
  const items = new Map<string, string>(entry === undefined ? [] : [[SLACK_INSTALL_STORAGE_KEY, typeof entry === 'string' ? entry : JSON.stringify(entry)]]);
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value), removeItem: (key) => void items.delete(key) };
}

function refusingStore(): SlackInstallStore {
  const refuse = (): never => {
    throw new Error('The operation is insecure.');
  };
  return { getItem: refuse, setItem: refuse, removeItem: refuse };
}

function stored(store: { readonly items: Map<string, string> }): unknown {
  const raw = store.items.get(SLACK_INSTALL_STORAGE_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
}

interface Sent {
  readonly url: string;
  readonly body: unknown;
}

/**
 * A tab whose gateway answers each request with `answer`, recording what was
 * sent and each time the delivery settings were to be read again; it
 * confirms a step-up with `confirm`, as the "Confirm it's you" dialog does,
 * and sends the browser nowhere.
 */
function tab(store: SlackInstallStore, answer: (sent: Sent, index: number) => unknown, options: { readonly confirm?: () => Promise<void> } = {}) {
  const sent: Sent[] = [];
  const assigned: string[] = [];
  const rereads = { count: 0 };
  const value: SlackInstallTab & { readonly assign: (url: string) => void; readonly settingsChanged: () => void; readonly admin: boolean } = {
    storage: () => store,
    request: async (spec: RequestSpec) => {
      const one = { url: spec.url, body: spec.body === undefined ? undefined : JSON.parse(spec.body) };
      sent.push(one);
      const reply = answer(one, sent.length - 1);
      if (reply instanceof Error) throw reply;
      return reply;
    },
    withStepUp: (run) => retryAfterStepUp(run, options.confirm ?? (() => Promise.reject(new Error('Cancelled: the change needs you to confirm it is you.')))),
    now: () => NOW,
    redirectUrl: REDIRECT,
    assign: (url) => void assigned.push(url),
    settingsChanged: () => void (rereads.count += 1),
    admin: true,
  };
  return { tab: value, sent, assigned, rereads };
}

const STEP_UP = new HttpError(403, 'confirm it is you: sign in again to continue', 'reauthentication_required');

function urls(sent: readonly Sent[]): readonly string[] {
  return sent.map((one) => one.url);
}

describe('Continue in Slack', () => {
  it('sends nothing where the browser keeps no sessionStorage for the page, and says to paste instead', async () => {
    const { tab: refusing, sent, assigned } = tab(refusingStore(), () => STARTED);
    assert.deepEqual(await continueInSlack(refusing, { name: 'Finance' }), { tone: 'err', words: slackInstallPageWords('storage_unavailable', 'add'), manageUrl: null });
    assert.deepEqual([sent, assigned], [[], []]);
  });







  it('has the delivery settings read again when start says the Slack app is gone or this replica cannot run Add to Slack, and only then', async () => {
    const gone = new HttpError(409, 'no Slack app is connected; connect one under Slack app, then choose Add to Slack again', 'slack_app_not_connected');
    const reconnect = tab(memoryStore(), () => gone);
    assert.deepEqual(await continueInSlack(reconnect.tab, { reconnect: { channelId: ADDED.id } }), {
      tone: 'err',
      words: 'No Slack app is connected any more, so nothing changed. Connect one on the Slack app card under Settings, then choose Reconnect again.',
      manageUrl: null,
      slackAppGone: true,
    });
    assert.equal(reconnect.rereads.count, 1);
    const unavailable = tab(memoryStore(), () => new HttpError(409, 'x', 'slack_install_unavailable', { reason: 'public_url_unset' }));
    await continueInSlack(unavailable.tab, {});
    assert.equal(unavailable.rereads.count, 1);
    for (const refusal of [new HttpError(400, 'an install has at most 10 alert channels; remove one first', 'validation_failed'), STEP_UP]) {
      const other = tab(memoryStore(), () => refusal);
      await continueInSlack(other.tab, {});
      assert.equal(other.rereads.count, 0, refusal.message);
    }
  });

  it('lets the round trip go and stays, keeping nothing, when whoever asked stopped wanting it before start answered', async () => {
    const store = memoryStore();
    const closed = new AbortController();
    const { tab: browser, sent, assigned } = tab(store, (one) => {
      // The drawer closes while start is under way.
      if (one.url === INSTALLS) closed.abort();
      return one.url === INSTALLS ? STARTED : null;
    });
    assert.equal(await continueInSlack(browser, { name: 'Finance' }, closed.signal), null);
    assert.deepEqual(urls(sent), [INSTALLS, `${INSTALLS}/cancel`]);
    assert.deepEqual(sent[1]?.body, { state: NEW_STATE, completionKey: NEW_KEY });
    assert.deepEqual([assigned, stored(store)], [[], undefined], 'never sent to Slack, and nothing kept to finish');
  });

  it('notices only a page the browser brings back from its back/forward cache, until it stops listening', () => {
    const page = new EventTarget();
    let restored = 0;
    const stop = onRestoredFromCache(page, () => void (restored += 1));
    const pageshow = (persisted: boolean) => page.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
    pageshow(false);
    assert.equal(restored, 0, 'a page loaded afresh');
    pageshow(true);
    assert.equal(restored, 1);
    stop();
    pageshow(true);
    assert.equal(restored, 1);
  });

  it('asks the person to confirm it is them before Slack, then starts once more', async () => {
    let confirmed = 0;
    const { tab: browser, sent, assigned } = tab(memoryStore(), (_one, index) => (index === 0 ? STEP_UP : STARTED), { confirm: async () => void (confirmed += 1) });
    assert.equal(await continueInSlack(browser, {}), null);
    assert.deepEqual([confirmed, urls(sent), assigned], [1, [INSTALLS, INSTALLS], [STARTED.authorizeUrl]]);
  });
});

/**
 * The page Slack sent the browser back to, in a tab keeping `entry` (or with
 * `store` as its storage), with Slack's query: what it did, where it sent
 * the browser or what it put in place of its own URL, and what the tab keeps
 * afterwards.
 */
function land(search: string, entry: SlackInstallEntry | string | null, store?: SlackInstallStore) {
  const memory = memoryStore(entry ?? undefined);
  const writes: string[] = [];
  const replaced: string[] = [];
  const rewritten: string[] = [];
  const landing: SlackLanding = landFromSlack({
    storage: () => store ?? { ...memory, setItem: (key, value) => void (writes.push(key), memory.setItem(key, value)) },
    search,
    now: NOW,
    replace: (path) => void replaced.push(path),
    rewrite: (path) => void rewritten.push(path),
  });
  return { landing, writes, replaced, rewritten, kept: stored(memory) };
}

describe('the page Slack sends the browser back to', () => {
  const pending: SlackInstallEntry = { state: STATE, completionKey: KEY, startedAt: NOW - 30_000, purpose: 'add' };


  it('notes every other answer without its code, and sends the tab on all the same, so Alerts says what came back', () => {
    for (const [search, outcome] of [
      [`?code=1234&state=${NEW_STATE}`, 'mismatch'],
      [`?error=access_denied&state=${STATE}`, 'cancelled'],
      [`?error=invalid_scope&state=${STATE}`, 'refused'],
      [`?error=access_denied&state=${NEW_STATE}`, 'mismatch'],
      [`?code=a%20b&state=${STATE}`, 'refused'],
      ['', 'malformed'],
    ] as const) {
      const back = land(search, pending);
      assert.deepEqual(back.kept, { ...pending, outcome }, search);
      assert.deepEqual(back.replaced, [SLACK_INSTALL_RETURN_PATH], search);
    }
  });


  it('says a Reconnect it found but could not use changed nothing, and to choose Reconnect again', () => {
    const crafted = `?code=1234.5678.ab&state=${STATE}`;
    const reconnecting: SlackInstallEntry = { ...pending, purpose: 'reconnect' };
    for (const entry of [{ ...reconnecting, startedAt: NOW - SLACK_INSTALL_TTL_MS }, { ...reconnecting, outcome: 'returned', code: 'first' } as const]) {
      const back = land(crafted, entry);
      assert.deepEqual([back.landing, back.writes], [{ kind: 'not_started', purpose: 'reconnect' }, []]);
    }
    const unwritable = land(crafted, reconnecting, { ...refusingStore(), getItem: () => JSON.stringify(reconnecting) });
    assert.deepEqual(unwritable.landing, { kind: 'not_started', purpose: 'reconnect' });
    const html = renderToStaticMarkup(<SlackLandingPage landing={{ kind: 'not_started', purpose: 'reconnect' }} />);
    assert.equal(html, `<main class="slack-landing"><h1>Nothing changed</h1><p>${slackInstallPageWords('not_started', 'reconnect')}</p><a class="btn btn-secondary" href="/alerts/?tab=delivery">Open Alerts</a></main>`);
    assert.doesNotMatch(html, /Create Slack connection|was created/);
  });

  it('renders no value from the query, inline script or style, and links only to Alerts', () => {
    const returning = renderToStaticMarkup(<SlackLandingPage landing={{ kind: 'returning' }} />);
    assert.equal(returning, '<main class="slack-landing"><h1>Returning to the gateway…</h1><a class="btn btn-secondary" href="/alerts/?tab=delivery">Continue</a></main>');
    const stayed = renderToStaticMarkup(<SlackLandingPage landing={{ kind: 'not_started', purpose: 'add' }} />);
    assert.equal(stayed, `<main class="slack-landing"><h1>Nothing was created</h1><p>${slackInstallPageWords('not_started', 'add')}</p><a class="btn btn-secondary" href="/alerts/?tab=delivery">Open Alerts</a></main>`);
  });
});

describe('the Alerts page\'s side of a round trip that came back', () => {
  const pending: SlackInstallEntry = { state: STATE, completionKey: KEY, startedAt: NOW - 60_000, purpose: 'add' };
  const returned: SlackInstallEntry = { ...pending, outcome: 'returned', code: '1234.5678.ab' };


  it('drops the entry of someone who no longer administers alerts, an entry too old to finish, and one it cannot read, sending nothing', async () => {
    const nonAdmin = memoryStore(returned);
    const lost = tab(nonAdmin, () => ADDED);
    assert.equal(await returnFromSlack({ ...lost.tab, admin: false }), null);
    assert.deepEqual([stored(nonAdmin), lost.sent], [undefined, []]);
    const oldBack = memoryStore({ ...returned, startedAt: NOW - SLACK_INSTALL_TTL_MS });
    const expired = tab(oldBack, () => ADDED);
    assert.deepEqual(await returnFromSlack(expired.tab), { notice: { tone: 'err', words: slackInstallExpiredWords('add'), manageUrl: null }, channel: null, uncertain: false });
    const oldAway = memoryStore({ ...pending, startedAt: NOW - SLACK_INSTALL_TTL_MS });
    const quiet = tab(oldAway, () => ADDED);
    assert.equal(await returnFromSlack(quiet.tab), null, 'one that never came back is dropped quietly');
    const garbled = memoryStore('{"state":"x"}');
    const unreadable = tab(garbled, () => ADDED);
    assert.equal(await returnFromSlack(unreadable.tab), null);
    for (const store of [oldBack, oldAway, garbled]) assert.equal(stored(store), undefined);
    assert.deepEqual([...expired.sent, ...quiet.sent, ...unreadable.sent], []);
  });


  it('keeps the round trip in the tab while the person confirms it is them, and finishes with the same code', async () => {
    const store = memoryStore(returned);
    let duringConfirmation: unknown;
    const { tab: browser, sent } = tab(store, (_one, index) => (index === 0 ? STEP_UP : ADDED), {
      confirm: async () => {
        duringConfirmation = stored(store);
      },
    });
    const back = await returnFromSlack(browser);
    assert.deepEqual(duringConfirmation, returned, 'a confirmation through an identity provider leaves the page, and finishes when it comes back');
    assert.deepEqual(urls(sent), [`${INSTALLS}/complete`, `${INSTALLS}/complete`]);
    assert.deepEqual(sent[1]?.body, sent[0]?.body);
    assert.equal(back?.notice.tone, 'ok');
    assert.equal(stored(store), undefined);
  });

  it('lets the round trip go when the person does not confirm it is them', async () => {
    const store = memoryStore(returned);
    const { tab: browser, sent } = tab(store, (one) => (one.url.endsWith('/complete') ? STEP_UP : null));
    assert.deepEqual(await returnFromSlack(browser), { notice: { tone: 'err', words: slackInstallPageWords('confirmation_declined', 'add'), manageUrl: null }, channel: null, uncertain: false });
    assert.deepEqual(sent.at(-1), { url: `${INSTALLS}/cancel`, body: { state: STATE, completionKey: KEY } });
    assert.equal(stored(store), undefined);
  });

  it('lets the round trip go on a cancel or refusal for it, with its words', async () => {
    for (const outcome of ['cancelled', 'refused'] as const) {
      const store = memoryStore({ ...pending, outcome });
      const { tab: browser, sent } = tab(store, () => null);
      assert.deepEqual(await returnFromSlack(browser), { notice: { tone: 'err', words: slackInstallLandingWords(outcome, 'add'), manageUrl: null }, channel: null, uncertain: false }, outcome);
      assert.deepEqual(sent, [{ url: `${INSTALLS}/cancel`, body: { state: STATE, completionKey: KEY } }], `${outcome}: the tab's own values`);
      assert.equal(stored(store), undefined);
    }
  });


  it('says a Reconnect reconnected the connection, or that nothing changed, and to choose Reconnect again', async () => {
    const store = memoryStore({ ...returned, purpose: 'reconnect' });
    const finished = await returnFromSlack(tab(store, () => ({ ...ADDED, name: 'Finance' })).tab);
    assert.deepEqual(finished?.notice, { tone: 'ok', words: 'Reconnected Finance to #finance-alerts (Acme).', manageUrl: null });
    assert.equal(finished?.channel?.id, ADDED.id);
    const cancelled = await returnFromSlack(tab(memoryStore({ ...pending, purpose: 'reconnect', outcome: 'cancelled' }), () => null).tab);
    assert.equal(cancelled?.notice.words, 'You cancelled in Slack. Nothing changed.');
    const expired = await returnFromSlack(tab(memoryStore({ ...returned, purpose: 'reconnect' }), () => new HttpError(410, 'x', 'slack_install_expired')).tab);
    assert.equal(expired?.notice.words, 'That Slack round trip expired or was already used. Choose Reconnect again.');
  });



  it('says the page cannot tell whether the connection was created when complete\'s answer never reached it, and sends nothing again', async () => {
    for (const [name, answer] of [
      ['a connection reset after the gateway saved the connection', new TypeError('Failed to fetch')],
      ['the session guard, which can end a request already sent', new DOMException('Authentication session ended', 'AbortError')],
      ["a proxy's error page", controlRefusal(502, '<html>Bad Gateway</html>')],
      ["a load balancer's empty timeout", controlRefusal(504, '')],
      ['a success whose body is not JSON', null],
      ['a success naming no connection', { object: 'alert_channel' }],
    ] as const) {
      const store = memoryStore(returned);
      const { tab: browser, sent } = tab(store, () => answer);
      assert.deepEqual(await returnFromSlack(browser), { notice: { tone: 'err', words: slackInstallUnknownWords('add'), manageUrl: null }, channel: null, uncertain: true }, name);
      assert.deepEqual(urls(sent), [`${INSTALLS}/complete`], `${name}: the round trip is used up either way, so nothing is let go or sent again`);
      assert.equal(stored(store), undefined, `${name}: nothing kept to send again`);
    }
    const reconnect = await returnFromSlack(tab(memoryStore({ ...returned, purpose: 'reconnect' }), () => new TypeError('Failed to fetch')).tab);
    assert.deepEqual(reconnect, { notice: { tone: 'err', words: slackInstallUnknownWords('reconnect'), manageUrl: null }, channel: null, uncertain: true });
    let confirmed = 0;
    const store = memoryStore(returned);
    const afterConfirming = tab(store, (_one, index) => (index === 0 ? STEP_UP : new TypeError('Failed to fetch')), { confirm: async () => void (confirmed += 1) });
    assert.equal((await returnFromSlack(afterConfirming.tab))?.uncertain, true, 'a confirmation given is not one declined');
    assert.deepEqual([confirmed, urls(afterConfirming.sent), stored(store)], [1, [`${INSTALLS}/complete`, `${INSTALLS}/complete`], undefined]);
  });


  it('shows a notice with its link and a test send, never as a script', () => {
    const html = renderToStaticMarkup(
      <SlackInstallNoticeBanner notice={{ tone: 'err', words: 'Slack made a webhook.', manageUrl: 'https://api.slack.com/apps/A0' }} onTest={() => undefined} onDismiss={() => undefined} />,
    );
    assert.match(html, /^<div class="um-banner err" role="alert"><span>Slack made a webhook\.<\/span>/);
    assert.ok(html.includes('<a class="doc-link" href="https://api.slack.com/apps/A0" target="_blank" rel="noopener noreferrer">Incoming Webhooks in Slack ↗</a>'));
    assert.deepEqual([...html.matchAll(/<button [^>]*>([^<]*)<\/button>/g)].map(([, label]) => label), ['Send test', 'Dismiss']);
    assert.match(renderToStaticMarkup(<SlackInstallNoticeBanner notice={{ tone: 'ok', words: 'Created.', manageUrl: null }} onDismiss={() => undefined} />), /^<div class="um-banner" role="status"><span>Created\.<\/span><button/);
  });

  it('offers to read the connections again only when it is given a way to, showing a read under way and when the last landed', () => {
    const buttons = (html: string) => [...html.matchAll(/<button ([^>]*)>([^<]*)<\/button>/g)].map(([, attributes, label]) => `${label}${attributes!.includes('disabled') ? ' (disabled)' : ''}`);
    const notice = { tone: 'err', words: slackInstallUnknownWords('add'), manageUrl: null } as const;
    const banner = (recheck?: { readonly checking: boolean; readonly readAt: number | null }) =>
      renderToStaticMarkup(<SlackInstallNoticeBanner notice={notice} {...(recheck === undefined ? {} : { recheck: { run: () => undefined, ...recheck } })} onDismiss={() => undefined} />);
    assert.deepEqual(buttons(banner()), ['Dismiss']);
    assert.deepEqual(buttons(banner({ checking: false, readAt: null })), ['Check again', 'Dismiss']);
    assert.deepEqual(buttons(banner({ checking: true, readAt: null })), ['Checking… (disabled)', 'Dismiss'], 'a read under way shows, and is not sent twice');
    const readAt = Date.UTC(2026, 9, 19, 14, 3, 12);
    const read = banner({ checking: false, readAt });
    assert.ok(read.includes(`<span class="notice">${slackInstallRecheckWords(readAt)!}</span>`), 'a read that changed nothing still shows it happened');
    assert.ok(banner({ checking: true, readAt }).includes(slackInstallRecheckWords(readAt)!), 'the last read stays shown while the next is under way');
    assert.equal(banner().includes('last read'), false);
  });

  it('reads the connections again after a lost answer until complete would have saved the connection, and stops when told', (t: TestContext) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // node:test put its mock timers back after each case; so does this.
    t.onTestFinished(() => { vi.useRealTimers(); });
    const reads: number[] = [];
    let elapsed = 0;
    const stop = watchSlackInstallRechecks(() => void reads.push(elapsed));
    const step = 1_000;
    while (elapsed < SLACK_INSTALL_RECHECK_DELAYS_MS.at(-1)! + 10 * step) {
      elapsed += step;
      vi.advanceTimersByTime(step);
    }
    assert.deepEqual(reads, [...SLACK_INSTALL_RECHECK_DELAYS_MS]);
    stop();
    const early: number[] = [];
    const stopEarly = watchSlackInstallRechecks(() => void early.push(1));
    vi.advanceTimersByTime(SLACK_INSTALL_RECHECK_DELAYS_MS[0]!);
    stopEarly();
    vi.advanceTimersByTime(SLACK_INSTALL_RECHECK_DELAYS_MS.at(-1)!);
    assert.equal(early.length, 1, 'none once the notice is dismissed or the tab is left');
    // The delivery settings, after a Slack app was connected here, at delays of their own.
    const settings: number[] = [];
    let at = 0;
    const stopSettings = watchSlackInstallRechecks(() => void settings.push(at), SLACK_APP_RECHECK_DELAYS_MS);
    while (at < SLACK_APP_RECHECK_DELAYS_MS.at(-1)! + step) {
      at += step;
      vi.advanceTimersByTime(step);
    }
    stopSettings();
    assert.deepEqual(settings, [...SLACK_APP_RECHECK_DELAYS_MS]);
  });
});
