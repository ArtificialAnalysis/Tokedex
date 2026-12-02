// `/alerts/`: budgets that reached a threshold, and where alerts go besides
// this inbox.
//
// The Inbox is every reader's: the alerts whose money they may see, newest
// first, read and unread, each linking to the spend it is about. Read state
// is the reader's own, and marking alerts read updates the sidebar badge.
// Delivery is for administrators of alert settings (`isAlertAdmin`): the
// email and Slack connections first (what the API calls alert channels),
// created and edited here with a recent sign-in, then, under Settings, the
// mail server this gateway runs with, read-only because it comes from the
// host's environment, and the Slack app Slack connections pick their Slack
// channel through. Create Slack connection is the one way in: the first one
// through the Slack app connects it, in its drawer. Where the page can, a
// Slack channel is picked in Slack, and Slack sends the tab back here, where
// the round trip it started finishes, whichever tab shows. Once a Slack app
// was connected here, or may have been, the delivery settings are read until
// they show it, since another replica may answer before it has caught up.

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  CHANNEL_DELETE_WORDS,
  NO_CHANNEL_TESTS,
  SLACK_APP_RECHECK_DELAYS_MS,
  SLACK_WEBHOOK_STAYS_WORDS,
  alertBudgetWords,
  alertHeadline,
  alertLink,
  alertPeriodText,
  alertSpendText,
  alertTabs,
  alertsRequests,
  channelAddedWords,
  channelSaveEnded,
  channelSavesSeen,
  channelTestLanded,
  channelTestShown,
  deliverySettingsWords,
  inboxOffersNext,
  inboxStepBack,
  isAlertAdmin,
  markAllAlertsRead,
  markAllReadNotice,
  parseAlertChannelList,
  parseAlertChannelTest,
  parseAlertList,
  parseAlertSettings,
  shouldPollAlerts,
  slackAppCardShown,
  slackAppChangeWords,
  slackReconnectWords,
  slackSetupState,
  thresholdTone,
  type AlertListFilter,
  type ChannelTests,
} from '../../../src/user-management/alerts.js';
import { formatUtc, isReadOf, recheckReadKey, relativeTime, shortUtcDate, unpricedModelName, unpricedPriceHref } from '../../../src/user-management/shared.js';
import type { AlertChannelKind, AlertChannelView, AlertView, UnpricedModelView } from '../../../src/user-management/shared-dto.js';
import { ALL_WORKSPACES, parseWorkspaceList, workspacesRequests } from '../../../src/user-management/workspaces.js';
import { Drawer, ErrorMessage, PageHead } from '../common.js';
import { DocumentationLink } from '../documentation-link.js';
import { useGateway } from '../gateway.js';
import { KeyValues } from '../observability/parts.js';
import { AlertChannelDrawer, AlertDeliveries, ChannelCard, channelCardId, DeliverySettingsCard, inConnectionWords, type WorkspaceChoice } from './alert-channel-form.js';
import { useAlertsUnread } from './alerts-provider.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { DataTable, type Column } from './data-table.js';
import { EmptyState } from './empty-state.js';
import { useRequiredUserManagement } from './features.js';
import { QueryTabs, UserManagementPage, useQueryState } from './page.js';
import { ScopeBanner, ScopeGuard } from './scope-guard.js';
import { ConnectSlackAppDrawer, SlackAppCard } from './slack-app-card.js';
import { SlackInstallNoticeBanner, useContinueInSlack, useSlackInstallReturn, watchSlackInstallRechecks, type SlackInstallReturnState } from './slack-install.js';
import { useAction, useLoaded } from './use-loaded.js';
import { useWorkspaceScope } from './workspace-scope.js';

export function AlertsPage() {
  return (
    <UserManagementPage id="alerts" title="Alerts">
      <ScopeGuard id="alerts" title="Alerts" guide={<DocumentationLink slug="budget-alerts">Alerts guide</DocumentationLink>}>
        <Alerts />
      </ScopeGuard>
    </UserManagementPage>
  );
}

function Alerts() {
  const um = useRequiredUserManagement();
  const admin = isAlertAdmin(um.me);
  const query = useQueryState();
  const slackReturn = useSlackInstallReturn();
  const tabs = alertTabs(um.me).map((tab) =>
    tab === 'inbox' ? { id: 'inbox', label: 'Inbox', content: () => <ScopedInbox admin={admin} /> } : { id: 'delivery', label: 'Delivery', content: () => <DeliveryTab slackReturn={slackReturn} /> },
  );
  const showingDelivery = query.get('tab') === 'delivery' && tabs.some((tab) => tab.id === 'delivery');
  return (
    <div id="page-alerts" className="page">
      <PageHead title="Alerts" workspaceContext={showingDelivery ? 'gateway' : undefined} actions={<DocumentationLink slug="budget-alerts">Alerts guide</DocumentationLink>}>Budgets that reached one of their thresholds, newest first{admin ? ', and where alerts are sent besides this inbox' : ''}.</PageHead>
      <ScopeBanner />
      <QueryTabs tabs={tabs} />
    </div>
  );
}

/**
 * Models serving calls no price covers yet, for a reader who can set one.
 * Each stays until it has a price: it is a state to fix, not an event to
 * mark read. Budgets refuse its calls meanwhile, and spend counts none of them.
 */
function NeedsPrice({ models }: { models: readonly UnpricedModelView[] }) {
  if (models.length === 0) return null;
  return (
    <section aria-label="Models that need a price" className="stack-tight">
      {models.map((row) => (
        <p key={`${row.provider}:${row.model}`} className="um-banner warn" role="status">
          <span>
            <strong className="mono">{unpricedModelName(row)}</strong> on {row.provider} has served {row.uncoveredCalls.toLocaleString('en-US')} call{row.uncoveredCalls === 1 ? '' : 's'} with no price
            {row.firstSeenAt === null ? '' : ` since ${shortUtcDate(new Date(row.firstSeenAt))}`}. Budgets refuse its calls until it has one, and spend counts none of them.
          </span>
          <Link className="btn btn-secondary push-end" href={unpricedPriceHref(row)}>Set price</Link>
        </p>
      ))}
    </section>
  );
}

/** The selected workspace's inbox, or every workspace's: its own walk, so a cursor from another is never sent. */
function ScopedInbox({ admin }: { admin: boolean }) {
  const scope = useWorkspaceScope();
  if (scope !== null && scope.id === null) return <p className="notice">Loading…</p>;
  const workspaceId = scope === null || scope.id === null || scope.id === ALL_WORKSPACES ? undefined : scope.id;
  return <InboxTab key={workspaceId ?? ALL_WORKSPACES} admin={admin} workspaceId={workspaceId} />;
}

function InboxTab({ admin, workspaceId }: { admin: boolean; workspaceId: string | undefined }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const unread = useAlertsUnread();
  const action = useAction();
  const [filter, setFilter] = useState<AlertListFilter>('unread');
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([undefined]);
  // A next cursor that led to an empty page: not offered again.
  const [deadEnd, setDeadEnd] = useState<string | undefined>(undefined);
  const [open, setOpen] = useState<AlertView | null>(null);
  // Why the last Mark all read stopped short of every unread alert, until it is chosen again or the filter changes.
  const [markAllLeft, setMarkAllLeft] = useState<string | null>(null);
  // Where the next Mark all read goes on from: the last cursor of an earlier one that ran out of calls or failed partway.
  const [markAllFrom, setMarkAllFrom] = useState<string | undefined>(undefined);
  const after = cursors.at(-1);
  // Read once the gateway has said who this is, so a reader without budgets is told why rather than refused.
  const readable = um.me !== null && shouldPollAlerts(um.me);
  const listing = alertsRequests.list({ filter, workspaceId, cursor: after, limit: 50 });
  // Read again with each of the badge's own re-checks, so an open inbox never
  // trails it; those repeats never count as the reader's activity.
  const readKey = recheckReadKey(listing.url, unread.checks);
  const alerts = useLoaded(readable ? listing : null, parseAlertList, readKey, { rechecks: true });
  // A page past the first that came back empty with no next page (its last alert just marked read) steps back a page.
  const back = inboxStepBack(cursors, alerts.valueKey === readKey && !alerts.loading ? alerts.value : null);
  useEffect(() => {
    if (back === null) return;
    setDeadEnd(back.deadEnd);
    setCursors(back.cursors);
  }, [back]);
  const changed = () => {
    alerts.reload();
    unread.refresh();
  };
  const markRead = (alert: AlertView): Promise<boolean> =>
    action.run(() => request(alertsRequests.markRead([alert.id]))).then((ok) => {
      if (ok) changed();
      return ok;
    });
  const markAllRead = (): Promise<boolean> =>
    action.run(async () => {
      setMarkAllLeft(null);
      try {
        const outcome = await markAllAlertsRead(request, markAllFrom, setMarkAllFrom, workspaceId);
        setMarkAllFrom(outcome.resume);
        setMarkAllLeft(markAllReadNotice(outcome));
      } finally {
        // Every page past the first was of alerts now read: start again from the
        // newest. After a call that failed too, since those before it marked theirs.
        setCursors([undefined]);
        changed();
      }
    });
  if (um.me !== null && !readable) {
    return (
      <>
        <NeedsPrice models={unread.needsPrice} />
        <div className="card">
          <EmptyState title="No alerts for you">Alerts come from budgets, and what you may read here does not include budgets.</EmptyState>
        </div>
      </>
    );
  }
  const now = Date.now();
  const columns: readonly Column<AlertView>[] = [
    {
      id: 'state',
      header: '',
      cell: (alert) => (alert.read ? <span className="sr-only">Read</span> : <span className="alert-unread" title="Unread"><span className="sr-only">Unread</span></span>),
    },
    { id: 'when', header: 'When', cell: (alert) => <span title={formatUtc(alert.createdAt)}>{relativeTime(alert.createdAt, now)}</span> },
    { id: 'what', header: 'Alert', cell: (alert) => <span className={alert.read ? undefined : 'row-strong'}>{alertHeadline(alert)}</span> },
    { id: 'spent', header: 'Spent', numeric: true, cell: (alert) => alertSpendText(alert) },
    { id: 'threshold', header: 'Threshold', cell: (alert) => <span className={`chip chip-${thresholdTone(alert)}`}>{alert.exhausted ? 'Used up' : `${alert.threshold}%`}</span> },
    { id: 'period', header: 'Period', cell: (alert) => alertPeriodText(alert) },
    {
      id: 'actions',
      header: '',
      cell: (alert) => {
        const link = alertLink(alert);
        return (
          <span className="row">
            {link !== null && (
              <Link className="btn btn-ghost" href={link.href} onClick={(event: MouseEvent<HTMLAnchorElement>) => event.stopPropagation()}>
                {link.label}
              </Link>
            )}
            {!alert.read && (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={action.pending}
                onClick={(event) => {
                  event.stopPropagation();
                  void markRead(alert);
                }}
              >
                Mark read
              </button>
            )}
          </span>
        );
      },
    },
  ];
  const rows = alerts.value?.data ?? [];
  // Never "no alerts" from an empty page read for another: the one stepped back from, or a filter just left.
  const waiting = back !== null || (alerts.loading && alerts.value === null) || (rows.length === 0 && alerts.value !== null && !isReadOf(alerts.valueKey, listing.url));
  return (
    <div className="stack">
      <NeedsPrice models={unread.needsPrice} />
      <ErrorMessage error={alerts.error || action.error} retry={alerts.reload} />
      {markAllLeft !== null && (
        <p className="um-banner warn" role="status">
          {markAllLeft}
        </p>
      )}
      <DataTable
        label="Alerts"
        rows={rows}
        columns={columns}
        rowKey={(alert) => alert.id}
        loading={um.me === null || waiting}
        onRowClick={setOpen}
        filters={
          <select
            className="input"
            aria-label="Which alerts"
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value === 'all' ? 'all' : 'unread');
              setCursors([undefined]);
              setDeadEnd(undefined);
              setMarkAllLeft(null);
            }}
          >
            <option value="unread">Unread</option>
            <option value="all">All</option>
          </select>
        }
        toolbar={
          <button
            type="button"
            className="btn btn-secondary"
            // Offered while it has somewhere to go on from, though the badge and the list may not reach what remains past it.
            disabled={action.pending || (markAllFrom === undefined && unread.count === 0 && !rows.some((alert) => !alert.read))}
            onClick={() => void markAllRead()}
          >
            Mark all read
          </button>
        }
        server={{
          hasNext: inboxOffersNext(alerts.value?.next, deadEnd),
          hasPrevious: cursors.length > 1,
          onNext: () => alerts.value?.next != null && setCursors([...cursors, alerts.value.next]),
          onPrevious: () => setCursors(cursors.slice(0, -1)),
        }}
        empty={
          // The gateway looked through alerts that are not this reader's and stopped before one that is.
          alerts.value?.next != null ? (
            <EmptyState title="Nothing to show on this page">Older alerts may follow. Choose Next to look further.</EmptyState>
          ) : filter === 'unread' ? (
            <EmptyState title="No unread alerts">Alerts you have read are under All.</EmptyState>
          ) : (
            <EmptyState title="No alerts yet">When spend reaches one of a budget&apos;s thresholds (50%, 75%, 90% and 100% unless it was given others), the alert shows up here.</EmptyState>
          )
        }
      />
      {open !== null && (
        <AlertDrawer
          alert={open}
          admin={admin}
          busy={action.pending}
          onClose={() => setOpen(null)}
          onMarkRead={() => void markRead(open).then((ok) => ok && setOpen({ ...open, read: true }))}
        />
      )}
    </div>
  );
}

function AlertDrawer({ alert, admin, busy, onClose, onMarkRead }: { alert: AlertView; admin: boolean; busy: boolean; onClose: () => void; onMarkRead: () => void }) {
  const channels = useLoaded(admin ? alertsRequests.channels() : null, parseAlertChannelList);
  const names = useMemo(() => new Map((channels.value ?? []).map((channel) => [channel.id, channel.name])), [channels.value]);
  // Read for an administrator, so a webhook Slack no longer accepts says Reconnect mends it wherever the page runs Add to Slack.
  const settings = useLoaded(admin ? alertsRequests.settings() : null, parseAlertSettings);
  const addToSlack = settings.value !== null && slackSetupState(settings.value.slack, pageOrigin()) === 'ready';
  const link = alertLink(alert);
  return (
    <Drawer title={alertHeadline(alert)} subtitle={formatUtc(alert.createdAt)} wide={admin} onClose={onClose}>
      <KeyValues
        values={[
          ['Budget', `${alertBudgetWords(alert)}${alert.budget.exists ? '' : ' (since deleted)'}`],
          ['Spent', alertSpendText(alert)],
          ['Reached', alert.crossed.map((threshold) => `${threshold}%`).join(', ') || `${alert.threshold}%`],
          ['Period', alertPeriodText(alert)],
          ...((alert.affected.kind === 'key' || alert.affected.kind === 'model') && alert.affected.workspace !== null ? ([['Workspace', alert.affected.workspace.name ?? alert.affected.workspace.id]] as const) : []),
          ['Spend seen', formatUtc(alert.observedAt)],
        ]}
      />
      <span className="row">
        {link !== null && (
          <Link className="btn btn-secondary" href={link.href}>
            {link.label}
          </Link>
        )}
        {!alert.read && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onMarkRead}>
            Mark read
          </button>
        )}
      </span>
      {admin && (
        <section className="stack-tight" aria-label="Deliveries">
          <h4 className="section-title">Sent to</h4>
          <AlertDeliveries key={alert.id} label="Deliveries of this alert" build={(cursor) => alertsRequests.alertDeliveries(alert.id, cursor)} channelNames={names} addToSlack={addToSlack} />
        </section>
      )}
    </Drawer>
  );
}

type Editing = { readonly kind: AlertChannelKind; readonly channel: AlertChannelView | null };

/** Where this page is, to judge whether Add to Slack runs from it; null while it is being exported. */
function pageOrigin(): string | null {
  return typeof window === 'undefined' ? null : window.location.origin;
}

function DeliveryTab({ slackReturn }: { slackReturn: SlackInstallReturnState }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const settings = useLoaded(alertsRequests.settings(), parseAlertSettings);
  const channels = useLoaded(alertsRequests.channels(), parseAlertChannelList);
  const workspaces = useLoaded(workspacesRequests.list(), parseWorkspaceList);
  const action = useAction();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<AlertChannelView | null>(null);
  const [reconnecting, setReconnecting] = useState<AlertChannelView | null>(null);
  const [tests, setTests] = useState<ChannelTests>(NO_CHANNEL_TESTS);
  // A connection created here, with a webhook URL or by email, until it is dismissed, a round trip comes back or another create starts.
  const [justAdded, setJustAdded] = useState<AlertChannelView | null>(null);
  // Connecting a Slack app from the Slack app card, held here so the drawer and its refusal outlast the card.
  const [connectingApp, setConnectingApp] = useState(false);
  // What the Slack app card connected (or found connected meanwhile) or disconnected, said under Settings, where focus goes, since the card may be gone.
  const [appChange, setAppChange] = useState<'connected' | 'meanwhile' | 'disconnected' | null>(null);
  const settingsRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (appChange !== null) settingsRef.current?.focus();
  }, [appChange]);
  const choices = useMemo<readonly WorkspaceChoice[]>(() => (workspaces.value ?? []).map((workspace) => ({ id: workspace.id, name: workspace.name })), [workspaces.value]);
  const workspaceName = (workspaceId: string) => choices.find((workspace) => workspace.id === workspaceId)?.name ?? workspaceId;
  const value = settings.value;
  const origin = pageOrigin();
  const setup = value === null ? null : slackSetupState(value.slack, origin);
  const addToSlack = setup === 'ready';
  const { reload: reloadSettings } = settings;
  const continueInSlack = useContinueInSlack(value?.slack.redirectUrl ?? null, reloadSettings);
  const list = channels.value ?? [];
  const full = value !== null && list.length >= value.limits.channels;
  const emailReady = value?.email.configured === true;
  const app = value?.slack.app ?? null;
  const cardShown = value !== null && setup !== null && slackAppCardShown(value.slack, setup, list.some((channel) => channel.kind === 'slack'));
  // Once a Slack app was, or may have been, connected here, the settings are
  // read at once, then at each of SLACK_APP_RECHECK_DELAYS_MS until they show one.
  const [awaitingApp, setAwaitingApp] = useState(false);
  const appShown = app !== null;
  useEffect(() => {
    if (!awaitingApp) return;
    if (appShown) {
      setAwaitingApp(false);
      return;
    }
    return watchSlackInstallRechecks(reloadSettings, SLACK_APP_RECHECK_DELAYS_MS);
  }, [awaitingApp, appShown, reloadSettings]);
  const slackAppConnected = useCallback(() => {
    setAppChange(null);
    setAwaitingApp(true);
    reloadSettings();
  }, [reloadSettings]);
  // The Redirect URL a Slack app connected here may not list yet, so Slack refuses new and reconnected Slack connections until it does.
  const missingRedirectUrl = app !== null && !app.redirectCurrent ? (value?.slack.redirectUrl ?? null) : null;
  const returned = slackReturn.returned;
  const added = returned?.channel ?? null;
  // Both are read again each time a round trip comes back, since the list
  // first read here may predate complete: the list for the connection it
  // created or reconnected, or may have, and the settings for the app and
  // Slack workspace the Slack app card names from it. When complete's answer
  // was lost the gateway may not have saved the connection yet, so the list
  // is read again on a timer too, until the notice goes or the tab is left.
  const { reload: reloadChannels } = channels;
  useEffect(() => {
    if (returned === null) return;
    setJustAdded(null);
    reloadChannels();
    reloadSettings();
    return returned.uncertain ? watchSlackInstallRechecks(reloadChannels) : undefined;
  }, [returned, reloadChannels, reloadSettings]);
  // When the list last landed, for Check again to show a read that changed nothing.
  const [channelsReadAt, setChannelsReadAt] = useState<number | null>(null);
  useEffect(() => {
    if (channels.value !== null) setChannelsReadAt(Date.now());
  }, [channels.value]);
  // The reply names the connection as the test went through it, and a card
  // shows the result only while it lists the connection so. Sent from a card
  // the list had not caught up with, or from the banner, whose connection is
  // complete's answer however often the connection was changed since, the
  // connections are read again so the card catches up. From the banner, the
  // card, which may be far below, is brought into view, where the result shows.
  const testChannel = (channel: AlertChannelView, reveal = false) => {
    const savesWhenSent = channelSavesSeen(tests, channel.id);
    void action.run(async () => {
      const reply = await request(alertsRequests.testChannel(channel.id)).catch((error: unknown) => {
        throw inConnectionWords(error);
      });
      const test = parseAlertChannelTest(reply);
      setTests((current) => channelTestLanded(current, test, savesWhenSent));
      if (channelTestShown(test, channel) === undefined) reloadChannels();
      if (reveal) document.getElementById(channelCardId(channel.id))?.scrollIntoView({ block: 'nearest' });
    });
  };
  // A save ended either way: the connection's result goes, a test sent before
  // lands as nothing, and the connections are read again, for a save whose
  // answer was lost after the gateway committed it too.
  const saveEnded = (channel: AlertChannelView | null) => {
    if (channel !== null) setTests((current) => channelSaveEnded(current, channel.id));
    reloadChannels();
  };
  const add = (kind: AlertChannelKind) => {
    setJustAdded(null);
    setAppChange(null);
    setEditing({ kind, channel: null });
  };
  return (
    <div className="stack">
      {returned !== null ? (
        <SlackInstallNoticeBanner
          notice={returned.notice}
          {...(added === null ? {} : { onTest: () => testChannel(added, true) })}
          {...(returned.uncertain ? { recheck: { run: reloadChannels, checking: channels.loading, readAt: channelsReadAt } } : {})}
          onDismiss={slackReturn.dismiss}
        />
      ) : (
        justAdded !== null && (
          <SlackInstallNoticeBanner notice={{ tone: 'ok', words: channelAddedWords(justAdded), manageUrl: null }} onTest={() => testChannel(justAdded, true)} onDismiss={() => setJustAdded(null)} />
        )
      )}
      <ErrorMessage
        error={settings.error || channels.error || action.error}
        retry={() => {
          settings.reload();
          channels.reload();
        }}
      />
      {missingRedirectUrl !== null && (
        <p className="um-banner warn" role="status">
          Slack refuses new and reconnected Slack connections until the Slack app lists this gateway&apos;s new address.
          <a className="doc-link" href="#alert-slack-app">
            Go to Slack app
          </a>
        </p>
      )}
      <div className="row-between">
        <span className="stack-tight">
          <h3 className="section-title">Connections</h3>
          <span className="notice">Every alert reaches its readers&apos; inbox. A connection also sends the alerts it is set to send, by email or to Slack.</span>
        </span>
        <span className="row">
          <button type="button" className="btn btn-secondary" disabled={value === null || full || !emailReady} title={emailReady ? undefined : 'This gateway has no email server'} onClick={() => add('email')}>
            Create email connection
          </button>
          <button type="button" className="btn btn-primary" disabled={value === null || full} onClick={() => add('slack')}>
            Create Slack connection
          </button>
        </span>
      </div>
      {full && value !== null && <p className="notice">A gateway has at most {value.limits.channels} connections; delete one to create another.</p>}
      {channels.value !== null && list.length === 0 && (
        <div className="card">
          <EmptyState title="No connections yet">Alerts reach the inbox only. Create an email or Slack connection to send them on as well.</EmptyState>
        </div>
      )}
      {list.map((channel) => (
        <ChannelCard
          key={channel.id}
          channel={channel}
          workspaceName={workspaceName}
          test={tests.tests[channel.id]}
          busy={action.pending}
          canSend={channel.kind === 'slack' || emailReady}
          highlighted={added?.id === channel.id || justAdded?.id === channel.id}
          onTest={() => testChannel(channel)}
          onEdit={() => setEditing({ kind: channel.kind, channel })}
          {...(addToSlack && channel.kind === 'slack' ? { onReconnect: () => setReconnecting(channel) } : {})}
          onDelete={() => setDeleting(channel)}
        />
      ))}
      {value !== null && setup !== null && (
        <>
          <span className="stack-tight">
            <h3 className="section-title" tabIndex={-1} ref={settingsRef}>
              Settings
            </h3>
            <span className="notice">{deliverySettingsWords(cardShown)}</span>
          </span>
          {appChange !== null && (
            <p className="um-banner" role="status">
              {slackAppChangeWords(appChange, cardShown)}
            </p>
          )}
          <DeliverySettingsCard settings={value} />
          {cardShown && (
            <SlackAppCard
              settings={value}
              setup={setup}
              onChanged={reloadSettings}
              onConnect={() => {
                setAppChange(null);
                setConnectingApp(true);
              }}
              onDisconnected={() => {
                setAppChange('disconnected');
                reloadSettings();
              }}
            />
          )}
        </>
      )}
      {connectingApp && value !== null && (
        <ConnectSlackAppDrawer
          settings={value}
          onClose={() => setConnectingApp(false)}
          onConnected={(meanwhile) => {
            slackAppConnected();
            setAppChange(meanwhile ? 'meanwhile' : 'connected');
          }}
          onOutcomeUnknown={slackAppConnected}
        />
      )}
      {editing !== null && value !== null && setup !== null && (
        <AlertChannelDrawer
          kind={editing.kind}
          channel={editing.channel}
          settings={value}
          workspaces={choices}
          slackSetup={setup}
          continueInSlack={continueInSlack}
          onSlackConnected={slackAppConnected}
          onClose={() => setEditing(null)}
          onSaved={(created) => {
            setEditing(null);
            if (created !== null) setJustAdded(created);
            saveEnded(editing.channel);
          }}
          onSaveFailed={() => saveEnded(editing.channel)}
        />
      )}
      {reconnecting !== null && value !== null && (
        <ConfirmDialog
          title={`Reconnect ${reconnecting.name}?`}
          body={slackReconnectWords(reconnecting, app?.seenAs?.teamName ?? null, missingRedirectUrl)}
          confirmLabel="Continue in Slack"
          danger={false}
          onClose={() => setReconnecting(null)}
          onConfirm={async () => {
            const notice = await continueInSlack({ reconnect: { channelId: reconnecting.id } });
            if (notice !== null) throw new Error(notice.words);
          }}
        />
      )}
      {deleting !== null && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          body={
            deleting.slack === null ? (
              CHANNEL_DELETE_WORDS
            ) : (
              <>
                {CHANNEL_DELETE_WORDS} {SLACK_WEBHOOK_STAYS_WORDS}{' '}
                <a className="doc-link" href={deleting.slack.manageUrl} target="_blank" rel="noopener noreferrer">
                  Manage in Slack ↗
                </a>
              </>
            )
          }
          confirmLabel="Delete"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const channel = deleting;
            await um.withStepUp(() => request(alertsRequests.deleteChannel(channel.id)));
            if (justAdded?.id === channel.id) setJustAdded(null);
            channels.reload();
          }}
        />
      )}
    </div>
  );
}
