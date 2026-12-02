import { readSecretStdin } from './auth.js';
import { commandName } from './command-name.js';
import { configuredHost, selectedProfile } from './connection.js';
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { bearerConnection, getJson, getJsonQuery, invalidResponse, requestJson } from './http.js';
import { assertPublicStrings, record, writeResponseInvalid } from './keys.js';
import { tooLongMarker } from './observability.js';
import { maskOutput } from './output-mask.js';
import type { MaskLimit } from './output-mask.js';
import type { ParsedCommand } from './parser.js';
import { readTokenFile } from './profiles.js';

type Data = Record<string, unknown>;
type Query = [string, string][];

const BUDGET_ID = /^bud_[0-9A-HJKMNP-TV-Z]{26}$/u;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/u;
const AMOUNT = /^-?(?:0|[1-9]\d*)(?:\.\d{1,9})?$/u;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
// The family the gateway authenticates as inference (`authenticateInferenceKey`
// matches only `ik`): an access token is exactly 87 characters.
const INFERENCE_KEY = new RegExp(`^tokedex_ik_${ULID}_[0-9A-Za-z]{49}$`, 'u');
const WINDOWS = ['day', 'week', 'month', 'total'] as const;
// The gateway's spend scope kinds (`SPEND_SCOPE_KINDS`, ports/src/spend-support.ts) and the org
// scope's one id (`ORG_SCOPE_ID`, gateway/src/auth/access-types.ts), which spendTarget resolves the org selector to.
const SCOPE_KINDS = ['key', 'member', 'user', 'workspace', 'org', 'model'] as const;
const ORG_SCOPE_ID = 'org_default';
const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'nonCachedInputTokens', 'cachedInputTokens', 'cacheCreationInputTokens', 'reasoningOutputTokens', 'totalTokens'] as const;

// ── Reply validation: every check throws INVALID_RESPONSE; writes rewrap it ──

function check<T>(ok: boolean, value: T): T {
  if (!ok) throw invalidResponse();
  return value;
}
const fields = (value: unknown): Data => check(record(value), value as Data);
const list = (value: unknown): unknown[] => check(Array.isArray(value), value as unknown[]);
const text = (value: unknown): string => check(typeof value === 'string' && value.length <= 4096, value as string);
const textOrNull = (value: unknown): string | null => (value === null ? null : text(value));
// A usage row or series is named by a caller's tag or project header, which the gateway does not limit, so a name too long
// to print is withheld on its own. Masking sees the full value in the raw reply; the marker is put back after masking.
const tooLong = Symbol('too long');
const callerName = (value: unknown): string | typeof tooLong => (typeof value === 'string' && value.length > 4096 ? tooLong : text(value));
/** An id or enum-like field the gateway always fills: never the empty string. */
const nonEmpty = (value: unknown): string => check(text(value).length > 0, value as string);
const bool = (value: unknown): boolean => check(typeof value === 'boolean', value as boolean);
const num = (value: unknown): number => check(typeof value === 'number' && Number.isFinite(value), value as number);
const count = (value: unknown): number => check(Number.isSafeInteger(value) && (value as number) >= 0, value as number);
const iso = (value: unknown): string => check(typeof value === 'string' && ISO.test(value) && Number.isFinite(Date.parse(value)), value as string);
const isoOrNull = (value: unknown): string | null => (value === null ? null : iso(value));
const oneOf = <T extends string>(value: unknown, values: readonly T[]): T => check(values.includes(value as T), value as T);
const decimal = (value: unknown, signed = false): string => check(typeof value === 'string' && AMOUNT.test(value) && (signed || !value.startsWith('-')), value as string);
const optional = <T>(value: Data, name: string, read: (raw: unknown) => T): Data => (value[name] === undefined ? {} : { [name]: read(value[name]) });

/** Money stays the gateway's decimal string, never a float; null where the reader is shown no amount. */
function money(value: unknown, signed = false) {
  if (value === null) return null;
  const v = fields(value);
  return check(v.currency === 'USD', { amount: decimal(v.amount, signed), currency: 'USD' as const });
}
function scope(value: unknown) {
  const v = fields(value);
  return { kind: oneOf(v.kind, SCOPE_KINDS), id: nonEmpty(v.id) };
}
const only = (v: Data, names: readonly string[]): void => { check(Object.keys(v).every((name) => names.includes(name)), null); };
/**
 * The gateway's stored target, which its budget view emits as is: exactly the
 * alternatives parseBudgetTarget/parseWithin accept (gateway/src/limits/entities.ts).
 */
function target(value: unknown) {
  const v = fields(value);
  const kind = oneOf(v.kind, ['org', 'key', 'workspace', 'user', 'model', 'each']);
  const within = () => {
    if (v.within === undefined) return {};
    const w = fields(v.within);
    only(w, ['kind', 'id']);
    return { within: { kind: oneOf(w.kind, ['workspace']), id: nonEmpty(w.id) } };
  };
  if (kind === 'org') { only(v, ['kind']); return { kind }; }
  if (kind === 'key' || kind === 'workspace') { only(v, ['kind', 'id']); return { kind, id: nonEmpty(v.id) }; }
  if (kind === 'each') { only(v, ['kind', 'member', 'within']); return { kind, member: oneOf(v.member, ['key']), ...within() }; }
  only(v, ['kind', 'id', 'within']);
  return { kind, id: nonEmpty(v.id), ...within() };
}
function budget(value: unknown): Data {
  const v = fields(value);
  check(v.object === 'budget' && typeof v.id === 'string' && BUDGET_ID.test(v.id), null);
  const progress = v.progress === undefined ? undefined : fields(v.progress);
  return { id: v.id, target: target(v.target), ...optional(v, 'inherited', bool), window: oneOf(v.window, WINDOWS), limit: money(v.limit),
    unknownPrice: oneOf(v.unknownPrice, ['block', 'allow']), onLimit: oneOf(v.onLimit, ['refuse', 'alert']), overridesDefaults: bool(v.overridesDefaults),
    alertThresholds: list(v.alertThresholds).map(num), note: textOrNull(v.note), counting: oneOf(v.counting, ['window', 'since_creation', 'member_lifetime']),
    countsFrom: isoOrNull(v.countsFrom), createdAt: isoOrNull(v.createdAt), updatedAt: isoOrNull(v.updatedAt),
    ...(progress === undefined ? {} : { progress: { spent: money(progress.spent), remaining: money(progress.remaining),
      percent: progress.percent === null ? null : num(progress.percent), state: oneOf(progress.state, ['ok', 'warning', 'exceeded']),
      windowStart: isoOrNull(progress.windowStart), resetsAt: isoOrNull(progress.resetsAt), asOf: isoOrNull(progress.asOf) } }) };
}
function ledger(value: unknown) {
  const v = fields(value);
  return { mode: nonEmpty(v.mode), state: nonEmpty(v.state), pending: count(v.pending), lastSyncAt: isoOrNull(v.lastSyncAt), rateLimits: nonEmpty(v.rateLimits) };
}

/** What the masker learns aliases from besides the projection: the whole raw reply and the request sent. */
interface MaskContext { readonly raw?: unknown; readonly request?: Data }

/**
 * Projection maps whose keys are reply data (directory ids, settlement token
 * names). Every other projection key is a CLI field name, a constant that
 * never carries reply data and is emitted as is.
 */
const replyKeyed = new WeakSet<object>();
function keyedByReply<T extends object>(map: T): T {
  replyKeyed.add(map);
  return map;
}

type MaskFailure = (limit?: MaskLimit) => CliError;
/**
 * A masker size limit is not a malformed reply, so it has its own code. A name
 * collision (two reply names that would display identically once masked) is a
 * property of the reply's content, not its size, so it stays INVALID_RESPONSE.
 */
function readFailure(limit?: MaskLimit, fix = 'Read a smaller result where this command can narrow it. No response details are displayed.'): CliError {
  if (limit === undefined) return invalidResponse();
  if (limit === 'name collision') return new CliError(7, 'INVALID_RESPONSE', 'The gateway reply has names that would display identically once masked, so nothing is shown.',
    'No response details are displayed.');
  return new CliError(7, 'OUTPUT_MASK_LIMIT', 'The gateway reply was too large to mask safely, so nothing is shown.', fix);
}
/** Usage rollups are unpaginated; only flags both usage commands accept are named. */
function usageFailure(limit?: MaskLimit): CliError {
  return readFailure(limit, 'Narrow the read: a shorter --since/--until window, a filter such as --workspace-id, or a coarser --group-by. No response details are displayed.');
}
function appliedFailure(limit?: MaskLimit): CliError {
  const error = writeResponseInvalid();
  return limit === undefined || limit === 'name collision' ? error
    : new CliError(error.exitCode, error.code, 'The gateway accepted the write, but its response was too large to mask safely, so nothing is shown.', error.fix);
}
/**
 * The full masker, called once over the raw reply, the request and every
 * distinct string leaf, number leaf and reply-supplied key of the projection
 * as one flat array (first-occurrence walk order). Only the masked array is
 * used: a secret learned anywhere (a secret-named raw field the projection
 * drops, a link, assignment or Bearer text in any field, a secret-named
 * request value) is masked wherever it appears bare in the output. An array
 * element has no property name, so projected public names are not masked by
 * name, but raw and request names do teach aliases, so a public id under a
 * key-named raw field (key_id, a keyId that is not a gateway key id, or a
 * directory outside its { name, state } contract) is masked where it is
 * echoed; a gateway key id under a keyId field teaches none, but one in a
 * request path's keyId query parameter does. Keys of `keyedByReply`
 * maps are masked and collision-checked like values; the CLI's own field
 * names are never masked, so stored text cannot rename or drop an output
 * field. A limit or any collision fails the whole reply closed.
 */
function masked(data: Data, secrets: readonly string[], failure: MaskFailure = readFailure, context: MaskContext = {}): Data {
  const leaves: (string | number)[] = [];
  const slots = new Map<string, number>();
  const slot = (value: string | number) => {
    const id = `${typeof value}:${value}`;
    if (!slots.has(id)) { slots.set(id, leaves.length); leaves.push(value); }
    return slots.get(id)!;
  };
  const collect = (node: unknown): void => {
    if (typeof node === 'string' || typeof node === 'number') slot(node);
    else if (Array.isArray(node)) node.forEach(collect);
    else if (record(node)) for (const [key, child] of Object.entries(node)) { if (replyKeyed.has(node)) slot(key); collect(child); }
  };
  collect(data);
  let limit: MaskLimit | undefined;
  const whole = maskOutput({ raw: context.raw ?? null, request: context.request ?? null, leaves }, secrets,
    { onLimit: (kind) => { limit ??= kind; }, ...(context.request === undefined ? {} : { requestRoot: context.request }) });
  if (limit !== undefined) throw failure(limit);
  const safe = record(whole) ? whole.leaves : undefined;
  if (!Array.isArray(safe) || safe.length !== leaves.length) throw failure();
  const shown = (value: string | number): unknown => safe[slot(value)];
  const rebuild = (node: unknown): unknown => {
    if (node === tooLong) return tooLongMarker;
    if (typeof node === 'string' || typeof node === 'number') return shown(node);
    if (Array.isArray(node)) return node.map(rebuild);
    if (!record(node)) return node;
    const result: Data = {};
    for (const [key, child] of Object.entries(node)) {
      const name = replyKeyed.has(node) ? shown(key) : key;
      if (typeof name !== 'string') throw failure();
      if (Object.hasOwn(result, name)) throw failure('name collision');
      Object.defineProperty(result, name, { value: rebuild(child), enumerable: true, writable: true, configurable: true });
    }
    return result;
  };
  const result = rebuild(data);
  if (!record(result)) throw failure();
  return result;
}
/** An accepted write's reply that cannot be read safely must not look safe to repeat. */
function applied(read: () => Data, secrets: readonly string[], context: MaskContext): Data {
  try { return masked(read(), secrets, appliedFailure, context); }
  catch (error) { throw error instanceof CliError && error.code === 'CHANGE_APPLIED_RESPONSE_INVALID' ? error : writeResponseInvalid(); }
}

// ── Local input grammar: refuse impossible requests before HTTP ─────────────

/**
 * Every user-supplied string the masker would alter is refused whole, not only
 * a value that starts with a token prefix: a credential, Bearer text, secret
 * assignment or link anywhere inside it never reaches a preview or a request.
 */
function assertPublic(value: unknown, token?: string): void {
  assertPublicStrings(value, token);
  const strings = (node: unknown): string[] => typeof node === 'string' ? [node]
    : Array.isArray(node) ? node.flatMap(strings) : record(node) ? Object.values(node).flatMap(strings) : [];
  const secrets = token === undefined ? [] : [token];
  if (strings(value).some((entry) => maskOutput(entry, secrets) !== entry)) throw usageError('A public input was refused because it could hide a credential.',
    'Notes, ids, filters and idempotency keys may not contain a tokedex_ token or Bearer text; a percent sign, bare or written %25 (which decodes to %), or an escape that is not valid UTF-8; name: value or name=value where the name contains token, secret, password, key, credential, authorization or cookie; a #, ? or & directly before such a name, or before reset or invite, with or without =; or #reset or #invite. Reword the value; it is not displayed.');
}
function publicText(value: unknown, token?: string, limit = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > limit || /[\x00-\x1f\x7f]/u.test(value)) throw usageError(
    'Invalid public filter, identifier or note.', `Use 1-${limit} characters without control characters; never a credential.`);
  assertPublic(value, token);
  return value;
}
function queryOf(parsed: ParsedCommand, names: readonly (readonly [string, string])[], token?: string): Query {
  return names.flatMap(([flag, param]): Query => {
    const value = parsed.values.get(flag);
    return value === undefined ? [] : [[param, publicText(String(value), token)]];
  });
}
function budgetIdOf(parsed: ParsedCommand): string {
  const id = parsed.values.get('id');
  if (typeof id !== 'string' || !BUDGET_ID.test(id)) throw usageError('Invalid budget id.', 'Use bud_ followed by a 26-character Crockford ULID.');
  return id;
}
function positive(parsed: ParsedCommand, name: string): void {
  const value = parsed.values.get(name);
  if (value !== undefined && (typeof value !== 'number' || value < 1)) throw usageError(`--${name} must be a positive integer.`);
}
function dryRun(parsed: ParsedCommand): boolean {
  return parsed.values.get('dry-run') === true;
}
/**
 * Requested values passed assertPublic already; the whole preview is still
 * masked, so no flag or environment value can escape. `request` is the context
 * the real write masks with, so the preview and the write always agree. The
 * envelope is keys.ts preview()'s, built here because that one masks its
 * request itself: spend masks once, below, so the public Idempotency-Key is
 * shown as given. Only public flag and environment metadata is resolved;
 * profile custody is never opened.
 */
function previewed(parsed: ParsedCommand, env: Environment, shown: Data, request?: Data): Data {
  const token = env.TOKEDEX_TOKEN;
  const requested = { ...shown, profile: selectedProfile(parsed, env).profile, origin: configuredHost(parsed, env)?.origin ?? null };
  assertPublicStrings(requested, token);
  const preview = { applied: false, authoritative: false, basis: 'unavailable', request: requested, diff: { before: null, after: null },
    limitations: ['Requested changes only; current state, permissions and gateway adjustments are unobserved.',
      'No gateway request, provider credential input or profile read, file creation or lock was performed.'] };
  return masked({ preview }, token === undefined ? [] : [token],
    () => usageError('The dry-run preview could not be shown safely.', 'Use non-secret request values, profile names and hosts.'),
    request === undefined ? {} : { request }).preview as Data;
}

function policy(parsed: ParsedCommand): Data {
  const thresholds = parsed.values.get('alert-threshold');
  const note = parsed.values.get('note');
  return {
    ...(parsed.values.has('unknown-price') ? { unknownPrice: parsed.values.get('unknown-price') } : {}),
    ...(parsed.values.has('on-limit') ? { onLimit: parsed.values.get('on-limit') } : {}),
    ...(Array.isArray(thresholds) ? { alertThresholds: thresholds.map(Number) } : {}),
    ...(note !== undefined ? { note: publicText(note, undefined, 4096) } : parsed.values.get('clear-note') === true ? { note: null } : {}),
  };
}

function createBody(parsed: ParsedCommand): Data {
  // Only key, user and model budgets are written here; org, workspace and per-key
  // default budgets are policy, which the gateway refuses on this route (409).
  const kind = parsed.values.get('target-kind') as string;
  const within = parsed.values.get('within-workspace');
  if (within !== undefined && kind === 'key') throw usageError('--within-workspace is accepted only for user and model targets.');
  const confined = within === undefined ? {} : { within: { kind: 'workspace', id: publicText(within) } };
  const target = { kind, id: publicText(parsed.values.get('target-id')), ...confined };
  return { target, window: parsed.values.get('window'), limit: parsed.values.get('limit'), ...policy(parsed) };
}

// ── Budgets ──────────────────────────────────────────────────────────────────

export async function budgetsList(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const connection = bearerConnection(parsed, env);
  const query = queryOf(parsed, [['target-kind', 'targetKind'], ['target-id', 'targetId'], ['window', 'window'], ['state', 'state'], ['workspace-id', 'workspaceId']], connection.token);
  const value = fields(await getJsonQuery(connection, '/control/v1/budgets', query));
  check(value.object === 'list', null);
  return masked({ budgets: list(value.data).map(budget), ledger: ledger(value.ledger) }, [connection.token], readFailure,
    { raw: value, request: Object.fromEntries(query) });
}

export async function budgetsView(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = budgetIdOf(parsed);
  const connection = bearerConnection(parsed, env);
  const value = await getJson(connection, `/control/v1/budgets/${id}`);
  const read = budget(value);
  return masked({ budget: check(read.id === id, read) }, [connection.token], readFailure, { raw: value });
}

export async function budgetsMembers(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = budgetIdOf(parsed);
  const connection = bearerConnection(parsed, env);
  const value = fields(await getJson(connection, `/control/v1/budgets/${id}/members`));
  check(value.object === 'list' && value.budgetId === id, null);
  return masked({ budgetId: id, window: oneOf(value.window, WINDOWS), windowStart: isoOrNull(value.windowStart), resetsAt: isoOrNull(value.resetsAt),
    members: list(value.data).map((entry) => {
      const v = fields(entry);
      return { scope: scope(v.scope), spent: money(v.spent), remaining: money(v.remaining), state: nonEmpty(v.state), calls: count(v.calls) };
    }) }, [connection.token], readFailure, { raw: value });
}

export async function budgetsCreate(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const body = createBody(parsed);
  assertPublic(body, env.TOKEDEX_TOKEN);
  if (dryRun(parsed)) return { budget: null, preview: previewed(parsed, env, { action: 'create-budget', ...body }, body) };
  const connection = bearerConnection(parsed, env);
  assertPublic(body, connection.token);
  const value = await requestJson(connection, '/control/v1/budgets', { method: 'POST', body });
  return { ...applied(() => ({ budget: budget(value) }), [connection.token], { raw: value, request: body }), preview: null };
}

export async function budgetsEdit(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = budgetIdOf(parsed);
  const body = { ...(parsed.values.has('limit') ? { limit: parsed.values.get('limit') } : {}), ...policy(parsed) };
  // Refused rather than sent as a gateway no-op, so a mistyped edit never looks applied.
  if (Object.keys(body).length === 0) throw usageError('Name at least one field to change.',
    'Use --limit, --unknown-price, --on-limit, --alert-threshold, --note or --clear-note; target and window cannot change.');
  assertPublic(body, env.TOKEDEX_TOKEN);
  if (dryRun(parsed)) return { budget: null, preview: previewed(parsed, env, { action: 'edit-budget', id, ...body }, body) };
  const connection = bearerConnection(parsed, env);
  assertPublic(body, connection.token);
  const value = await requestJson(connection, `/control/v1/budgets/${id}`, { method: 'PATCH', body });
  return { ...applied(() => {
    const updated = budget(value);
    return { budget: check(updated.id === id, updated) };
  }, [connection.token], { raw: value, request: body }), preview: null };
}

export async function budgetsRemove(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = budgetIdOf(parsed);
  if (dryRun(parsed)) return { removed: null, preview: previewed(parsed, env, { action: 'remove-budget', id }) };
  const connection = bearerConnection(parsed, env);
  const value = await requestJson(connection, `/control/v1/budgets/${id}`, { method: 'DELETE' });
  return { ...applied(() => {
    const v = fields(value);
    return { removed: check(v.object === 'budget' && v.id === id && v.deleted === true, { id, deleted: true }) };
  }, [connection.token], { raw: value }), preview: null };
}

export async function budgetsAdjust(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = budgetIdOf(parsed);
  const windowStart = parsed.values.get('window-start');
  const idempotencyKey = parsed.values.get('idempotency-key');
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey))) throw usageError(
    'Invalid Idempotency-Key.', 'Use 1-255 printable ASCII characters without spaces.');
  // The signed amount is the parsed string exactly as written.
  const body = { amount: parsed.values.get('amount'), reasonCode: parsed.values.get('reason-code'),
    ...(windowStart === undefined ? {} : { windowStart }) };
  assertPublic({ body, idempotencyKey }, env.TOKEDEX_TOKEN);
  // The Idempotency-Key is public, client-chosen de-duplication data, not a
  // credential: it is shown as given and kept out of the masking context, so no
  // alias is learned from it (a short key would otherwise rename outcome fields).
  if (dryRun(parsed)) return { adjustment: null, preview: previewed(parsed, env, { action: 'adjust-budget', id, ...body,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }) }, body) };
  const connection = bearerConnection(parsed, env);
  assertPublic({ body, idempotencyKey }, connection.token);
  const value = await requestJson(connection, `/control/v1/budgets/${id}/adjustments`, { method: 'POST', body,
    ...(typeof idempotencyKey === 'string' ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}) });
  // A reply that echoes the public key under a secret-named field would teach it
  // as an alias. Only string leaves exactly equal to the sent key are
  // neutralised in the masking context; names teach no alias, and every other
  // raw value, the body and the bearer still do. The projection reads `value`.
  const echoFree = (node: unknown): unknown => node === idempotencyKey ? null : Array.isArray(node) ? node.map(echoFree)
    : record(node) ? Object.fromEntries(Object.entries(node).map(([name, child]) => [name, echoFree(child)])) : node;
  return { ...applied(() => {
    const v = fields(value);
    check(v.object === 'budget_adjustment' && v.budgetId === id, null);
    return { adjustment: { id: nonEmpty(v.id), budgetId: id, scope: scope(v.scope), window: oneOf(v.window, WINDOWS),
      amount: money(v.amount, true), reasonCode: oneOf(v.reasonCode, ['correction', 'grant', 'refund']) } };
  }, [connection.token], { raw: idempotencyKey === undefined ? value : echoFree(value), request: body }), preview: null };
}

// ── Spend ────────────────────────────────────────────────────────────────────

/** The schema enforces exactly one selector; these are the scope pairings the gateway grammar fixes. */
function selector(parsed: ParsedCommand, token: string): Query {
  const kind = parsed.values.get('scope-kind');
  const id = parsed.values.get('scope-id');
  if (kind === 'org' && id !== undefined) throw usageError('The org scope takes no --scope-id.');
  if (kind !== undefined && kind !== 'org' && id === undefined) throw usageError('--scope-id is required for this --scope-kind.');
  return queryOf(parsed, [['key-id', 'keyId'], ['user-id', 'userId'], ['workspace-id', 'workspaceId'], ['scope-kind', 'scopeKind'],
    ['scope-id', 'scopeId'], ['request-id', 'requestId']], token);
}
/** The scope a subject or series selector names, as the gateway's spendTarget resolves it. */
function requestedScope(parsed: ParsedCommand): { kind: string; id: string } {
  for (const [flag, kind] of [['key-id', 'key'], ['user-id', 'user'], ['workspace-id', 'workspace']] as const) {
    const id = parsed.values.get(flag);
    if (typeof id === 'string') return { kind, id };
  }
  const kind = String(parsed.values.get('scope-kind'));
  return { kind, id: kind === 'org' ? ORG_SCOPE_ID : String(parsed.values.get('scope-id')) };
}

export async function spendSubject(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const connection = bearerConnection(parsed, env);
  const query = selector(parsed, connection.token);
  const value = fields(await getJsonQuery(connection, '/control/v1/spend/subject', query));
  check(value.object === 'subject_limits', null);
  const raw = fields(value.subject);
  const subject = { ...optional(raw, 'keyId', nonEmpty), ...optional(raw, 'userId', nonEmpty), ...optional(raw, 'workspaceId', nonEmpty), ...optional(raw, 'orgId', nonEmpty) };
  // The gateway names the asked scope as `<kind>Id`; a key's subject may also name its user and workspace.
  const asked = requestedScope(parsed);
  check(subject[`${asked.kind}Id`] === asked.id, null);
  const windows = fields(value.spend);
  const effective = value.effective === null ? null : fields(value.effective);
  // The subject lists only binding budgets. Alert-only ones targeting exactly this subject are counted from the
  // budgets list, which needs budgets.read; a budget within a workspace binds a member scope, and a key's chain is
  // not counted. Any failure of that read only omits the hint.
  const target = ['--target-kind', asked.kind, ...(asked.kind === 'org' ? [] : ['--target-id', asked.id])];
  let alertOnlyBudgets: Data | null = null;
  try {
    const listed = fields(await getJsonQuery(connection, '/control/v1/budgets', asked.kind === 'org' ? [['targetKind', 'org']] : [['targetKind', asked.kind], ['targetId', asked.id]]));
    const alerting = list(listed.data).filter((entry) => {
      const v = fields(entry);
      return v.onLimit === 'alert' && fields(v.target).within === undefined;
    }).length;
    if (alerting > 0) alertOnlyBudgets = { count: alerting, command: [commandName, 'budgets', 'list', ...target].join(' ') };
  } catch { /* The subject read stands without the hint. */ }
  return masked({
    subject,
    effective: effective === null ? null : { scope: scope(effective.scope), window: nonEmpty(effective.window), remaining: money(effective.remaining), resetsAt: isoOrNull(effective.resetsAt) },
    budgets: list(value.budgets).map((entry) => {
      const v = fields(entry);
      return { budgetId: nonEmpty(v.budgetId), scope: scope(v.scope), window: nonEmpty(v.window), appliesVia: nonEmpty(v.appliesVia), limit: money(v.limit),
        spent: money(v.spent), remaining: money(v.remaining), resetsAt: isoOrNull(v.resetsAt), exceeded: bool(v.exceeded), constraining: bool(v.constraining) };
    }),
    rateLimits: list(value.rateLimits).map((entry) => {
      const v = fields(entry);
      return { scope: scope(v.scope), perMinute: num(v.perMinute), burst: num(v.burst), enforcement: nonEmpty(v.enforcement) };
    }),
    spend: Object.fromEntries(WINDOWS.map((window) => [window, money(windows[window])])),
    ledger: ledger(value.ledger),
    alertOnlyBudgets,
  }, [connection.token], readFailure, { raw: value, request: Object.fromEntries(query) });
}

export async function spendSeries(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const connection = bearerConnection(parsed, env);
  const query = [...selector(parsed, connection.token), ...queryOf(parsed, [['window', 'window'], ['from', 'from'], ['to', 'to']], connection.token)];
  const value = fields(await getJsonQuery(connection, '/control/v1/spend/series', query));
  check(value.object === 'series', null);
  const asked = requestedScope(parsed);
  const replied = scope(value.scope);
  check(replied.kind === asked.kind && replied.id === asked.id, null);
  return masked({ scope: replied, window: oneOf(value.window, ['day', 'week', 'month']), points: list(value.points).map((entry) => {
    const v = fields(entry);
    return { windowStart: iso(v.windowStart), spent: money(v.spent), calls: count(v.calls), unpricedCalls: count(v.unpricedCalls),
      estimatedCalls: count(v.estimatedCalls), inputTokens: count(v.inputTokens), outputTokens: count(v.outputTokens) };
  }) }, [connection.token], readFailure, { raw: value, request: Object.fromEntries(query) });
}

export async function spendSettlements(parsed: ParsedCommand, env: Environment): Promise<Data> {
  positive(parsed, 'limit');
  const connection = bearerConnection(parsed, env);
  const query = [...selector(parsed, connection.token), ...queryOf(parsed, [['limit', 'limit'], ['since', 'since']], connection.token)];
  const value = fields(await getJsonQuery(connection, '/control/v1/spend/settlements', query));
  check(value.object === 'list', null);
  return masked({ settlements: list(value.data).map((entry) => {
    const v = fields(entry);
    return { id: nonEmpty(v.id), kind: oneOf(v.kind, ['attempt', 'adjustment']), requestId: textOrNull(v.requestId), admittedAt: isoOrNull(v.admittedAt),
      settledAt: isoOrNull(v.settledAt), cost: money(v.cost), pricing: nonEmpty(v.pricing), provider: textOrNull(v.provider), model: textOrNull(v.model),
      deploymentId: textOrNull(v.deploymentId), priceSource: textOrNull(v.priceSource), priceVersion: textOrNull(v.priceVersion),
      usage: v.usage === null ? null : keyedByReply(Object.fromEntries(Object.entries(fields(v.usage)).map(([name, tokens]) => [name, count(tokens)]))) };
  }) }, [connection.token], readFailure, { raw: value, request: Object.fromEntries(query) });
}

// ── Usage ────────────────────────────────────────────────────────────────────

const USAGE_FILTERS = [['status', 'status'], ['provider', 'provider'], ['model', 'model'], ['agent', 'agent'], ['project', 'project'], ['tag', 'tag'],
  ['search', 'search'], ['key-id', 'keyId'], ['user-id', 'userId'], ['workspace-id', 'workspaceId'], ['request-id', 'requestId'], ['sessions', 'sessions']] as const;

const ATTRIBUTION_FLAGS = ['key-id', 'user-id', 'workspace-id', 'request-id', 'sessions'] as const;

function tokens(v: Data): Data {
  return { ...Object.fromEntries(TOKEN_FIELDS.map((name) => [name, count(v[name])])), ...optional(v, 'costUsd', num) };
}
function coverage(value: unknown) {
  const v = fields(value);
  return { calls: count(v.calls), usageReported: count(v.usageReported), costReported: count(v.costReported), errored: count(v.errored) };
}
function usageRow(value: unknown, named: boolean): Data {
  const v = fields(value);
  return { ...(named ? { name: callerName(v.name) } : {}), calls: count(v.calls), ...tokens(v), ...optional(v, 'unpricedCalls', count), ...optional(v, 'coverage', coverage) };
}
function point(value: unknown, bucketed: boolean): Data {
  const v = fields(value);
  return { ...coverage(v), rejected: count(v.rejected), ...tokens(v), ...(bucketed ? { bucket: iso(v.bucket) } : {}) };
}
/** Present only with user management on; reported as null when the gateway omits them. */
function attribution(v: Data): Data {
  const directory = v.directory === undefined ? null : fields(v.directory);
  const names = (value: unknown) => keyedByReply(Object.fromEntries(Object.entries(fields(value)).map(([id, entry]) => {
    const ref = fields(entry);
    return [id, { name: textOrNull(ref.name), state: text(ref.state) }];
  })));
  return { money: v.money === undefined ? null : oneOf(v.money, ['raw', 'hidden']),
    directory: directory === null ? null : { keys: names(directory.keys), users: names(directory.users), workspaces: names(directory.workspaces) } };
}

export async function usageReport(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const connection = bearerConnection(parsed, env);
  // format is never sent, so the gateway always answers JSON, not CSV.
  const query = queryOf(parsed, [['group-by', 'groupBy'], ['since', 'since'], ['until', 'until'], ...USAGE_FILTERS], connection.token);
  const value = fields(await getJsonQuery(connection, '/observability/v1/usage', query));
  check(value.object === 'list', null);
  // Without user management the gateway serves the legacy reply (no money mode)
  // and does not read these filters, so its totals are install-wide.
  if (value.money === undefined && ATTRIBUTION_FLAGS.some((name) => parsed.values.has(name))) throw new CliError(7, 'FILTER_UNSUPPORTED',
    'The gateway ignored the attribution filters, so no filtered totals are shown.',
    'Key, user, workspace, request and sessions filters need user management on at the gateway. Drop them for install-wide totals.');
  // The rollup is unpaginated: both gateway implementations reply next null, hasMore false
  // (observability/read-api/router.ts), and the CLI has no cursor to follow.
  const page = fields(value.page);
  check(page.next === null && page.hasMore === false, null);
  const window = fields(value.window);
  return masked({ rows: list(value.data).map((row) => usageRow(row, true)),
    page: { next: null, hasMore: false, limit: count(page.limit) }, groupBy: text(value.groupBy),
    summary: usageRow(value.summary, false), window: { since: isoOrNull(window.since), until: isoOrNull(window.until) }, ...attribution(value) },
  [connection.token], usageFailure, { raw: value, request: Object.fromEntries(query) });
}

export async function usageSeries(parsed: ParsedCommand, env: Environment): Promise<Data> {
  positive(parsed, 'top');
  const connection = bearerConnection(parsed, env);
  const query = queryOf(parsed, [['interval', 'interval'], ['since', 'since'], ['until', 'until'], ['group-by', 'groupBy'], ['rank-by', 'rankBy'],
    ['top', 'top'], ...USAGE_FILTERS], connection.token);
  const value = fields(await getJsonQuery(connection, '/observability/v1/usage/series', query));
  check(value.object === 'usage_series', null);
  const window = fields(value.window);
  return masked({ interval: oneOf(value.interval, ['minute', 'hour', 'day']), window: { since: iso(window.since), until: iso(window.until) },
    buckets: list(value.buckets).map(iso), groupBy: textOrNull(value.groupBy), rankBy: text(value.rankBy), top: count(value.top),
    series: list(value.series).map((entry) => {
      const v = fields(entry);
      return { name: callerName(v.name), totals: point(v.totals, false), points: list(v.points).map((cell) => point(cell, true)) };
    }), summary: point(value.summary, false), ...attribution(value) }, [connection.token], usageFailure, { raw: value, request: Object.fromEntries(query) });
}

// ── The calling inference key's self view ────────────────────────────────────

export async function limits(parsed: ParsedCommand, env: Environment): Promise<Data> {
  // Only --host or TOKEDEX_HOST: no profile is selected, opened or read.
  const host = configuredHost(parsed, env);
  if (!host) throw usageError('limits requires an explicitly configured host.',
    'Set --host or TOKEDEX_HOST. Saved profile origins and bearers, and TOKEDEX_TOKEN, are never used for an inference-key read.');
  const file = parsed.values.get('key-file');
  const key = (typeof file === 'string' ? readTokenFile(file) : await readSecretStdin()).replace(/\r?\n$/u, '');
  if (key.length > 512 || !INFERENCE_KEY.test(key)) throw new CliError(3, 'INFERENCE_KEY_REQUIRED', 'An inference key is required.',
    'Supply one tokedex_ik_ inference key with at most one final newline. Management, master and admin bearers and session, invite or reset secrets are refused before any request.');
  let reply: unknown;
  try { reply = await getJson({ token: key, source: { origin: host.origin } }, '/v1/limits'); }
  catch (error: unknown) {
    if (error instanceof CliError && error.code === 'AUTHENTICATION_FAILED') throw new CliError(3, 'AUTHENTICATION_FAILED',
      'The gateway refused the supplied inference key.', 'Check the key and supply a valid inference key; admin login does not apply, and no other credential was tried.');
    throw error;
  }
  const value = fields(reply);
  check(value.object === 'limits', null);
  const amount = (raw: unknown) => decimal(raw);
  return masked({ keyId: nonEmpty(value.key_id), budgets: list(value.budgets).map((entry) => {
    const v = fields(entry);
    // A model's budget names its public model id after the scope, in the gateway's order.
    return { scope: nonEmpty(v.scope), ...optional(v, 'model', nonEmpty), window: nonEmpty(v.window), applies_via: nonEmpty(v.applies_via), resets_at: isoOrNull(v.resets_at), exhausted: bool(v.exhausted),
      ...optional(v, 'limit_usd', amount), ...optional(v, 'spent_usd', amount), ...optional(v, 'remaining_usd', amount) };
  }), rateLimits: list(value.rate_limits).map((entry) => {
    const v = fields(entry);
    return { scope: nonEmpty(v.scope), requests_per_minute: num(v.requests_per_minute), remaining: num(v.remaining), reset_ms: num(v.reset_ms) };
  }) }, [key], readFailure, { raw: value });
}
