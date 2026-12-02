// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// The Alerts page's Delivery pieces: the email server this gateway runs with
// (read-only: it comes from the host's environment), a connection's card,
// and the drawer a connection is created or edited in, with its name, which
// alerts it sends (the lowest threshold, which workspaces, per-key defaults)
// and where they go. (The API calls a connection an alert channel; a Slack
// channel is only ever Slack's own.) Saving needs a recent sign-in, which
// `useAction` asks for when the gateway does. None of it needs Next's router,
// so a test renders it.
//
// The people picker lists one page of active people and searches the rest,
// since an address that is a person's is refused under "Other addresses";
// whoever the edit chose stays on offer whatever is searched for next.
//
// A new Slack connection posts to Slack in one of two ways, chosen at the top
// of its drawer. Through the Slack app, its Slack channel is picked in Slack
// (Continue in Slack, `slack-install.tsx`), and it is named after that Slack
// channel unless it is named here; the first time, with no Slack app
// connected yet, the drawer takes the app's credentials too, and Continue in
// Slack connects it before Slack is opened (`slack-app-card.tsx`), so Slack
// asks for the Slack channel once. Through a webhook URL, which works
// wherever the gateway runs, the URL is all anyone needs to post there, so it
// is write-only: pasted into a password field the browser is asked not to
// fill, started empty on an edit (empty keeps what the connection has), and
// never shown again, not even in part. Nothing here offers "Copy as curl",
// which would put it on a clipboard and in a shell history. A new connection's
// form says in steps where Slack gives one, and an edit's in a line, linking
// to Slack's Create New App form filled in for an app with incoming webhooks
// and no Redirect URL, so it works wherever the gateway runs. A Slack
// connection's card then offers Reconnect, and one created through the Slack
// app links to its Slack app's webhooks, where the webhook Slack made stays
// until it is removed there.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { SLACK_INSTALL_RETURN_PATH } from '../../../src/alert-slack-install-codes.js';
import type { RequestSpec } from '../../../src/client.js';
import {
  SLACK_APP_ALREADY_CONNECTED_WORDS,
  SLACK_APP_CONNECT_FOUND_WORDS,
  SLACK_APP_RECHECK_DELAYS_MS,
  alertsRequests,
  channelCreateBody,
  channelDestinationWords,
  channelDraft,
  channelDraftProblems,
  channelFilterWords,
  channelPatchBody,
  channelRefusalWords,
  channelTestShown,
  deliveriesRecheckIn,
  deliveryOffersReconnect,
  deliveryTone,
  deliveryWords,
  destinationSetByWarning,
  drawerSlackSetup,
  minThresholdChoices,
  PEOPLE_PAGE,
  parseAlertChannel,
  parseAlertDeliveryList,
  peopleChoices,
  peopleRequest,
  personChoice,
  recipientWords,
  rememberPeople,
  senderWords,
  slackInstallPageWords,
  slackInstallStartBody,
  slackInstallUnavailableWords,
  slackPublicOrigin,
  smtpTlsWords,
  testResultTone,
  testResultWords,
  type AlertChannelDraft,
  type SlackInstallNotice,
  type SlackSetupState,
} from '../../../src/user-management/alerts.js';
import { formatUtc, parseUserList, recheckReadKey, relativeTime } from '../../../src/user-management/shared.js';
import type { AlertChannelKind, AlertChannelPersonView, AlertChannelTestView, AlertChannelView, AlertDeliveryView, AlertSettingsView } from '../../../src/user-management/shared-dto.js';
import { Drawer, ErrorMessage, Tabs } from '../common.js';
import { HttpError, useGateway } from '../gateway.js';
import { CopyButton } from './copy-button.js';
import { DataTable, type Column } from './data-table.js';
import { useRequiredUserManagement } from './features.js';
import { SlackConnectFields, useSlackConnect, type SlackAppDraft, type SlackConnectOutcome } from './slack-app-card.js';
import { onRestoredFromCache, slackInstallStorageUsable, type ContinueInSlack } from './slack-install.js';
import { useAction, useLoaded } from './use-loaded.js';

/** The mail server and the switches this replica runs with: read-only, they come from the gateway host's environment. */
export function DeliverySettingsCard({ settings }: { settings: AlertSettingsView }) {
  const email = settings.email;
  return (
    <section className="um-card" aria-labelledby="alert-email-server">
      <h4 id="alert-email-server">Email server</h4>
      <p>Configured on the gateway host (TOKEDEX_SMTP_*). Read-only here.</p>
      {email.configured ? (
        <dl className="kv">
          {(
            [
              ['Server', email.server],
              ['Encryption', smtpTlsWords(email.tls)],
              ['Sent from', senderWords(email.from)],
            ] as const
          ).map(([name, value]) => (
            <div key={name} className="contents">
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="um-banner warn">This gateway has no email server, so email connections cannot be created. Slack connections need none.</p>
      )}
      {!settings.publicUrl && <p className="notice">TOKEDEX_PUBLIC_URL is not set, so emails and Slack messages carry no link back to this dashboard.</p>}
      {!settings.evaluation.enabled && <p className="notice">The server that answered does not check budgets for alerts (TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS is 0); another must.</p>}
      {!settings.delivery.enabled && <p className="notice">The server that answered sends no alerts (TOKEDEX_SPEND_ALERTS_DELIVERY_INTERVAL_MS is 0); another must.</p>}
    </section>
  );
}

/** The element id of a connection's card, for the page to bring it into view. */
export function channelCardId(channelId: string): string {
  return `alert-channel-${channelId}`;
}

/**
 * One connection: where it sends and what, and what an administrator may do
 * with it. `onReconnect` offers to pick a Slack connection's Slack channel
 * again, which the page does while Add to Slack runs; `highlighted` marks the
 * one just created, here or through Add to Slack, or reconnected. `test`
 * shows only while the connection is as the test went through it
 * (`channelTestShown`).
 */
export function ChannelCard({
  channel,
  workspaceName,
  test,
  busy,
  canSend,
  highlighted = false,
  onTest,
  onEdit,
  onReconnect,
  onDelete,
}: {
  channel: AlertChannelView;
  workspaceName: (workspaceId: string) => string;
  test: AlertChannelTestView | undefined;
  busy: boolean;
  /** False for an email connection on a gateway without a mail server. */
  canSend: boolean;
  highlighted?: boolean;
  onTest: () => void;
  onEdit: () => void;
  onReconnect?: () => void;
  onDelete: () => void;
}) {
  const addToSlack = onReconnect !== undefined;
  const warning = destinationSetByWarning(channel, addToSlack);
  const shown = channelTestShown(test, channel);
  return (
    <section id={channelCardId(channel.id)} className={highlighted ? 'um-card is-new' : 'um-card'} aria-label={channel.name}>
      <div className="row-between">
        <span className="row">
          <strong>{channel.name}</strong>
          <span className="chip chip-neutral">{channel.kind === 'email' ? 'Email' : 'Slack'}</span>
          {!channel.enabled && <span className="chip chip-warn">Off</span>}
          {channel.slack?.currentApp === false && <span className="chip chip-neutral">Created through a previous Slack app</span>}
        </span>
        <span className="row">
          <button type="button" className="btn btn-ghost" disabled={busy || !canSend} onClick={onTest}>
            Send test
          </button>
          <button type="button" className="btn btn-ghost" onClick={onEdit}>
            Edit
          </button>
          {onReconnect !== undefined && (
            <button type="button" className="btn btn-ghost" onClick={onReconnect}>
              Reconnect
            </button>
          )}
          <button type="button" className="btn btn-ghost" onClick={onDelete}>
            Delete
          </button>
        </span>
      </div>
      <p>
        {channelDestinationWords(channel)}
        {channel.slack !== null && (
          <>
            {' '}
            <a className="doc-link" href={channel.slack.manageUrl} target="_blank" rel="noopener noreferrer">
              Manage in Slack ↗
            </a>
          </>
        )}
      </p>
      <p className="notice">{channelFilterWords(channel.filter, workspaceName)}</p>
      {warning !== null && (
        <p className="um-banner warn" role="status">
          {warning}
        </p>
      )}
      {shown !== undefined && (
        <div className="row" role="status" aria-label={`Test of ${channel.name}`}>
          {shown.results.length === 0 && <span className="notice">Nobody to send a test to.</span>}
          {shown.results.map((result, index) => (
            <span key={index} className={`chip chip-${testResultTone(result)}`}>
              {recipientWords(result.recipient)}: {testResultWords(result, addToSlack)}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}

export interface WorkspaceChoice {
  readonly id: string;
  readonly name: string;
}

function personLine(person: AlertChannelPersonView): string {
  const notes = [
    ...(person.email !== null && !person.emailVerified ? ['address not verified'] : []),
    ...(person.status === 'disabled' ? ['disabled'] : person.status === 'deprovisioned' || person.status === null ? ['no longer on this gateway'] : []),
  ];
  return `${person.displayName ?? person.id}${person.email === null ? '' : ` · ${person.email}`}${notes.length === 0 ? '' : ` (${notes.join(', ')})`}`;
}

/** The people picker's search: what is typed, and whether the unsearched list stopped at a page. */
export interface PeopleSearch {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly more: boolean;
}

/** The Client ID and Client Secret a new Slack connection connects its Slack app with, the first time. */
export interface SlackAppCredentialsDraft {
  readonly draft: SlackAppDraft;
  readonly onChange: (next: SlackAppDraft) => void;
}

/**
 * How a new Slack connection posts to Slack: through the Slack app, its Slack
 * channel picked in Slack, wherever the page can (`ready`, or `connect` once
 * one is connected), or through a webhook URL, anywhere. Where the page
 * cannot pick in Slack, it says why and where it could.
 */
function SlackMethodChoice({ draft, slackSetup, origin, disabled, onChange }: { draft: AlertChannelDraft; slackSetup: SlackSetupState; origin: string | null; disabled: boolean; onChange: (via: AlertChannelDraft['via']) => void }) {
  const id = useId();
  const canPick = slackSetup === 'ready' || slackSetup === 'connect';
  const why = canPick ? undefined : `${id}-why`;
  return (
    <fieldset className="field">
      <legend className="field-label">How it posts to Slack</legend>
      <div className="choice-cards">
        <label className="choice-card">
          <input
            type="radio"
            name={`${id}-via`}
            checked={draft.via === 'add_to_slack'}
            disabled={disabled || !canPick}
            aria-labelledby={`${id}-app`}
            aria-describedby={[`${id}-app-hint`, ...(why === undefined ? [] : [why])].join(' ')}
            onChange={() => onChange('add_to_slack')}
          />
          <span>
            <strong id={`${id}-app`}>Slack app</strong>
            <span className="field-hint" id={`${id}-app-hint`}>
              Pick the Slack channel in Slack. Once a Slack app is connected, each new connection is a click.
            </span>
          </span>
        </label>
        <label className="choice-card">
          <input
            type="radio"
            name={`${id}-via`}
            checked={draft.via === 'paste'}
            disabled={disabled}
            aria-labelledby={`${id}-webhook`}
            aria-describedby={`${id}-webhook-hint`}
            onChange={() => onChange('paste')}
          />
          <span>
            <strong id={`${id}-webhook`}>Webhook URL</strong>
            <span className="field-hint" id={`${id}-webhook-hint`}>
              Paste a webhook URL from a Slack app&apos;s Incoming Webhooks. Works wherever this gateway runs.
            </span>
          </span>
        </label>
      </div>
      {slackSetup === 'no_https' && (
        <p className="notice" id={why}>
          {slackInstallUnavailableWords('public_url_not_https', null)}
        </p>
      )}
      {slackSetup === 'elsewhere' && origin !== null && (
        <p className="notice" id={why}>
          To pick the Slack channel in Slack, open this page at{' '}
          <a className="doc-link" href={`${origin}${SLACK_INSTALL_RETURN_PATH}`}>
            {origin}
          </a>
          .
        </p>
      )}
    </fieldset>
  );
}

/**
 * The form's fields, without the drawer or any read, so a test renders them.
 * `people` is null when the reader may not list people: the connection's own
 * then stay as they are. `slackSetup` is how far the page is from picking
 * Slack channels in Slack: a new Slack connection is offered both ways,
 * through the Slack app where the page can pick in Slack and through a
 * webhook URL, as `draft.via` says, the Slack app's way disabled, saying why,
 * where it cannot. With no Slack app connected yet (`connect`), the Slack
 * app's way takes its `credentials` too.
 */
export function ChannelFields({
  draft,
  onChange,
  channel,
  people,
  peopleSearch,
  workspaces,
  settings,
  slackSetup = 'no_https',
  credentials,
  disabled = false,
}: {
  draft: AlertChannelDraft;
  onChange: (next: AlertChannelDraft) => void;
  channel: AlertChannelView | null;
  people: readonly AlertChannelPersonView[] | null;
  peopleSearch?: PeopleSearch;
  workspaces: readonly WorkspaceChoice[];
  settings: AlertSettingsView;
  slackSetup?: SlackSetupState;
  credentials?: SlackAppCredentialsDraft;
  disabled?: boolean;
}) {
  const id = useId();
  const set = (changes: Partial<AlertChannelDraft>) => onChange({ ...draft, ...changes });
  const viaSlack = draft.kind === 'slack' && draft.via === 'add_to_slack';
  const { app, redirectUrl } = settings.slack;
  const teamName = app?.seenAs?.teamName ?? null;
  const toggle = (list: readonly string[], value: string, on: boolean) => (on ? [...list, value] : list.filter((entry) => entry !== value));
  // A workspace the filter names that is not listed (archived since) stays chosen, by id.
  const workspaceChoices = [...workspaces, ...(draft.workspaceIds ?? []).filter((wid) => !workspaces.some((workspace) => workspace.id === wid)).map((wid) => ({ id: wid, name: wid }))];
  return (
    <div className="drawer-form">
      {channel === null && draft.kind === 'slack' && (
        // Switching ways drops a URL pasted for the other.
        <SlackMethodChoice draft={draft} slackSetup={slackSetup} origin={slackPublicOrigin(settings.slack)} disabled={disabled} onChange={(via) => set({ via, url: '' })} />
      )}
      <label className="field" htmlFor={`${id}-name`}>
        <span className="field-label">Name</span>
        <input id={`${id}-name`} className="input" value={draft.name} maxLength={80} disabled={disabled} onChange={(event) => set({ name: event.target.value })} />
        {viaSlack && <span className="field-hint">Leave empty to name it after the Slack channel you pick.</span>}
        {/* A connection made through the Slack app says where it posts on its card. */}
        {draft.kind === 'slack' && !viaSlack && (channel === null || channel.slack === null) && (
          <span className="field-hint">Slack does not say which Slack channel a webhook URL posts to, so the name is what tells connections apart: #finance-alerts, say.</span>
        )}
      </label>
      <label className="option-row">
        <input type="checkbox" checked={draft.enabled} disabled={disabled} onChange={(event) => set({ enabled: event.target.checked })} />
        <span>
          Send alerts through this connection
          <span className="field-hint">Turned off, it sends nothing, and alerts still waiting for it are cancelled. The inbox keeps every alert.</span>
        </span>
      </label>
      <label className="field" htmlFor={`${id}-threshold`}>
        <span className="field-label">Send alerts at</span>
        <select id={`${id}-threshold`} className="input input-narrow" value={draft.minThreshold} disabled={disabled} onChange={(event) => set({ minThreshold: Number(event.target.value) })}>
          {minThresholdChoices(draft.minThreshold).map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
        <span className="field-hint">A budget alerts at 50%, 75%, 90% and 100% unless it was given other thresholds.</span>
      </label>
      <fieldset className="field">
        <legend className="field-label">About</legend>
        <div className="choice-list">
          <label className="choice">
            <input type="radio" name={`${id}-where`} checked={draft.workspaceIds === null} disabled={disabled} onChange={() => set({ workspaceIds: null })} />
            Every workspace and the whole gateway
          </label>
          <label className="choice">
            <input type="radio" name={`${id}-where`} checked={draft.workspaceIds !== null} disabled={disabled} onChange={() => set({ workspaceIds: draft.workspaceIds ?? [] })} />
            Only these workspaces
          </label>
        </div>
        {draft.workspaceIds !== null && (
          <div className="checkbox-list" role="group" aria-label="Workspaces">
            {workspaceChoices.length === 0 && <span className="notice">No workspaces to choose from.</span>}
            {workspaceChoices.map((workspace) => (
              <label key={workspace.id}>
                <input
                  type="checkbox"
                  checked={draft.workspaceIds?.includes(workspace.id) ?? false}
                  disabled={disabled}
                  onChange={(event) => set({ workspaceIds: toggle(draft.workspaceIds ?? [], workspace.id, event.target.checked) })}
                />
                {workspace.name}
              </label>
            ))}
          </div>
        )}
        <span className="field-hint">An alert about a key counts as one about the workspace the key is in. At most {settings.limits.workspaces}.</span>
      </fieldset>
      <label className="option-row">
        <input type="checkbox" checked={draft.perKeyDefaults} disabled={disabled} onChange={(event) => set({ perKeyDefaults: event.target.checked })} />
        <span>
          Also send alerts from per-key default budgets
          <span className="field-hint">A default budget applies to every key on its own, so it can raise one alert for each key. Those always reach the inbox.</span>
        </span>
      </label>
      {draft.kind === 'email' ? (
        <>
          <fieldset className="field">
            <legend className="field-label">People</legend>
            {people === null ? (
              <span className="notice">
                You cannot list the people on this gateway, so the people this connection names stay as they are
                {(channel?.email?.people.length ?? 0) > 0 ? `: ${channel?.email?.people.map(personLine).join('; ')}` : ''}.
              </span>
            ) : (
              <>
                {peopleSearch !== undefined && (
                  <input
                    type="search"
                    className="input"
                    aria-label="Find people"
                    placeholder="Find someone by name or email"
                    value={peopleSearch.value}
                    disabled={disabled}
                    onChange={(event) => peopleSearch.onChange(event.target.value)}
                  />
                )}
                {peopleSearch?.more === true && peopleSearch.value.trim() === '' && (
                  <span className="field-hint">Only the first {PEOPLE_PAGE} people are listed; search to find anyone else.</span>
                )}
                <div className="checkbox-list" role="group" aria-label="People">
                  {people.length === 0 && <span className="notice">Nobody to choose from.</span>}
                  {people.map((person) => (
                    <label key={person.id}>
                      <input type="checkbox" checked={draft.people.includes(person.id)} disabled={disabled} onChange={(event) => set({ people: toggle(draft.people, person.id, event.target.checked) })} />
                      {personLine(person)}
                    </label>
                  ))}
                </div>
              </>
            )}
            <span className="field-hint">Each person is sent only the alerts whose money they may see, at the address they sign in with. At most {settings.limits.people}.</span>
          </fieldset>
          <label className="field" htmlFor={`${id}-addresses`}>
            <span className="field-label">Other addresses</span>
            <textarea
              id={`${id}-addresses`}
              className="input mono"
              rows={3}
              spellCheck={false}
              placeholder="finance@example.com"
              value={draft.addresses}
              disabled={disabled}
              onChange={(event) => set({ addresses: event.target.value })}
            />
            <span className="field-hint">
              One per line. An address outside this gateway is sent every alert this connection sends; someone who signs in here belongs under People. At most {settings.limits.addresses}.
            </span>
          </label>
        </>
      ) : viaSlack ? (
        <>
          {slackSetup === 'ready' && app !== null && !app.redirectCurrent && redirectUrl !== null && (
            <p className="um-banner warn" role="status">
              <span>
                This gateway&apos;s address changed since the Slack app was connected, so Slack refuses this until the app lists <code id={`${id}-redirect`}>{redirectUrl}</code>. Add it under OAuth
                &amp; Permissions → Redirect URLs in Slack first.
              </span>
              <CopyButton text={redirectUrl} className="btn btn-ghost" describedBy={`${id}-redirect`} />
            </p>
          )}
          {slackSetup === 'connect' && credentials !== undefined && (
            <SlackConnectFields settings={settings} draft={credentials.draft} onDraft={credentials.onChange} disabled={disabled} grouped />
          )}
          <div className="stack-tight">
            <span className="field-hint">
              {slackSetup === 'connect'
                ? 'Continue in Slack connects the app, then Slack asks for the Slack channel; Slack sends you back here, and the connection is created.'
                : `Continue in Slack to pick the Slack channel${teamName === null ? '' : ` in ${teamName}`}; Slack sends you back here, and the connection is created.`}
            </span>
            <span className="field-hint">If your Slack workspace only lets its admins add apps, a Slack admin must allow this app first; then choose Create Slack connection again.</span>
            {slackSetup !== 'connect' && <span className="field-hint">Slack shows the webhook it makes to every collaborator on the Slack app.</span>}
          </div>
        </>
      ) : (
        <>
          {channel === null && (
            <ol className="um-card-steps">
              <li>
                <a className="doc-link" href={settings.slack.createWebhookAppUrl} target="_blank" rel="noopener noreferrer">
                  Create a Slack app ↗
                </a>{' '}
                from a form Slack fills in for you: pick your Slack workspace, choose Create and Install, pick the Slack channel and Allow. An app you already have works too, once its
                Incoming Webhooks are on.
              </li>
              <li>In the app, open Incoming Webhooks and copy the webhook URL Slack added for that Slack channel.</li>
              <li>Paste it below.</li>
            </ol>
          )}
          <label className="field" htmlFor={`${id}-url`}>
            <span className="field-label">Slack webhook URL</span>
            <input
              id={`${id}-url`}
              className="input mono"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={channel === null ? 'https://hooks.slack.com/services/…' : 'Leave empty to keep the current URL'}
              value={draft.url}
              disabled={disabled}
              onChange={(event) => set({ url: event.target.value })}
            />
            {channel === null ? (
              <span className="field-hint">Anyone holding the URL can post to that Slack channel, so it is never shown again.</span>
            ) : (
              <span className="field-hint">
                The current URL is never shown. To post somewhere else, paste a new webhook URL from a Slack app&apos;s Incoming Webhooks, or{' '}
                <a className="doc-link" href={settings.slack.createWebhookAppUrl} target="_blank" rel="noopener noreferrer">
                  create a Slack app ↗
                </a>{' '}
                for one.
              </span>
            )}
          </label>
        </>
      )}
    </div>
  );
}

/**
 * The drawer's footer: Cancel, and Continue in Slack or the save button.
 * Cancel stays open while Continue in Slack is under way, so the drawer can
 * still be closed, which stops it before the tab leaves; while a Slack app is
 * being connected first (`connecting`), it waits for the answer.
 */
export function ChannelDrawerFooter({
  problem,
  viaSlack,
  connecting = false,
  starting,
  saving,
  unchanged,
  saveLabel,
  onCancel,
  onStart,
  onSave,
}: {
  /** The first thing the draft needs, or null. */
  problem: string | null;
  viaSlack: boolean;
  connecting?: boolean;
  starting: boolean;
  saving: boolean;
  unchanged: boolean;
  saveLabel: string;
  onCancel: () => void;
  onStart: () => void;
  onSave: () => void;
}) {
  const busy = saving || starting || connecting;
  const problemId = useId();
  const describedBy = problem === null ? undefined : problemId;
  return (
    <>
      {/* Always there, so what the draft needs next is announced as it changes, and describes the button it holds. */}
      <span id={problemId} className="notice push-start" role="status">
        {problem}
      </span>
      <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={saving || connecting}>
        Cancel
      </button>
      {viaSlack ? (
        <button type="button" className="btn btn-primary" disabled={busy || problem !== null} aria-describedby={describedBy} onClick={onStart}>
          {connecting ? 'Connecting…' : starting ? 'Opening Slack…' : 'Continue in Slack'}
        </button>
      ) : (
        <button type="button" className="btn btn-primary" disabled={busy || problem !== null || unchanged} aria-describedby={describedBy} onClick={onSave}>
          {saving ? 'Saving…' : saveLabel}
        </button>
      )}
    </>
  );
}

/** The connection a create answered with, or null for a reply naming none. */
function createdChannel(reply: unknown): AlertChannelView | null {
  const channel = parseAlertChannel(reply);
  return channel.id === '' ? null : channel;
}

/**
 * A refusal of a connection's create, edit or test in the dashboard's words
 * for it (`channelRefusalWords`), with its status, code and fields kept, so a
 * step-up is still asked for; anything else as it came.
 */
export function inConnectionWords(error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  const words = channelRefusalWords(error);
  return words === error.message ? error : new HttpError(error.status, words, error.code, error.extra);
}

/** What Continue in Slack from the Create Slack connection drawer does, step by step, so a test drives it without a browser. */
export interface SlackAppContinuation {
  /** Connects the Slack app whose credentials were typed; null once one is connected. */
  readonly connect: (() => Promise<SlackConnectOutcome | null>) | null;
  /** Whether this tab can keep a round trip (`slackInstallStorageUsable`). */
  readonly storageUsable: () => boolean;
  /** Continue in Slack (`ContinueInSlack`): what to tell the person, or null once the tab is on its way to Slack. */
  readonly start: () => Promise<SlackInstallNotice | null>;
  /** Waits `ms`, or less once `signal` lets the round trip go. */
  readonly wait: (ms: number) => Promise<void>;
  /** Aborted once the drawer is gone, so nothing more is sent for it. */
  readonly signal: AbortSignal;
}

/**
 * Continue in Slack from the Create Slack connection drawer. With no Slack
 * app connected yet, `connect` connects the one whose credentials were typed
 * first, once the tab is known to keep a round trip, and Slack is opened
 * (`start`) only once it did: a refusal, an answer that never came, or an app
 * another administrator connected meanwhile each stop there, the last so
 * nothing starts with an app the person did not choose until they choose
 * Continue in Slack again. Start right after a connect may reach a replica
 * that has not read the app yet and says none is connected, so it is asked
 * once more after that replica's next poll. Once `signal` lets go (the drawer
 * closed or the page was left meanwhile), nothing more is sent. Resolves with
 * what to tell the person, or null when there is nothing more to say: the tab
 * is on its way to Slack, the drawer is gone, or connecting said it itself.
 */
export async function continueThroughSlackApp(steps: SlackAppContinuation): Promise<SlackInstallNotice | null> {
  const { connect, signal } = steps;
  if (connect !== null) {
    if (!steps.storageUsable()) return { tone: 'err', words: slackInstallPageWords('storage_unavailable', 'add'), manageUrl: null };
    if ((await connect()) !== 'connected') return null;
  }
  const started = async (): Promise<SlackInstallNotice | null> => {
    if (signal.aborted) return null;
    const notice = await steps.start();
    return signal.aborted ? null : notice;
  };
  const notice = await started();
  if (connect === null || notice?.slackAppGone !== true) return notice;
  await steps.wait(SLACK_APP_RECHECK_DELAYS_MS[0] ?? 0);
  return started();
}

/** Resolves after `ms`, or at once when `signal` lets go. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const stop = (): void => resolve();
    signal.addEventListener('abort', stop, { once: true });
    setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
  });
}

/**
 * The drawer a connection is created or edited in. A new Slack connection
 * through the Slack app is picked in Slack: Continue in Slack hands this tab
 * to Slack, and the Alerts page creates the connection when Slack sends it
 * back. With no Slack app connected yet (`connect`), the drawer takes the
 * app's credentials under the connection's own fields, and Continue in Slack
 * connects it first (`continueThroughSlackApp`). Once it did, or found one
 * another administrator connected meanwhile, the drawer goes on as the page
 * would with an app (`drawerSlackSetup`), whatever the settings it read say.
 * `onSlackConnected` hears that an app was connected here, or may have been
 * when no answer came. Closing the drawer before the tab leaves lets that
 * round trip go, as leaving the page does even while the app is still being
 * connected, and a page the browser brings back from its back/forward cache
 * after Back on Slack's page is ready to continue again; while connecting is
 * under way the drawer stays open, so what came of it is never lost. Should
 * the page stop offering to pick in Slack while the drawer is open (start
 * said the gateway cannot), the webhook URL is the way; should start say the
 * Slack app is gone, the drawer asks for one again. `onSaved` hears
 * the connection a create made, or null for an edit. `onSaveFailed` follows a
 * save that was sent and failed, even once the drawer is closed: the gateway
 * may have saved it all the same should only its answer have been lost.
 */
export function AlertChannelDrawer({
  kind,
  channel,
  settings,
  workspaces,
  slackSetup,
  continueInSlack,
  onSlackConnected,
  onClose,
  onSaved,
  onSaveFailed,
}: {
  kind: AlertChannelKind;
  channel: AlertChannelView | null;
  settings: AlertSettingsView;
  workspaces: readonly WorkspaceChoice[];
  slackSetup: SlackSetupState;
  continueInSlack: ContinueInSlack;
  onSlackConnected: () => void;
  onClose: () => void;
  onSaved: (created: AlertChannelView | null) => void;
  onSaveFailed?: () => void;
}) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const action = useAction();
  // Pending from Continue in Slack until the tab leaves for Slack, or stays with a notice.
  const [starting, setStarting] = useState(false);
  // The Continue in Slack under way, stopped when the drawer closes before the tab leaves.
  const leaving = useRef<AbortController | null>(null);
  useEffect(() => () => leaving.current?.abort(), []);
  // Back from Slack can bring this page back as it was when the tab left, still opening Slack.
  useEffect(() => onRestoredFromCache(window, () => setStarting(false)), []);
  const [slackNotice, setSlackNotice] = useState<SlackInstallNotice | null>(null);
  // A Slack app connected in this drawer, or found connected meanwhile: connected, whatever the settings read before say, until start says none is.
  const [connectedHere, setConnectedHere] = useState(false);
  // That it was found connected meanwhile, said until Continue in Slack is chosen again.
  const [meanwhile, setMeanwhile] = useState(false);
  // That connecting's answer never came, so the drawer says so once the settings show an app.
  const [uncertain, setUncertain] = useState(false);
  const setup = drawerSlackSetup(slackSetup, connectedHere);
  const offersPick = setup === 'ready' || setup === 'connect';
  const [edited, setEdited] = useState(() => channelDraft(kind, channel, offersPick ? 'add_to_slack' : 'paste'));
  // A webhook URL, should the page stop offering to pick in Slack while the drawer is open.
  const draft: AlertChannelDraft = offersPick || edited.via === 'paste' ? edited : { ...edited, via: 'paste' };
  const connect = useSlackConnect();
  const [tab, setTab] = useState('Settings');
  const mayListPeople = um.can('users.read');
  const [search, setSearch] = useState('');
  const users = useLoaded(draft.kind === 'email' && mayListPeople ? peopleRequest(search) : null, parseUserList);
  const listed = useMemo(() => (users.value?.data ?? []).map(personChoice), [users.value]);
  // Everyone a listing showed, so a person chosen and then searched past stays offered.
  const [seen, setSeen] = useState<ReadonlyMap<string, AlertChannelPersonView>>(() => new Map());
  useEffect(() => setSeen((previous) => rememberPeople(previous, listed)), [listed]);
  const people = useMemo(
    () => (mayListPeople ? peopleChoices({ named: channel?.email?.people ?? [], chosen: draft.people, seen, listed }) : null),
    [mayListPeople, channel, draft.people, seen, listed],
  );
  const peopleSearch: PeopleSearch | undefined = mayListPeople ? { value: search, onChange: setSearch, more: users.value !== null && users.value.next !== null } : undefined;
  const viaSlack = draft.kind === 'slack' && draft.via === 'add_to_slack';
  // Through the Slack app with none connected yet: its credentials are asked for too.
  const needsApp = channel === null && viaSlack && setup === 'connect';
  const problems = channelDraftProblems(draft, channel !== null);
  const problem = problems[0] ?? (needsApp ? connect.problem : null);
  const patch = channel === null ? null : channelPatchBody(channel, draft);
  const unchanged = patch !== null && Object.keys(patch).length === 0;
  const change = (next: AlertChannelDraft): void => {
    // Credentials typed for the Slack app go with the way that asked for them.
    if (next.via !== edited.via) {
      connect.reset();
      setMeanwhile(false);
      setUncertain(false);
    }
    setEdited(next);
  };
  const save = (): void => {
    const spec = channel === null ? alertsRequests.createChannel(channelCreateBody(draft)) : alertsRequests.updateChannel(channel.id, patch ?? {});
    let sent = false;
    void action.run(async () => {
      sent = true;
      const reply = await request(spec).catch((error: unknown) => {
        throw inConnectionWords(error);
      });
      onSaved(channel === null ? createdChannel(reply) : null);
    }).then((saved) => {
      if (!saved && sent) onSaveFailed?.();
    });
  };
  const connectApp = async (): Promise<SlackConnectOutcome | null> => {
    const outcome = await connect.connect();
    // The page reads the delivery settings until they show the app, which an answer that never came may have connected.
    if (outcome !== null) onSlackConnected();
    if (outcome === 'connected' || outcome === 'meanwhile') setConnectedHere(true);
    setMeanwhile(outcome === 'meanwhile');
    setUncertain(outcome === 'unknown');
    return outcome;
  };
  const continueClicked = (): void => {
    setSlackNotice(null);
    setMeanwhile(false);
    setUncertain(false);
    // With an app connected, credentials typed before, and what came of sending them, are done with.
    if (!needsApp) connect.reset();
    // Made before the app is connected, so a drawer gone by the time it is starts nothing.
    const controller = new AbortController();
    leaving.current = controller;
    const body = slackInstallStartBody(draft);
    void continueThroughSlackApp({
      connect: needsApp ? connectApp : null,
      storageUsable: () => slackInstallStorageUsable(() => window.sessionStorage),
      start: () => {
        setStarting(true);
        return continueInSlack(body, controller.signal);
      },
      wait: (ms) => pause(ms, controller.signal),
      signal: controller.signal,
    }).then((notice) => {
      if (notice === null || controller.signal.aborted) return;
      setSlackNotice(notice);
      setStarting(false);
      // No Slack app after all, even once start was asked again: the drawer asks for one, as its words do.
      if (notice.slackAppGone === true) setConnectedHere(false);
    });
  };
  // Connecting that is under way keeps the drawer open: its answer says whether the app was connected.
  const close = (): void => {
    if (!connect.pending) onClose();
  };
  const busy = action.pending || starting || connect.pending;
  const noun = draft.kind === 'email' ? 'email connection' : 'Slack connection';
  const tabs = channel === null ? [] : ['Settings', 'Recent deliveries'];
  return (
    <Drawer
      title={channel === null ? `Create ${noun}` : channel.name}
      {...(channel === null ? {} : { subtitle: draft.kind === 'email' ? 'Email connection' : 'Slack connection' })}
      wide
      onClose={close}
      footer={
        tab !== 'Settings' ? undefined : (
          <ChannelDrawerFooter
            problem={problem}
            viaSlack={viaSlack}
            connecting={connect.pending}
            starting={starting}
            saving={action.pending}
            unchanged={unchanged}
            saveLabel={channel === null ? `Create ${noun}` : 'Save'}
            onCancel={close}
            onStart={continueClicked}
            onSave={save}
          />
        )
      }
    >
      {tabs.length > 0 && <Tabs values={tabs} active={tab} onChange={setTab} />}
      {/* What came of connecting, while the credentials are still asked for: once the settings show an app, the drawer says that instead. */}
      <ErrorMessage error={action.error || (needsApp ? connect.error : '') || users.error || (slackNotice?.words ?? '')} />
      {tab !== 'Settings' ? (
        channel !== null && (
          <AlertDeliveries
            key={channel.id}
            label={`Deliveries through ${channel.name}`}
            build={(cursor) => alertsRequests.channelDeliveries(channel.id, cursor)}
            channelNames={null}
            addToSlack={setup === 'ready'}
          />
        )
      ) : (
        <>
          {meanwhile && viaSlack && (
            <p className="um-banner" role="status">
              {SLACK_APP_ALREADY_CONNECTED_WORDS}
            </p>
          )}
          {uncertain && viaSlack && setup === 'ready' && (
            <p className="um-banner" role="status">
              {SLACK_APP_CONNECT_FOUND_WORDS}
            </p>
          )}
          <ChannelFields
            draft={draft}
            onChange={change}
            channel={channel}
            people={people}
            {...(peopleSearch === undefined ? {} : { peopleSearch })}
            workspaces={workspaces}
            settings={settings}
            slackSetup={setup}
            credentials={{ draft: connect.draft, onChange: connect.setDraft }}
            disabled={busy}
          />
        </>
      )}
    </Drawer>
  );
}

/**
 * Deliveries, newest first, paged by the gateway's cursor: through one
 * connection, or of one alert (`channelNames` then names each row's
 * connection). `addToSlack` says a webhook Slack no longer accepts is mended
 * by Reconnect, on a row whose connection is still there.
 */
export function AlertDeliveries({
  label,
  build,
  channelNames,
  addToSlack = false,
}: {
  label: string;
  build: (cursor?: string) => RequestSpec;
  channelNames: ReadonlyMap<string, string> | null;
  addToSlack?: boolean;
}) {
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([undefined]);
  const [rechecks, setRechecks] = useState(0);
  const after = cursors.at(-1);
  const listing = build(after);
  const deliveries = useLoaded(listing, parseAlertDeliveryList, recheckReadKey(listing.url, rechecks), { rechecks: true });
  // Read again while a delivery shown is on its way, so Sending or Waiting moves on without a reload.
  useEffect(() => {
    const wait = deliveries.value === null ? null : deliveriesRecheckIn(deliveries.value.data, Date.now());
    if (wait === null) return;
    const timer = setTimeout(() => setRechecks((count) => count + 1), wait);
    return () => clearTimeout(timer);
  }, [deliveries.value, deliveries.error]);
  const now = Date.now();
  const columns: readonly Column<AlertDeliveryView>[] = [
    { id: 'when', header: 'Created', cell: (delivery) => <span title={formatUtc(delivery.createdAt)}>{relativeTime(delivery.createdAt, now)}</span> },
    ...(channelNames === null
      ? []
      : [{ id: 'channel', header: 'Connection', cell: (delivery: AlertDeliveryView) => channelNames.get(delivery.channelId) ?? (delivery.channelKind === 'email' ? 'A deleted email connection' : 'A deleted Slack connection') }]),
    { id: 'to', header: 'To', cell: (delivery) => recipientWords(delivery.recipient) },
    { id: 'status', header: 'Status', cell: (delivery) => <span className={`chip chip-${deliveryTone(delivery.status)}`}>{deliveryWords(delivery, deliveryOffersReconnect(delivery, addToSlack, channelNames))}</span> },
    { id: 'tries', header: 'Tries', numeric: true, cell: (delivery) => `${delivery.attempts} of ${delivery.maxAttempts}` },
    {
      id: 'next',
      header: 'Next try',
      cell: (delivery) => (delivery.nextAttemptAt === null || delivery.status !== 'pending' ? '—' : <span title={formatUtc(delivery.nextAttemptAt)}>{relativeTime(delivery.nextAttemptAt, now)}</span>),
    },
  ];
  return (
    <div className="stack-tight">
      <ErrorMessage error={deliveries.error} retry={deliveries.reload} />
      <DataTable
        label={label}
        rows={deliveries.value?.data ?? []}
        columns={columns}
        rowKey={(delivery) => delivery.id}
        loading={deliveries.loading && deliveries.value === null}
        server={{
          hasNext: deliveries.value?.next != null,
          hasPrevious: cursors.length > 1,
          onNext: () => deliveries.value?.next != null && setCursors([...cursors, deliveries.value.next]),
          onPrevious: () => setCursors(cursors.slice(0, -1)),
        }}
        empty={<p className="notice">Nothing sent yet.</p>}
      />
    </div>
  );
}
