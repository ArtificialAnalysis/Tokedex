// The spend-alert inbox: one gateway request per command and only validated
// public fields in output. These routes are outside the gateway's HttpRoute
// types, so their replies are checked here.
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { bearerConnection, invalidResponse, requestJson } from './http.js';
import { assertPublicStrings, credentialTokenPrefixes, preview, publicInput, record, text, writeResponseInvalid } from './keys.js';
import { createMasker } from './output-mask.js';
import type { MaskLimit } from './output-mask.js';
import type { ParsedCommand } from './parser.js';

interface Money { amount: string; currency: string }

// Gateway enums for the alert view (its BudgetWindow and affected kinds).
const budgetWindows: readonly unknown[] = ['day', 'week', 'month', 'total'];
const affectedKinds: readonly unknown[] = ['org', 'workspace', 'key', 'person', 'model'];
// Cursors are opaque base64url, bounded alike in both directions; the gateway owns their content.
const cursorPattern = /^[A-Za-z0-9_-]{1,2048}$/u;
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

// A reply object without the named fields.
function omit(reply: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(reply).filter(([key]) => !keys.includes(key)));
}
// Only size limits can be helped by a smaller page.
function listMaskLimit(kind: MaskLimit): CliError {
  return kind === 'depth' || kind === 'name collision' ? invalidResponse() : new CliError(7, 'INVALID_RESPONSE',
    'The gateway reply was too large to mask safely.', 'Retry with a smaller --limit. No unmasked output was displayed.');
}

/**
 * The CLI's fail-closed output policy (as for api), after the raw reply's structure is checked. Aliases are
 * learned once from the request and the whole raw reply, every alert and dropped field included; each projection's
 * values are then masked with that shared set, each call with its own work budget. A list page counts token body
 * positions across every alert and its cursor (see `alertsList`). Masked values print as █. Only
 * values are masked: the projection's keys are fixed names, so an alias can never rename or collide them.
 * A key alert's own links are vouched for when they name its key, so its gateway key id in a /spend/ link's
 * spendKey or an /api-keys/ link's key prints; anywhere else such a parameter is secret.
 * A reply cursor is neither collected nor masked, because random base64url can match the broad credential
 * pattern and a masked cursor cannot be passed back; a cursor that echoes the bearer or any learned alias refuses
 * the reply instead. Any masking limit refuses the reply, including one reached while learning aliases from a
 * reply with nothing to mask.
 */
function inboxMasker(request: Record<string, unknown>, reply: Record<string, unknown>, token: string,
  failure: () => CliError, limitFailure: (kind: MaskLimit) => CliError = failure, links: readonly string[] = [], page = false) {
  let limited: MaskLimit | null = null;
  const masker = createMasker({ request, reply: omit(reply, ['nextCursor']) }, [token],
    { requestRoot: request, onLimit: (kind) => { limited ??= kind; }, publicLinks: { 'alert-links': links },
      ...page ? { exposure: { mode: 'counted', bodies: new Map() } } : {} });
  const unlimited = () => { if (limited) throw limitFailure(limited); };
  unlimited();
  return {
    mask: <T>(projected: T): T => {
      const leaves: unknown[] = [];
      const gather = (node: unknown): void => {
        if (Array.isArray(node)) node.forEach(gather);
        else if (record(node)) Object.values(node).forEach(gather);
        else leaves.push(node);
      };
      gather(projected);
      const masked = masker.mask(leaves);
      unlimited();
      if (!Array.isArray(masked)) throw failure();
      let index = 0;
      const rebuild = (node: unknown): unknown => Array.isArray(node) ? node.map(rebuild)
        : record(node) ? Object.fromEntries(Object.entries(node).map(([key, child]) => [key, rebuild(child)])) : masked[index++];
      return rebuild(projected) as T;
    },
    cursor: (cursor: string | undefined): string | null => {
      if (cursor === undefined) return null;
      const echoed = masker.echoes(cursor);
      unlimited();
      if (echoed) throw failure();
      return cursor;
    },
  };
}

// links.ts names a key alert's own key: spendKey in a /spend/ link, key in an /api-keys/ link.
// Only such a link is vouched for, and only when that parameter appears once, raw, as the key's id.
function namesAffectedKey(alert: { affected: { kind: string; id: string } }, link: string): boolean {
  const query = link.indexOf('?');
  const name = { '/spend/': 'spendKey', '/api-keys/': 'key' }[link.slice(0, query)];
  if (alert.affected.kind !== 'key' || query < 0 || name === undefined) return false;
  const values = link.slice(query + 1).split('#', 1)[0]!.split('&').filter((pair) => pair.startsWith(`${name}=`));
  return values.length === 1 && values[0] === `${name}=${alert.affected.id}`;
}

// Structure checks on the raw reply refuse any string that echoes the caller's bearer literally.
function nullableText(value: unknown, secrets: readonly string[]): value is string | null {
  return value === null || text(value, secrets);
}
function time(value: unknown, secrets: readonly string[]): value is string {
  return text(value, secrets) && isoTime.test(value) && Number.isFinite(Date.parse(value));
}
function nullableTime(value: unknown, secrets: readonly string[]): value is string | null {
  return value === null || time(value, secrets);
}
// Reply cursors are never masked (see inboxMasker), so registered token prefixes are refused here, case-sensitively.
function cursorText(value: unknown, secrets: readonly string[]): value is string {
  return text(value, secrets) && cursorPattern.test(value) && !credentialTokenPrefixes.some((prefix) => value.includes(prefix));
}
// Dashboard links are origin-relative paths (links.ts); anything else is refused.
function link(value: unknown, secrets: readonly string[]): value is string | null {
  return value === null || (text(value, secrets) && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\'));
}
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function finites(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(finite);
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function publicCursor(value: unknown): string {
  if (typeof value !== 'string' || !cursorPattern.test(value)) throw usageError(
    'Invalid cursor.', 'Pass back a nextCursor exactly as a previous reply returned it.');
  assertPublicStrings(value);
  return value;
}
function optional(parsed: ParsedCommand, name: string, check: (value: unknown) => string): string | undefined {
  const value = parsed.values.get(name);
  return value === undefined ? undefined : check(value);
}

function money(value: unknown, secrets: readonly string[]): Money {
  if (!record(value) || !text(value.amount, secrets) || !/^-?\d+(?:\.\d+)?$/u.test(value.amount) || !text(value.currency, secrets)) throw invalidResponse();
  return { amount: value.amount, currency: value.currency };
}
function period(value: unknown, secrets: readonly string[]) {
  if (!record(value) || !nullableTime(value.start, secrets) || !nullableTime(value.end, secrets)) throw invalidResponse();
  return { start: value.start, end: value.end };
}
// budget.target is withheld: its union is not validated here.
function budget(value: unknown, secrets: readonly string[]) {
  if (!record(value) || !text(value.id, secrets) || typeof value.window !== 'string' || !budgetWindows.includes(value.window) ||
    (value.appliesVia !== 'explicit' && value.appliesVia !== 'default') || !finites(value.thresholds) || typeof value.exists !== 'boolean') throw invalidResponse();
  return { id: value.id, window: value.window, appliesVia: value.appliesVia, limit: money(value.limit, secrets),
    thresholds: value.thresholds, exists: value.exists };
}
function affected(value: unknown, secrets: readonly string[]) {
  if (!record(value) || typeof value.kind !== 'string' || !affectedKinds.includes(value.kind) ||
    !text(value.id, secrets) || !nullableText(value.name, secrets)) throw invalidResponse();
  const workspace = value.workspace;
  if (workspace === null) return { kind: value.kind, id: value.id, name: value.name, workspace: null };
  if (!record(workspace) || !text(workspace.id, secrets) || !nullableText(workspace.name, secrets)) throw invalidResponse();
  return { kind: value.kind, id: value.id, name: value.name, workspace: { id: workspace.id, name: workspace.name } };
}
function links(value: unknown, secrets: readonly string[]) {
  if (!record(value) || !link(value.spend, secrets) || !link(value.fallback, secrets)) throw invalidResponse();
  return { spend: value.spend, fallback: value.fallback };
}

function publicAlert(value: unknown, secrets: readonly string[]) {
  if (!record(value) || value.object !== 'spend_alert' || !text(value.id, secrets) || !time(value.createdAt, secrets) ||
    !time(value.observedAt, secrets) || typeof value.read !== 'boolean' || !finite(value.threshold) || !finites(value.crossed) ||
    !finite(value.percent) || typeof value.exhausted !== 'boolean') throw invalidResponse();
  return {
    id: value.id, createdAt: value.createdAt, observedAt: value.observedAt, read: value.read, threshold: value.threshold,
    crossed: value.crossed, percent: value.percent, exhausted: value.exhausted, spent: money(value.spent, secrets),
    period: period(value.period, secrets), budget: budget(value.budget, secrets),
    affected: affected(value.affected, secrets), links: links(value.links, secrets),
  };
}

async function read(parsed: ParsedCommand, env: Environment, path: string, query: Record<string, string | undefined>) {
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(Object.values(query), connection.token);
  const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => value === undefined ? [] : [[name, value]])).toString();
  const request = { method: 'GET', path: search ? `${path}?${search}` : path };
  return { value: await requestJson(connection, request.path, { method: 'GET' }), token: connection.token, request };
}

export async function alertsList(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const filter = parsed.values.get('filter'); const limit = parsed.values.get('limit');
  const { value, token, request } = await read(parsed, env, '/control/v1/alerts', {
    filter: typeof filter === 'string' ? filter : undefined, limit: typeof limit === 'number' ? String(limit) : undefined,
    workspaceId: optional(parsed, 'workspace-id', publicInput), cursor: optional(parsed, 'cursor', publicCursor),
  });
  if (!record(value) || value.object !== 'list' || !Array.isArray(value.data) ||
    (value.nextCursor !== undefined && !cursorText(value.nextCursor, [token]))) throw invalidResponse();
  const alerts = value.data.map((entry: unknown) => publicAlert(entry, [token]));
  const links = alerts.flatMap((alert) => [alert.links.spend, alert.links.fallback].filter((link): link is string => link !== null && namesAffectedKey(alert, link)));
  const masker = inboxMasker(request, value, token, invalidResponse, listMaskLimit, links, true);
  // Each alert keeps its own work budget, so a large valid page lists whole, while token body positions are
  // counted across the page: every alert and the cursor are counted first, then each alert is masked against all.
  for (const alert of alerts) masker.mask(alert);
  const nextCursor = masker.cursor(value.nextCursor);
  return { alerts: alerts.map((alert) => masker.mask(alert)), nextCursor };
}

export async function alertsUnreadCount(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const { value, token, request } = await read(parsed, env, '/control/v1/alerts/unread-count', { workspaceId: optional(parsed, 'workspace-id', publicInput) });
  if (!record(value) || value.object !== 'alert_unread_count' || !count(value.count) || typeof value.capped !== 'boolean') throw invalidResponse();
  return inboxMasker(request, value, token, invalidResponse).mask({ count: value.count, capped: value.capped });
}

export async function alertsMarkRead(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const ids = parsed.values.get('id');
  const workspaceId = optional(parsed, 'workspace-id', publicInput);
  const cursor = optional(parsed, 'cursor', publicCursor);
  let body: Record<string, unknown>;
  if (parsed.values.get('all') === true) body = { all: true, ...(workspaceId === undefined ? {} : { workspaceId }), ...(cursor === undefined ? {} : { cursor }) };
  else if (Array.isArray(ids) && ids.length > 0) body = { alertIds: ids.map(publicInput) };
  else throw usageError('Choose exactly one of: --id, --all.');
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: 'mark-alerts-read', ...body }) };
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(body, connection.token);
  const request = { method: 'POST', path: '/control/v1/alerts/read', body };
  const reply = await requestJson(connection, request.path, { method: 'POST', body });
  // The gateway sends nextCursor exactly when more is true.
  if (!record(reply) || reply.object !== 'alert_read' || !count(reply.marked) || typeof reply.more !== 'boolean' ||
    reply.more !== (reply.nextCursor !== undefined) ||
    (reply.nextCursor !== undefined && !cursorText(reply.nextCursor, [connection.token]))) throw writeResponseInvalid();
  const masker = inboxMasker(request, reply, connection.token, writeResponseInvalid);
  return { ...masker.mask({ marked: reply.marked, more: reply.more }),
    nextCursor: masker.cursor(reply.nextCursor), preview: null };
}
