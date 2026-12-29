import { option, namespace, command, enumeration, fixedHttp, field, sessionOnly, alertAdmin } from './builders.js';
import { publicRequestSafety, write } from './presets.js';
import { commandName } from '../command-name.js';

export const alertOutputSafety = 'Output values pass the same fail-closed masking as api, with aliases learned from the request and the whole reply; masked values print as █. A key alert\'s gateway key id, its drill-down link (/spend/?…&spendKey=<id>) and its fallback link (/api-keys/?…&key=<id>) print in clear when the link names that alert\'s own key; only these commands vouch for those links, so the same parameters anywhere else, such as in api output or in a link naming another key, are secret. Public values may still be over-masked: a key id that is not a gateway key id is treated as a secret, so it and its links print as █, and once such an alert is on the page, links sharing any query part of 8 or more characters with its drill-down link (such as the month or by=model) may print as █ too. Body positions of a known or learned gateway token are counted across the whole page, every alert and nextCursor included, so once the page shows too many of one token\'s positions every alert value showing any of them prints as █ and a nextCursor showing any of them is refused; each alert keeps its own work budget, so a large valid page lists whole. nextCursor is not masked but is refused if it echoes the bearer or a learned alias. A reply too large to mask (for list, retry with a smaller --limit) or too deep to mask, or one carrying a malformed cursor, a credential prefix in its cursor or a link that is not origin-relative, is refused.';

const alertWorkspace = (description: string) => option('workspace-id', description);

export const alerts = namespace('alerts', 'Read and mark spend alerts in your inbox', [
  command('alerts list', 'List spend alerts the gateway lets this credential see', [
    enumeration('filter', 'all or unread; omitted uses the gateway default', ['all', 'unread']),
    option('limit', 'Page size; omitted uses the gateway default; the gateway enforces its range', 'integer'),
    alertWorkspace('Only alerts raised in this public workspace id'),
    option('cursor', 'Opaque nextCursor from a previous page with the same --filter and --workspace-id; pass it as --cursor=<nextCursor>'),
  ], {
    description: `Read one gateway page of the spend alerts the gateway's alert visibility rules let this credential see, newest first. The route requires budgets.read, and the gateway further filters rows. An alert older than thirty days, or whose budget does not notify this reader, reads as read. Only the supplied --filter, --limit, --workspace-id and --cursor are sent. nextCursor, passed back as --cursor=<nextCursor>, continues the same walk; the gateway refuses a cursor issued for another filter, workspace or reader. No automatic paging. Read state is per reader and unchanged by reads. Budget targets and other unvalidated fields are withheld. --dry-run still performs this read. ${alertOutputSafety} ${publicRequestSafety}`,
    operation: { id: 'alerts.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/alerts') },
    output: { version: 1, fields: [
      field('alerts', 'public-alert[]', 'Id, times, read state, thresholds, percent, spent, period, budget summary, affected scope and dashboard links'),
      field('nextCursor', 'string|null', 'Gateway continuation cursor; null on the final page'),
    ] },
  }),
  command('alerts unread-count', 'Count unread spend alerts', [alertWorkspace('Only alerts raised in this public workspace id')], {
    description: `Read how many alerts the gateway lets this credential see are unread (the route requires budgets.read, and the gateway further filters rows); an alert older than thirty days, or whose budget does not notify this reader, is not counted. capped is true when the count is only a floor. Does not change read state. --dry-run still performs this read. ${alertOutputSafety} ${publicRequestSafety}`,
    operation: { id: 'alerts.unread-count', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/alerts/unread-count') },
    output: { version: 1, fields: [field('count', 'integer', 'Unread alerts this credential may see'),
      field('capped', 'boolean', 'Whether there may be more than count')] },
  }),
  command('alerts mark-read', 'Mark spend alerts read', [
    { ...option('id', 'Public alert id; repeat for several; never a credential'), repeatable: true },
    option('all', 'Mark every unread alert the gateway lets this credential see', 'boolean'),
    alertWorkspace('With --all: only alerts raised in this public workspace id'),
    option('cursor', 'With --all: nextCursor from a previous mark-read --all reply with the same --workspace-id; pass it as --cursor=<nextCursor>'),
  ], {
    description: `Mark the named alerts, or with --all every unread alert the gateway lets this credential see, read for this reader only. The route requires budgets.read, and the gateway further filters rows. Alerts the reader cannot see and unknown ids are ignored alike, and an alert older than thirty days, or whose budget does not notify this reader, already reads as read and is not marked; marked counts newly marked alerts. One request per call: when more is true, repeat with --all --cursor=<nextCursor> yourself; nothing is repeated automatically. Dry-run reads no profile or credential, sends no request and creates no files; the gateway has not checked its preview. ${alertOutputSafety} ${publicRequestSafety}`,
    operation: { id: 'alerts.mark-read', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/alerts/read') },
    constraints: [{ kind: 'exactlyOne', options: ['id', 'all'] },
      { kind: 'requires', option: 'workspace-id', required: 'all' }, { kind: 'requires', option: 'cursor', required: 'all' }],
    output: { version: 1, fields: [
      field('marked', 'integer', 'Alerts newly marked read'),
      field('more', 'boolean', 'With --all: unread alerts may remain past this call'),
      field('nextCursor', 'string|null', 'With --all: cursor for the next call; null when none'),
      field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution'),
    ] },
  }),
  sessionOnly('alerts settings', 'Read alert settings (dashboard only)', 'GET /control/v1/alert-settings'),
  sessionOnly('alerts deliveries', 'Read an alert\'s delivery history (dashboard only)', 'GET /control/v1/alerts/:alertId/deliveries'),
], {
  description: 'Bearer reads of the spend-alert inbox: list, unread count and mark read. The routes require budgets.read, and the gateway further filters rows to what this credential may see. Alert settings and delivery histories are session-only and unavailable to this bearer-only CLI; use the dashboard.',
  examples: [
    { command: `${commandName} alerts list --filter unread --json`, description: 'Read the newest unread alerts' },
    { command: `${commandName} alerts mark-read --id <alert-id> --json`, description: 'Mark one alert read' },
    { command: `${commandName} alerts mark-read --all --dry-run --json`, description: 'Preview marking every unread alert read' },
  ], related: ['alerts list --help', 'alert-channels --help', 'auth status --help'],
});

export const alertChannels = namespace('alert-channels', 'Alert destinations and Slack setup (dashboard only)', [
  sessionOnly('alert-channels list', 'List alert channels (dashboard only)', 'GET /control/v1/alert-channels'),
  sessionOnly('alert-channels view', 'Read an alert channel (dashboard only)', 'GET /control/v1/alert-channels/:channelId'),
  sessionOnly('alert-channels create', 'Create an alert channel (dashboard only)', 'POST /control/v1/alert-channels'),
  sessionOnly('alert-channels edit', 'Update an alert channel (dashboard only)', 'PATCH /control/v1/alert-channels/:channelId'),
  sessionOnly('alert-channels remove', 'Remove an alert channel (dashboard only)', 'DELETE /control/v1/alert-channels/:channelId'),
  sessionOnly('alert-channels test', 'Send a test alert to a channel (dashboard only)', 'POST /control/v1/alert-channels/:channelId/test'),
  sessionOnly('alert-channels deliveries', 'Read a channel\'s delivery history (dashboard only)', 'GET /control/v1/alert-channels/:channelId/deliveries'),
  namespace('alert-channels slack-app', 'Manage the Slack app alert channels use (dashboard only)', [
    sessionOnly('alert-channels slack-app set', 'Connect or replace the Slack app (dashboard only)', 'PUT /control/v1/alert-slack/app'),
    sessionOnly('alert-channels slack-app remove', 'Disconnect the Slack app (dashboard only)', 'DELETE /control/v1/alert-slack/app'),
  ], { description: `Unavailable to this bearer-only CLI: the Slack app routes are ${alertAdmin}. Use the gateway dashboard.` }),
  namespace('alert-channels slack-install', 'Add a Slack channel through Add to Slack (dashboard only)', [
    sessionOnly('alert-channels slack-install start', 'Start Add to Slack (dashboard only)', 'POST /control/v1/alert-slack/installs'),
    sessionOnly('alert-channels slack-install complete', 'Complete Add to Slack (dashboard only)', 'POST /control/v1/alert-slack/installs/complete'),
    sessionOnly('alert-channels slack-install cancel', 'Cancel Add to Slack (dashboard only)', 'POST /control/v1/alert-slack/installs/cancel'),
  ], { description: `Unavailable to this bearer-only CLI: the Add to Slack routes are ${alertAdmin}. Use the gateway dashboard.` }),
], {
  description: `Alert channels, their delivery histories, the Slack app and Add to Slack are unavailable to this bearer-only CLI: every route is ${alertAdmin}. Each command refuses with SESSION_REQUIRED before any request or credential read, --dry-run included; use the gateway dashboard.`,
  related: ['alerts --help', 'open --help', 'auth status --help'],
});
