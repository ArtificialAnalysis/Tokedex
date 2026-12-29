import { option, enumeration, field, namespace, command, fixedHttp } from './builders.js';
import type { OptionSpec, ConstraintSpec } from './types.js';
import { publicRequestSafety, write } from './presets.js';

const budgetWindows = ['day', 'week', 'month', 'total'] as const;

const mayHideCredential = 'refused locally if it could hide a credential: a percent sign, bare or written %25 (which decodes to %), or an escape that is not valid UTF-8; name: value or name=value where the name contains token, secret, password, key, credential, authorization or cookie; a #, ? or & directly before such a name, or before reset or invite, with or without =; #reset or #invite; Bearer text or a tokedex_ token';

const budgetId = () => option('id', 'Budget id: bud_ followed by a 26-character Crockford ULID', 'string', true);

const usdLimit = (required: boolean) => option('limit', 'USD decimal string in the gateway grammar: 0 or 1-9 integer digits without a leading zero, then optionally . and 1-9 digits; no sign, exponent or grouping; zero refused; sent exactly as written, never as a number', 'usd', required);

const budgetPolicy = [
  enumeration('unknown-price', 'Calls without a known price: block (gateway default) or allow', ['block', 'allow']),
  enumeration('on-limit', 'At the limit: refuse requests (gateway default) or alert only', ['refuse', 'alert']),
  { ...option('alert-threshold', 'Alert threshold percentage; repeat in ascending order (the gateway accepts whole percentages 1-100, at most eight, distinct)', 'integer'), repeatable: true },
  option('note', `Operator note; amounts readers cannot see hide it too; ${mayHideCredential}`),
];

const policyBudgets = 'Org, workspace and per-key default (each) budgets are policy, set by policy rather than here; the gateway refuses to write them through this command with a conflict (exit 6).';

const budgetOutput = field('budget', 'public-budget|null', 'Gateway budget view: id, target, window, limit Money, policy, note, counting, timestamps and progress; Money is {amount, currency: USD} or null when hidden; null during dry-run');

const writePreview = field('preview', 'write-preview|null', 'Requested change, unchecked by the gateway; null after execution');

const scopeSelector = (request: boolean): OptionSpec[] => [
  option('key-id', 'Select one API key scope by public key id'), option('user-id', 'Select one person scope by user id'),
  option('workspace-id', 'Select one workspace scope by id'),
  enumeration('scope-kind', 'Select a scope by kind; key, user and workspace need --scope-id; org takes none', ['key', 'user', 'workspace', 'org']),
  option('scope-id', 'Scope id for --scope-kind key, user or workspace'),
  ...(request ? [option('request-id', 'Select one request\'s settlements; install-wide readers only')] : []),
];

const scopeConstraints = (request: boolean): ConstraintSpec[] => [
  { kind: 'exactlyOne', options: ['key-id', 'user-id', 'workspace-id', 'scope-kind', ...(request ? ['request-id'] : [])] },
  { kind: 'requires', option: 'scope-id', required: 'scope-kind' },
];

const attributionFilter = 'needs user management on: a gateway without it ignores this filter on usage report, which the CLI then refuses, and serves no usage series';

const usageFilters = (sinceRequired: boolean): OptionSpec[] => [
  option('since', 'Window start, ISO-8601 with a time zone', 'datetime', sinceRequired), option('until', 'Window end, ISO-8601 with a time zone', 'datetime'),
  ...['status', 'provider', 'model', 'agent', 'project', 'tag', 'search'].map((name) => option(name, `Filter by ${name}; passed through to the gateway; ${mayHideCredential}`)),
  option('key-id', `Filter by API key id; ${attributionFilter}`), option('user-id', `Filter by user id; ${attributionFilter}`),
  option('workspace-id', `Filter by workspace id; ${attributionFilter}`), option('request-id', `Filter by request id; ${attributionFilter}`),
  enumeration('sessions', `Session grouping filter; ${attributionFilter}`, ['grouped', 'sourced']),
];

const usageFields = [
  field('money', 'raw|hidden|null', 'Gateway money mode: hidden withholds every costUsd; null when the gateway omits it (user management off)'),
  field('directory', 'attribution-directory|null', 'Names and states of the keys, users and workspaces the rows name; null when omitted'),
];

const usageNote = 'Requires usage.read; the gateway narrows rows to the reader\'s reach. CSV is not supported by the CLI: format is never sent, so the gateway replies in JSON. Token counts and costUsd are the gateway\'s numbers, unchanged. Calls and traces are out of scope. Very large replies, such as grouping by key on installs with many keys, may exceed the masker\'s safety limits and are refused rather than shown partially (OUTPUT_MASK_LIMIT); narrow --since/--until, filter or group more coarsely. Uses auth status host-bound bearer rules; reads are read-only and --dry-run still reads.';

const spendNote = 'Requires spend.read on the selected scope; the gateway refuses scopes outside the reader\'s reach (403) and shows amounts through its money view (null when hidden). Exactly one selector is enforced locally before any request. Uses auth status host-bound bearer rules; reads are read-only and --dry-run still reads.';

export const budgets = namespace('budgets', 'Manage spend budgets', [
  command('budgets list', 'List budgets', [
    enumeration('target-kind', 'Only budgets with this target kind', ['org', 'key', 'workspace', 'user', 'model', 'each']),
    option('target-id', 'Only budgets whose target names this id'), enumeration('window', 'Only budgets with this window', budgetWindows),
    enumeration('state', 'Only budgets whose progress is in this state', ['ok', 'warning', 'exceeded']),
    option('workspace-id', 'Only budgets that bind requests made in this workspace; rows then say whether they are inherited'),
  ], {
    description: 'Read every budget the gateway lets this bearer read (budgets.read); the gateway filters rows by scope and has no pagination, so the list is complete for this reader. Filters are sent as query parameters. Ledger metadata (mode, state, pending, lastSyncAt, rate-limit scope) is reported as the gateway gives it. Uses auth status host-bound bearer rules; --dry-run still reads.',
    operation: { id: 'budgets.list', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/budgets') },
    output: { version: 1, fields: [field('budgets', 'public-budget[]', 'Gateway budget views, in gateway order'),
      field('ledger', 'ledger-state', 'Spend ledger mode, state, pending count, lastSyncAt and rate-limit scope')] },
  }),
  command('budgets view', 'Read a budget', [budgetId()], {
    description: 'Read one budget and its progress in the current window. Money is {amount, currency: USD} as a decimal string, or null when this reader is not shown amounts. Uses auth status host-bound bearer rules; --dry-run still reads.',
    operation: { id: 'budgets.view', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/budgets/:budgetId') },
    output: { version: 1, fields: [budgetOutput] },
  }),
  command('budgets create', 'Create a budget', [
    enumeration('target-kind', 'What the budget binds: one key, person or model', ['key', 'user', 'model'], true),
    option('target-id', 'Target id: the key id, user id or public model id (passed through)', 'string', true),
    option('within-workspace', 'Confine a user or model budget to one workspace id'),
    enumeration('window', 'Calendar window (UTC) or total', budgetWindows, true), usdLimit(true), ...budgetPolicy,
  ], {
    description: `Create a key, person or model budget with budgets.manage over its target. ${policyBudgets} The gateway decides scope and may refuse (403) or report a duplicate target and window (409). Target and window cannot change later. --limit is a USD decimal string sent exactly as written. Omitted policy fields take gateway defaults. Dry-run reads no profile or credential, sends no request and creates nothing; it reports requested values only. ${publicRequestSafety}`,
    operation: { id: 'budgets.create', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/budgets') },
    output: { version: 1, fields: [budgetOutput, writePreview] },
  }),
  command('budgets edit', 'Update a budget\'s limit, policy or note', [budgetId(), usdLimit(false), ...budgetPolicy,
    option('clear-note', 'Clear the note (sends note: null)', 'boolean')], {
    description: `PATCH only the named fields. ${policyBudgets} Target and window cannot change (create a new budget instead). --alert-threshold replaces the whole list. An edit naming no field is refused locally as a usage error, before any request or dry-run preview; a change equal to current state is a gateway no-op. Dry-run reads no profile or credential and sends no request. ${publicRequestSafety}`,
    operation: { id: 'budgets.edit', ...write, availability: 'implemented', http: fixedHttp('PATCH /control/v1/budgets/:budgetId') },
    constraints: [{ kind: 'atMostOne', options: ['note', 'clear-note'] }],
    output: { version: 1, fields: [budgetOutput, writePreview] },
  }),
  command('budgets remove', 'Remove a budget', [budgetId()], {
    description: `Delete a budget with budgets.manage. ${policyBudgets} Spend counters are facts and remain; a new budget on the scope sees them. Dry-run reads no profile or credential and sends no request. ${publicRequestSafety}`,
    operation: { id: 'budgets.remove', ...write, availability: 'implemented', http: fixedHttp('DELETE /control/v1/budgets/:budgetId') },
    output: { version: 1, fields: [field('removed', 'budget-removal|null', 'Removed budget id and deleted: true; null during dry-run'), writePreview] },
  }),
  command('budgets members', 'List the members of a per-key default budget', [budgetId()], {
    description: 'Members exist for only `each` (per-key default) budgets; the gateway refuses any other budget. It returns at most 200 members, biggest spenders in the current window first, with no cursor, so a longer membership is truncated at the gateway cap and the reply does not say so. Members outside the reader\'s spend.read are left out. Uses auth status host-bound bearer rules; --dry-run still reads.',
    operation: { id: 'budgets.members', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/budgets/:budgetId/members') },
    output: { version: 1, fields: [field('budgetId', 'string', 'Budget id'), field('window', 'string', 'Budget window'),
      field('windowStart', 'string|null', 'Current window start'), field('resetsAt', 'string|null', 'Current window end'),
      field('members', 'budget-member[]', 'Scope, spent and remaining Money (null when hidden), state and call count')] },
  }),
  command('budgets adjust', 'Correct a budget\'s counted spend', [budgetId(),
    option('amount', 'Signed USD decimal string: the --limit grammar with an optional leading -; zero refused; sent exactly as written. Write --amount -2.5 or --amount=-2.5', 'signed-usd', true),
    enumeration('reason-code', 'Why the counter is corrected', ['correction', 'grant', 'refund'], true),
    option('window-start', 'Window the adjustment is for, as progress.windowStart shows it; refused once that window has ended', 'datetime'),
    option('idempotency-key', 'Idempotency-Key header: 1-255 printable ASCII characters without spaces; public de-duplication data, shown as given and never treated as a credential'),
  ], {
    description: `${policyBudgets} Adjustments are install-wide only: the gateway requires budgets.manage on the install, so a workspace-scoped budget manager is refused (403). A positive amount adds counted spend; a negative amount credits spend back, lifting every budget on that scope, and can give back no more than the budget has counted (409). The reply's amount is signed. With --idempotency-key the gateway keys the settlement by it with the caller, budget and scope: repeating the same adjustment returns the original and applies nothing, and reusing the key for a different amount or reason is a 409 conflict. The CLI never generates a key and never retries; without one, a repeat after an unknown outcome may apply twice. Dry-run reads no profile or credential and sends no request. ${publicRequestSafety}`,
    operation: { id: 'budgets.adjust', ...write, availability: 'implemented', http: fixedHttp('POST /control/v1/budgets/:budgetId/adjustments') },
    output: { version: 1, fields: [field('adjustment', 'budget-adjustment|null', 'Settlement id, budget id, scope, window, signed Money amount (null when hidden) and reason; null during dry-run'), writePreview] },
  }),
], { description: 'List, read, create, edit and remove budgets, list per-key default members and adjust counted spend. USD amounts are decimal strings in the gateway grammar and are never converted to numbers. Writes support --dry-run with no request, profile or credential read. Reads remain read-only with --dry-run.' });

export const usage = namespace('usage', 'Read usage reports', [
  command('usage report', 'Read a usage rollup', [
    enumeration('group-by', 'Group rows by this dimension', ['agent', 'model', 'provider', 'key', 'tag', 'project', 'user', 'workspace'], true), ...usageFilters(false),
  ], {
    description: `Read one grouped rollup over the filtered window. ${usageNote}`,
    operation: { id: 'usage.report', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /observability/v1/usage') },
    output: { version: 1, fields: [field('rows', 'usage-row[]', 'Grouped rows: name, calls, token totals, costUsd when shown, coverage'),
      field('page', 'page', 'Gateway page metadata as reported'), field('groupBy', 'string', 'Grouping dimension'),
      field('summary', 'usage-summary', 'Totals over the whole filtered window'), field('window', 'usage-window', 'Resolved since and until'), ...usageFields] },
  }),
  command('usage series', 'Read a usage time series', [
    enumeration('interval', 'UTC bucket size', ['minute', 'hour', 'day'], true),
    enumeration('group-by', 'Split series by this dimension', ['agent', 'model', 'provider', 'key', 'tag', 'project', 'user', 'workspace']),
    enumeration('rank-by', 'Rank the top series by', ['calls', 'costUsd', 'totalTokens']),
    option('top', 'Positive integer number of series; the gateway clamps it to 20 and reports the value it used', 'integer'), ...usageFilters(true),
  ], {
    description: `Read bucketed usage; the gateway bounds the window per interval and groups series past the top N as __other__. ${usageNote}`,
    operation: { id: 'usage.series', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /observability/v1/usage/series') },
    output: { version: 1, fields: [field('interval', 'string', 'Bucket size'), field('window', 'series-window', 'Floored since and exclusive until'),
      field('buckets', 'string[]', 'Every bucket start in the window'), field('groupBy', 'string|null', 'Grouping dimension'),
      field('rankBy', 'string', 'Ranking'), field('top', 'integer', 'Series count the gateway used after clamping'),
      field('series', 'usage-series[]', 'Per-group totals and sparse points'), field('summary', 'usage-point', 'Window totals'), ...usageFields] },
  }),
], { description: 'Read observability usage rollups and series as JSON. CSV export is not supported by the CLI.' });

export const spend = namespace('spend', 'Read spend counters and settlements', [
  command('spend subject', 'Read a scope\'s budgets, rate limits and spend', scopeSelector(false), {
    description: `Read the budgets binding one key, user, workspace or the org, the constraining one, rate limits, spend per window and ledger state. Requests are not subjects. Budgets set to --on-limit alert never bind, so budgets leaves them out; when any target exactly this subject, alertOnlyBudgets counts them and names the budgets list command that shows them, from one more read (GET /control/v1/budgets, budgets.read). Only budgets whose target is this key, user, workspace or the org count: not budgets on the rest of a key's chain, nor a user's budgets within a workspace. alertOnlyBudgets is null both when there are none and when that read is refused or fails; a null never means the subject read failed. ${spendNote}`,
    constraints: scopeConstraints(false),
    operation: { id: 'spend.subject', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/spend/subject', 'GET /control/v1/budgets') },
    output: { version: 1, fields: [field('subject', 'spend-subject', 'Selected subject ids'), field('effective', 'effective-budget|null', 'Tightest visible budget'),
      field('budgets', 'subject-budget[]', 'Visible binding budgets with Money limit, spent and remaining'),
      field('rateLimits', 'rate-limit[]', 'Key rate limits with per-minute rate, burst and enforcement scope'),
      field('spend', 'window-money', 'Money spent per window: day, week, month and total'), field('ledger', 'ledger-state', 'Spend ledger state'),
      field('alertOnlyBudgets', 'alert-only-budgets|null', 'Count of alert-only budgets targeting exactly this subject (not its key chain or a workspace member scope) and the budgets list command that shows them; null when there are none, and also when they could not be read')] },
  }),
  command('spend series', 'Read a scope\'s spend per window', [...scopeSelector(false),
    enumeration('window', 'Window size; the gateway default is day', ['day', 'week', 'month']),
    option('from', 'Series start; the gateway default is 30 days before --to', 'datetime'), option('to', 'Series end; the gateway default is now', 'datetime')], {
    description: `Read one point per window between --from and --to; the gateway refuses more than 400 points. Requests have no series. ${spendNote}`,
    constraints: scopeConstraints(false),
    operation: { id: 'spend.series', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/spend/series') },
    output: { version: 1, fields: [field('scope', 'spend-scope', 'Selected scope'), field('window', 'string', 'Window size'),
      field('points', 'spend-point[]', 'Window start, spent Money, call and token counts')] },
  }),
  command('spend settlements', 'Read recent settlements', [...scopeSelector(true),
    option('limit', 'Positive integer; the gateway clamps it to 1-200 (default 50) and reports no truncation', 'integer'),
    option('since', 'Only settlements since this time', 'datetime')], {
    description: `Read recent settlements of one scope or one request; a request id needs an install-wide reader. ${spendNote}`,
    constraints: scopeConstraints(true),
    operation: { id: 'spend.settlements', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /control/v1/spend/settlements') },
    output: { version: 1, fields: [field('settlements', 'settlement[]', 'Id, kind, request id, times, cost Money (null when hidden), pricing, provider, model, price source and usage')] },
  }),
], { description: 'Read spend counters, series and settlements by exactly one selector. Read-only.' });

export const limits = command('limits', 'Read the calling API key\'s budgets and rate limits', [
  option('key-file', 'Read the API key from this owner-only 0600 regular file; no symlinks', 'path'),
  option('key-stdin', 'Read the API key from redirected standard input (8194 bytes, 3 seconds)', 'boolean'),
], {
  description: 'Read GET /v1/limits as the API key itself. It needs an explicit API key (tokedex_ik_, the family the gateway authenticates as inference) from exactly one of --key-file or --key-stdin; other token families are refused locally before any request. It never uses or sends the saved admin profile bearer or TOKEDEX_TOKEN, and never opens a saved profile. The host comes only from --host or TOKEDEX_HOST. The gateway serves this route only while user management is on (otherwise 404) and refuses non-inference principals (403). Amounts are decimal USD strings and appear only where the gateway discloses them. --dry-run still reads.',
  operation: { id: 'limits', effect: 'read', target: 'http', availability: 'implemented', http: fixedHttp('GET /v1/limits') },
  constraints: [{ kind: 'exactlyOne', options: ['key-file', 'key-stdin'] }],
  output: { version: 1, fields: [field('keyId', 'string', 'Public id of the calling key'),
    field('budgets', 'key-budget[]', 'Scope, the public model id as model on a model budget, window, applies_via, resets_at, exhausted and disclosed limit_usd, spent_usd, remaining_usd strings'),
    field('rateLimits', 'key-rate-limit[]', 'Scope, requests_per_minute, remaining and reset_ms')] },
});
