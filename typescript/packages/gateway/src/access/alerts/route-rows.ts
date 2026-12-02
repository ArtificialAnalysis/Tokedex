// The spend-alert rows of the route table, a group of their own beside the
// foundation's and the workspaces', so neither group's pinned lists move.
//
// The inbox is read under `budgets.read`, a list the handler filters row by
// row with the gate's filter (`filtersRows`), as `GET /budgets` is: anyone who
// reads some budgets reads the alerts they may see, and anyone who reads none
// is refused (403, never a sign-out). Marking alerts read is the same list
// acted on. The unread count is what the dashboard's badge polls on a timer,
// so it is `passive`: it never moves a session's idle deadline. An open inbox
// page is read again with each of the badge's checks, and an open delivery
// history while a send is under way; those repeats say so and are passive
// too (`'when-asked'`), while a person's own read of either is activity.
//
// Choosing where alerts go sends the org's money outward, so it is held to
// more than any one permission: changing server settings, and reading every
// budget and all spend, install-wide (`ALERT_ADMIN`). Every row is
// session-only, so no bearer credential (a management key, a personal access
// token, the master key in a header) can read or change a destination, and
// every write but two needs a recent sign-in. A test send changes nothing; it
// is journaled before it goes out and throttled per channel. Cancelling Add
// to Slack only burns the caller's own round trip, which no one else can use,
// so a person whose sign-in grew old in Slack can still let go of theirs.
// Nothing here reveals a secret: a Slack channel's URL, and the Client Secret
// of the Slack app channels are added through, go in and never come back out.
// Starting Add to Slack answers with a completion key, which is no credential
// on its own: it finishes only the round trip its caller started, in the tab
// that started it, within ten minutes.
//
// Imports only the contract: the gate reads this table on every request.

import { controlRow, filteringRows, type PermissionRequirement, type RouteGuard, type RouteMethod, type RouteRow } from '../contract/index.js';

export const ALERT_ADMIN: PermissionRequirement = { allOf: ['settings.manage', 'spend.read', 'budgets.read'] };

function admin(method: RouteMethod, path: string, extra: Omit<RouteGuard, 'permission' | 'resource'> = {}): RouteRow {
  return controlRow(method, path, ALERT_ADMIN, 'install', { sessionOnly: true, ...extra });
}

const write = (method: RouteMethod, path: string): RouteRow => admin(method, path, { stepUp: 'always' });

const inbox = (method: RouteMethod, path: string): RouteRow => filteringRows(controlRow(method, path, 'budgets.read', 'list'));

/** The inbox rows: every one a list under `budgets.read`, served with the gate's row filter. */
export const SPEND_ALERT_INBOX_ROWS: readonly RouteRow[] = [
  { ...inbox('GET', '/alerts'), passive: 'when-asked' },
  { ...inbox('GET', '/alerts/unread-count'), passive: true },
  inbox('POST', '/alerts/read'),
];

export const SPEND_ALERT_ROUTE_ROWS: readonly RouteRow[] = [
  ...SPEND_ALERT_INBOX_ROWS,
  admin('GET', '/alert-settings'),
  admin('GET', '/alert-channels'),
  write('POST', '/alert-channels'),
  admin('GET', '/alert-channels/:channelId'),
  write('PATCH', '/alert-channels/:channelId'),
  write('DELETE', '/alert-channels/:channelId'),
  admin('POST', '/alert-channels/:channelId/test'),
  { ...admin('GET', '/alert-channels/:channelId/deliveries'), passive: 'when-asked' },
  { ...admin('GET', '/alerts/:alertId/deliveries'), passive: 'when-asked' },
  write('PUT', '/alert-slack/app'),
  write('DELETE', '/alert-slack/app'),
  write('POST', '/alert-slack/installs'),
  write('POST', '/alert-slack/installs/complete'),
  admin('POST', '/alert-slack/installs/cancel'),
];
