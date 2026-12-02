// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// The Slack app Slack connections pick their Slack channel through: one per
// gateway, in the administrator's own Slack workspace. Connecting it is part
// of the first Create Slack connection that picks in Slack
// (`SlackConnectFields`, `useSlackConnect`), not a place of its own. The
// administrator creates the app in Slack, from a form Slack fills in from
// this gateway's manifest, and pastes its Client ID and Client Secret. The
// secret is write-only, taken in a password field the browser is asked not
// to fill, held only while the form is open and never shown again, not even
// in part; nothing here offers "Copy as curl".
//
// The Slack app card, under Settings on the Delivery tab, shows the app once
// one is connected: how it stands (a chip), the app and Slack workspace as
// Slack named them once a Slack channel was picked through it, what needs
// mending (a Redirect URL Slack may not list, whoever connected it gone), and
// Replace credentials and Disconnect. Without an app it shows only while
// Slack connections remain to reconnect, offering to connect one in a drawer
// the tab holds, so a refusal stays on screen should the card go. Everyone
// who collaborates on the app in Slack can see the webhook of each connection
// created through it, so connecting and the card both say who should. Each
// change needs a recent sign-in, asked for when the gateway does
// (`runChange`).

import { useEffect, useId, useRef, useState } from 'react';
import { SLACK_APPS_URL, SLACK_INSTALL_RETURN_PATH } from '../../../src/alert-slack-install-codes.js';
import type { RequestSpec } from '../../../src/client.js';
import {
  SLACK_APP_CONNECT_UNKNOWN_WORDS,
  alertsRequests,
  setByName,
  slackAppBody,
  slackAppConnectedByWarning,
  slackAppPageUrl,
  slackAppProblems,
  slackAppStatus,
  slackInstallOutcomeUnknown,
  slackInstallUnavailableWords,
  slackPublicOrigin,
  type SlackAppBody,
  type SlackSetupState,
} from '../../../src/user-management/alerts.js';
import { formatUtc, relativeTime } from '../../../src/user-management/shared.js';
import type { AlertSettingsView, AlertSlackAppView } from '../../../src/user-management/shared-dto.js';
import { Drawer, ErrorMessage } from '../common.js';
import { HttpError, useGateway } from '../gateway.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CopyButton } from './copy-button.js';
import { useUserManagement } from './features.js';
import { runChange } from './step-up.js';
import { useAction } from './use-loaded.js';

/** What disconnecting says before it is confirmed. */
export const SLACK_APP_DISCONNECT_WORDS =
  'Slack connections already created keep posting through their own webhooks. None are created through this app once it is disconnected, and the app stays in Slack until you delete it there.';

/** Who should collaborate on the Slack app, said wherever one is connected or shown. */
export const COLLABORATOR_WORDS =
  'Only people you trust with alert destinations should be collaborators on this Slack app: Slack shows every collaborator the webhook URL of each connection created through it. Add a second trusted collaborator too. Slack removes the app from its Slack workspace when its last collaborator leaves or becomes a guest, and every connection created through it stops. A connection also stops when the Slack account that created it is deactivated.';

export interface SlackAppDraft {
  readonly clientId: string;
  readonly clientSecret: string;
}

const EMPTY_SLACK_APP_DRAFT: SlackAppDraft = { clientId: '', clientSecret: '' };

/** The Client ID and Client Secret fields, without the card or any write, so a test renders them. */
export function SlackAppCredentials({ draft, onChange, disabled = false }: { draft: SlackAppDraft; onChange: (next: SlackAppDraft) => void; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="drawer-form">
      <label className="field" htmlFor={`${id}-client-id`}>
        <span className="field-label">Client ID</span>
        <input
          id={`${id}-client-id`}
          className="input mono"
          autoComplete="off"
          spellCheck={false}
          placeholder="1234567890.1234567890"
          value={draft.clientId}
          disabled={disabled}
          onChange={(event) => onChange({ ...draft, clientId: event.target.value })}
        />
      </label>
      <label className="field" htmlFor={`${id}-client-secret`}>
        <span className="field-label">Client Secret</span>
        <input
          id={`${id}-client-secret`}
          className="input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={draft.clientSecret}
          disabled={disabled}
          onChange={(event) => onChange({ ...draft, clientSecret: event.target.value })}
        />
        <span className="field-hint">The Client Secret is sealed here and never shown again.</span>
        <span className="field-hint">Slack cannot check them until a Slack connection is first created through the app, so a wrong Client Secret shows only then.</span>
      </label>
    </div>
  );
}

/**
 * Connecting a Slack app, without the drawer around it or any write, so a
 * test renders it: the steps that make the app in Slack, from the form Slack
 * fills in from this gateway's manifest, its Client ID and Client Secret, and
 * the Redirect URL the app lists. `grouped` sets it apart under a legend of
 * its own, inside a form that asks for more.
 */
export function SlackConnectFields({
  settings,
  draft,
  onDraft,
  disabled = false,
  grouped = false,
}: {
  settings: AlertSettingsView;
  draft: SlackAppDraft;
  onDraft: (draft: SlackAppDraft) => void;
  disabled?: boolean;
  grouped?: boolean;
}) {
  const id = useId();
  const { redirectUrl, createAppUrl } = settings.slack;
  const fields = (
    <div className="drawer-form">
      <ol className="um-card-steps">
        <li>
          <a className="doc-link" href={createAppUrl ?? SLACK_APPS_URL} target="_blank" rel="noopener noreferrer">
            Create the Slack app ↗
          </a>{' '}
          from a form this gateway fills in: pick your Slack workspace, choose Create and Install, and Allow. Slack asks for no Slack channel yet.
        </li>
        <li>Under Basic Information → App Credentials, copy the Client ID and Client Secret here.</li>
      </ol>
      <SlackAppCredentials draft={draft} onChange={onDraft} disabled={disabled} />
      {redirectUrl !== null && (
        <div className="field">
          <span className="field-label">Redirect URL</span>
          <span className="row">
            <code id={`${id}-redirect`}>{redirectUrl}</code>
            <CopyButton text={redirectUrl} className="btn btn-ghost" describedBy={`${id}-redirect`} />
          </span>
          <span className="field-hint">The app lists this Redirect URL already; an app made another way must add it under OAuth &amp; Permissions.</span>
        </div>
      )}
      <p className="notice">{COLLABORATOR_WORDS}</p>
    </div>
  );
  return grouped ? (
    <fieldset className="field">
      <legend className="section-title">Connect a Slack app</legend>
      {fields}
    </fieldset>
  ) : (
    fields
  );
}

/** The Connect a Slack app drawer's footer: the first thing the credentials need, Cancel, and Connect. */
export function SlackConnectFooter({ problem, pending, onCancel, onConnect }: { problem: string | null; pending: boolean; onCancel: () => void; onConnect: () => void }) {
  const problemId = useId();
  return (
    <>
      {/* Always there, so what the credentials need next is announced as it changes, and describes the button it holds. */}
      <span id={problemId} className="notice push-start" role="status">
        {problem}
      </span>
      <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={pending}>
        Cancel
      </button>
      <button type="button" className="btn btn-primary" disabled={pending || problem !== null} aria-describedby={problem === null ? undefined : problemId} onClick={onConnect}>
        {pending ? 'Connecting…' : 'Connect'}
      </button>
    </>
  );
}

/**
 * How connecting a Slack app ended, when the gateway did not refuse it: the
 * app connected (`connected`), another already connected, which this gateway
 * uses (`meanwhile`), or no answer reached the page, so the gateway may have
 * connected it all the same (`unknown`).
 */
export type SlackConnectOutcome = 'connected' | 'meanwhile' | 'unknown';

/**
 * Connect a Slack app from its credentials, only where no app is
 * (`connectSlackApp`'s `If-None-Match: *`), so they never replace one another
 * administrator just connected: that one is the app this gateway uses
 * (`meanwhile`). An answer that never reached the page, or a server error
 * with no gateway code in its place (`slackInstallOutcomeUnknown`), is
 * `unknown`. Any other refusal is thrown as it came, a step-up's among them,
 * so whoever sends it can ask the person to confirm it is them and send the
 * same again.
 */
export async function connectSlackApp(request: (spec: RequestSpec) => Promise<unknown>, body: SlackAppBody): Promise<SlackConnectOutcome> {
  try {
    await request(alertsRequests.connectSlackApp(body));
    return 'connected';
  } catch (error) {
    if (slackInstallOutcomeUnknown(error instanceof HttpError ? error : null)) return 'unknown';
    if (error instanceof HttpError && error.code === 'slack_app_already_connected') return 'meanwhile';
    throw error;
  }
}

/** Connecting a Slack app from a form: what is typed, what stops it being sent, and how the last try ended. */
export interface SlackConnect {
  readonly draft: SlackAppDraft;
  /** The first thing the credentials need, or null. */
  readonly problem: string | null;
  readonly pending: boolean;
  /** A refusal of the credentials, or that no answer came. */
  readonly error: string;
  setDraft(draft: SlackAppDraft): void;
  /** Drops what was typed and how the last try ended, as a form left for a webhook URL does. */
  reset(): void;
  /** Sends the credentials, confirming it is the person when the gateway asks; null when they were refused, with the words in `error`. */
  connect(): Promise<SlackConnectOutcome | null>;
}

/**
 * Connecting a Slack app from a form (`connectSlackApp`). The Client Secret
 * lives only here, never in a URL or storage, and goes when the form closes,
 * is left, or connected an app (or found one); an answer that never reached
 * the page keeps it, saying so, since the gateway may not have connected it.
 */
export function useSlackConnect(): SlackConnect {
  const { request } = useGateway();
  const action = useAction();
  const [draft, setDraft] = useState<SlackAppDraft>(EMPTY_SLACK_APP_DRAFT);
  const problem = slackAppProblems(slackAppBody(draft.clientId, draft.clientSecret))[0] ?? null;
  const connect = async (): Promise<SlackConnectOutcome | null> => {
    const body = slackAppBody(draft.clientId, draft.clientSecret);
    let outcome = null as SlackConnectOutcome | null;
    await action.run(async () => {
      outcome = await connectSlackApp((spec) => request(spec), body);
    });
    if (outcome === 'unknown') action.setError(SLACK_APP_CONNECT_UNKNOWN_WORDS);
    else if (outcome !== null) setDraft(EMPTY_SLACK_APP_DRAFT);
    return outcome;
  };
  return {
    draft,
    problem,
    pending: action.pending,
    error: action.error,
    setDraft,
    reset: () => {
      setDraft(EMPTY_SLACK_APP_DRAFT);
      action.setError('');
    },
    connect,
  };
}

/**
 * Connecting a Slack app from the Slack app card, once Slack connections
 * remain with none connected. It closes once one is, telling `onConnected`
 * whether it was another administrator's, connected meanwhile, and stays
 * open while a try is under way, so its outcome is never lost with it.
 * `onOutcomeUnknown` hears that no answer came, so the gateway may have
 * connected it all the same; once the `settings` the page reads again show
 * an app, it closes as if this try had connected it.
 */
export function ConnectSlackAppDrawer({
  settings,
  onClose,
  onConnected,
  onOutcomeUnknown,
}: {
  settings: AlertSettingsView;
  onClose: () => void;
  onConnected: (meanwhile: boolean) => void;
  onOutcomeUnknown: () => void;
}) {
  const connect = useSlackConnect();
  // That the last try's answer never came, until the settings show whether it connected the app.
  const [uncertain, setUncertain] = useState(false);
  const appShown = settings.slack.app !== null;
  const settled = uncertain && appShown && !connect.pending;
  useEffect(() => {
    if (!settled) return;
    onClose();
    onConnected(false);
  }, [settled, onClose, onConnected]);
  const close = (): void => {
    if (!connect.pending) onClose();
  };
  const send = (): void => {
    setUncertain(false);
    void connect.connect().then((outcome) => {
      if (outcome === 'unknown') {
        setUncertain(true);
        onOutcomeUnknown();
      }
      if (outcome !== 'connected' && outcome !== 'meanwhile') return;
      onClose();
      onConnected(outcome === 'meanwhile');
    });
  };
  return (
    <Drawer title="Connect a Slack app" onClose={close} footer={<SlackConnectFooter problem={connect.problem} pending={connect.pending} onCancel={close} onConnect={send} />}>
      <ErrorMessage error={connect.error} />
      <SlackConnectFields settings={settings} draft={connect.draft} onDraft={connect.setDraft} disabled={connect.pending} />
    </Drawer>
  );
}

/** What the card says of the connected app before anything else: where Slack channels are picked through it, or why none are. */
function connectedLead(app: AlertSlackAppView, setup: SlackSetupState): string {
  if (setup === 'no_https') return `${slackInstallUnavailableWords('public_url_not_https', null)} The app stays connected for when it is.`;
  const team = app.seenAs?.teamName ?? null;
  if (team !== null) return `Slack channels are picked in Slack through this app, in the ${team} Slack workspace.`;
  return app.seenAs === null ? 'Slack channels are picked in Slack through this app. Slack checks its credentials when the first Slack connection is created.' : 'Slack channels are picked in Slack through this app.';
}

function ConnectedApp({ app, settings, setup }: { app: AlertSlackAppView; settings: AlertSettingsView; setup: SlackSetupState }) {
  const id = useId();
  const warning = slackAppConnectedByWarning(app);
  const redirectUrl = settings.slack.redirectUrl;
  const origin = slackPublicOrigin(settings.slack);
  const appId = app.seenAs?.appId ?? null;
  const team = app.seenAs?.teamName ?? null;
  return (
    <>
      <p>{connectedLead(app, setup)}</p>
      <dl className="kv">
        {team !== null && (
          <div className="contents">
            <dt>Slack workspace</dt>
            <dd>{team}</dd>
          </div>
        )}
        {appId !== null && (
          <div className="contents">
            <dt>App ID</dt>
            <dd>
              <span className="mono">{appId}</span>{' '}
              <a className="doc-link" href={slackAppPageUrl(appId)} target="_blank" rel="noopener noreferrer">
                Open in Slack ↗
              </a>
            </dd>
          </div>
        )}
        <div className="contents">
          <dt>Client ID</dt>
          <dd className="mono">{app.clientId}</dd>
        </div>
        <div className="contents">
          <dt>Connected by</dt>
          <dd>{setByName(app.connectedBy)}</dd>
        </div>
        <div className="contents">
          <dt>Last set</dt>
          <dd title={formatUtc(app.updatedAt)}>{relativeTime(app.updatedAt, Date.now())}</dd>
        </div>
        <div className="contents">
          <dt>Redirect URL</dt>
          <dd>{app.redirectUrl === null ? 'None: the public URL was not https when it was connected' : <code>{app.redirectUrl}</code>}</dd>
        </div>
      </dl>
      {warning !== null && (
        <p className="um-banner warn" role="status">
          {warning}
        </p>
      )}
      {!app.redirectCurrent && redirectUrl !== null && (
        <p className="um-banner warn" role="status">
          <span>
            This gateway&apos;s address changed since the app was connected. Add <code id={`${id}-redirect`}>{redirectUrl}</code> to the app&apos;s Redirect URLs in Slack, under OAuth &amp;
            Permissions.
          </span>
          <CopyButton text={redirectUrl} className="btn btn-ghost" describedBy={`${id}-redirect`} />
        </p>
      )}
      {setup === 'elsewhere' && origin !== null && (
        <p className="notice">
          To pick Slack channels in Slack, or reconnect Slack connections, open this page at{' '}
          <a className="doc-link" href={`${origin}${SLACK_INSTALL_RETURN_PATH}`}>
            {origin}
          </a>
          .
        </p>
      )}
    </>
  );
}

/**
 * The Slack app card: the app connected, with its chip (`slackAppStatus`),
 * or, with none, the way to connect one (`onConnect`). `setup` is how far
 * this page is from picking Slack channels in Slack (`slackSetupState`).
 * `onChanged` follows new credentials; `onDisconnected`, a disconnect, once
 * its dialog has closed, since the card may go with the app.
 */
export function SlackAppCard({
  settings,
  setup,
  onChanged,
  onConnect,
  onDisconnected,
}: {
  settings: AlertSettingsView;
  setup: SlackSetupState;
  onChanged: () => void;
  onConnect: () => void;
  onDisconnected: () => void;
}) {
  const um = useUserManagement();
  const { request } = useGateway();
  const action = useAction();
  const [draft, setDraft] = useState<SlackAppDraft>(EMPTY_SLACK_APP_DRAFT);
  const [replacing, setReplacing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const disconnected = useRef(false);
  const app = settings.slack.app;
  const status = slackAppStatus(settings.slack, setup);
  const body = slackAppBody(draft.clientId, draft.clientSecret);
  const problems = slackAppProblems(body);
  const save = (): void => {
    void action.run(async () => {
      await request(alertsRequests.setSlackApp(body));
      setDraft(EMPTY_SLACK_APP_DRAFT);
      setReplacing(false);
      setSaved(true);
      onChanged();
    });
  };
  return (
    <section className="um-card" aria-labelledby="alert-slack-app">
      <div className="row-between">
        <span className="row">
          <h4 id="alert-slack-app">Slack app</h4>
          <span className={`chip chip-${status.tone}`}>{status.label}</span>
        </span>
      </div>
      {app === null ? (
        <>
          <p>No Slack app is connected, so Slack channels cannot be picked in Slack, and Slack connections cannot be reconnected. Those already created keep posting.</p>
          <div className="row">
            <button type="button" className="btn btn-secondary" onClick={onConnect}>
              Connect a Slack app
            </button>
          </div>
        </>
      ) : (
        <>
          <ConnectedApp app={app} settings={settings} setup={setup} />
          {replacing ? (
            <>
              <p className="notice">
                Paste the Client ID and Client Secret from Basic Information → App Credentials in Slack: this app&apos;s, after you regenerate its Client Secret, or another app&apos;s that lists this
                gateway&apos;s Redirect URL.
              </p>
              <SlackAppCredentials draft={draft} onChange={setDraft} disabled={action.pending} />
              <div className="row">
                <button type="button" className="btn btn-primary" disabled={action.pending || problems.length > 0} onClick={save}>
                  {action.pending ? 'Saving…' : 'Save credentials'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={action.pending}
                  onClick={() => {
                    setReplacing(false);
                    setDraft(EMPTY_SLACK_APP_DRAFT);
                  }}
                >
                  Cancel
                </button>
                {problems.length > 0 && <span className="notice">{problems[0]}</span>}
              </div>
            </>
          ) : (
            <div className="row">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={action.pending}
                onClick={() => {
                  setSaved(false);
                  setReplacing(true);
                }}
              >
                Replace credentials
              </button>
              <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={() => setDisconnecting(true)}>
                Disconnect
              </button>
            </div>
          )}
          {saved && (
            <p className="notice" role="status">
              Saved. Slack checks them the next time a Slack connection is created or reconnected.
            </p>
          )}
          <p className="notice">{COLLABORATOR_WORDS}</p>
        </>
      )}
      <ErrorMessage error={action.error} />
      {disconnecting && (
        <ConfirmDialog
          title="Disconnect the Slack app?"
          body={SLACK_APP_DISCONNECT_WORDS}
          confirmLabel="Disconnect"
          onClose={() => {
            setDisconnecting(false);
            // Told as the dialog closes, so what the tab does next (focus included) follows the dialog's own.
            if (disconnected.current) onDisconnected();
            disconnected.current = false;
          }}
          onConfirm={async () => {
            await runChange(um, () => request(alertsRequests.removeSlackApp()));
            setSaved(false);
            disconnected.current = true;
          }}
        />
      )}
    </section>
  );
}
