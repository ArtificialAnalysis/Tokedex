// Traces, calls and control events: one gateway request per command, a
// validated projection under CLI-owned names, and one masking pass per reply
// or stream frame over the whole raw reply. These routes are outside the
// gateway's HttpRoute types, so their replies are checked here.
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { bearerConnection, invalidResponse, requestJson, requestStream, streamClosed } from './http.js';
import type { ByteStream } from './http.js';
import { assertPublicStrings, credentialTokenPrefixes, record, text } from './keys.js';
import { maskedOutput, preflightRequest } from './masked-output.js';
import type { MaskContext } from './masked-output.js';
import type { ParsedCommand } from './parser.js';

type Data = Record<string, unknown>;
type Request = { method: string; path: string };

const cursorPattern = /^[A-Za-z0-9_-]{1,2048}$/u;
const vocabulary = /^[a-z][a-z0-9_.]{0,127}$/u;
const resourceId = /^[\x21-\x7e]{1,512}$/u;
const frameLimit = 1024 * 1024;

/** Every field of the gateway's control-event data variants that the CLI prints; anything else is withheld. */
export const controlEventDataFields = [
  'action', 'outcome', 'changedFields', 'reasonCode', 'priorEventId', 'resolution', 'observedDurableRevision',
  'routeTemplate', 'count', 'firstAt', 'lastAt', 'method', 'providerId', 'resourceType', 'policyId', 'policyVersion',
  'approverRole', 'decision', 'actorId', 'stage', 'durationMs', 'revision', 'build', 'mode', 'generation',
  'fromSequence', 'toSequence', 'byteCount', 'droppedCount', 'truncatedBytes', 'incompleteIntents', 'exporterId',
  'origin', 'queueDepth', 'lagSeconds', 'projectionId', 'projectionVersion', 'checksum',
  'stagedId', 'operation', 'workspaceIds', 'editCount', 'keyId', 'staged',
] as const;
const tokenFields = ['inputTokens', 'outputTokens', 'nonCachedInputTokens', 'cachedInputTokens', 'cacheCreationInputTokens',
  'reasoningOutputTokens', 'totalTokens'] as const;

// --- input -------------------------------------------------------------------

function credentialLooking(value: string): boolean {
  return credentialTokenPrefixes.some((prefix) => value.includes(prefix));
}
function refuseCredential(): CliError {
  return usageError('Public request fields must not contain credentials.', 'Use non-secret names, ids and metadata, never a gateway token.');
}
function filter(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512 || /[\x00-\x1f\x7f]/u.test(value)) throw usageError(
    'Invalid filter value.', 'Use at most 512 characters without control characters.');
  if (credentialLooking(value)) throw refuseCredential();
  return value;
}
function vocabularyFilter(value: unknown): string {
  if (typeof value !== 'string' || !vocabulary.test(value)) throw usageError('Invalid vocabulary filter.',
    'Use the gateway\'s lowercase name: a letter, then up to 127 lowercase letters, digits, dots or underscores.');
  if (credentialLooking(value)) throw refuseCredential();
  return value;
}
function cursorInput(value: unknown): string {
  if (typeof value !== 'string' || !cursorPattern.test(value)) throw usageError('Invalid cursor.', 'Pass back a cursor exactly as a previous reply returned it.');
  if (credentialLooking(value)) throw refuseCredential();
  return value;
}
function idInput(value: unknown): string {
  if (typeof value !== 'string' || !resourceId.test(value)) throw usageError('Invalid id.',
    'Use 1 to 512 printable ASCII characters without whitespace, as the gateway reported the id.');
  if (credentialLooking(value)) throw refuseCredential();
  return value;
}
function positive(parsed: ParsedCommand, name: string, max: number): number | undefined {
  const value = parsed.values.get(name);
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) throw usageError(
    `Invalid value for ${name}.`, `Use an integer from 1 to ${max}.`);
  return value;
}

type Query = Record<string, string | undefined>;
function pick(parsed: ParsedCommand, names: Readonly<Record<string, string>>, check: (value: unknown) => string): Query {
  return Object.fromEntries(Object.entries(names).map(([flag, query]) => {
    const value = parsed.values.get(flag);
    return [query, value === undefined ? undefined : check(value)];
  }));
}
const traceFilterNames = { since: 'since', until: 'until', status: 'status', provider: 'provider', model: 'model', agent: 'agent',
  project: 'project', tag: 'tag', search: 'search', 'key-id': 'keyId', 'user-id': 'userId', 'workspace-id': 'workspaceId', 'request-id': 'requestId' };
function paging(parsed: ParsedCommand): Query {
  const limit = positive(parsed, 'limit', Number.MAX_SAFE_INTEGER);
  const cursor = parsed.values.get('cursor');
  return { limit: limit === undefined ? undefined : String(limit), cursor: cursor === undefined ? undefined : cursorInput(cursor) };
}

/** Resolve the connection, refuse request strings echoing the bearer, and preflight the request mask. */
function prepare(parsed: ParsedCommand, env: Environment, route: string, query: Query, inputs: readonly string[] = []) {
  const connection = bearerConnection(parsed, env);
  assertPublicStrings([...inputs, ...Object.values(query).filter((value) => value !== undefined)], connection.token);
  const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => value === undefined ? [] : [[name, value]])).toString();
  const request: Request = { method: 'GET', path: search ? `${route}?${search}` : route };
  preflightRequest(request, [connection.token]);
  return { connection, request, token: connection.token };
}

// --- reply validation (fails closed) ----------------------------------------

function fail(): never { throw invalidResponse(); }
const obj = (value: unknown): Data => record(value) ? value : fail();
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : fail();
// Any client can send a value of any length, so one too long to print is withheld on its own, never the whole reply;
// likewise a client-chosen id carrying a control character. Masking sees the full value in the raw reply; the marker
// is a CLI constant put back after masking.
const tooLong = Symbol('too long');
const controlCharacter = Symbol('control character');
export const tooLongMarker = '[withheld: too long]';
export const controlCharacterMarker = '[withheld: control character]';
const markers = new Map<unknown, string>([[tooLong, tooLongMarker], [controlCharacter, controlCharacterMarker]]);
type Text = string | typeof tooLong | typeof controlCharacter;
const maxText = 4096;
const str = (value: unknown): Text => typeof value === 'string' ? value.length > maxText ? tooLong : value : fail();
const nstr = (value: unknown): Text | null => value === null ? null : str(value);
const ostr = (value: unknown): Text | null => value === undefined ? null : nstr(value);
const strs = (value: unknown): Text[] => list(value).map(str);
const ident = (value: unknown): Text => typeof value === 'string' && value.length > maxText ? tooLong : text(value, []) ? value : fail();
const nident = (value: unknown): Text | null => value === null ? null : ident(value);
const oident = (value: unknown): Text | null => value === undefined ? null : ident(value);
// Trace, trajectory and request ids come from client headers or OTLP ingest, and a header value may carry a TAB.
const clientId = (value: unknown): Text =>
  typeof value === 'string' && value.length <= maxText && /[\x00-\x1f\x7f]/u.test(value) ? controlCharacter : ident(value);
const nclientId = (value: unknown): Text | null => value === null ? null : clientId(value);
const requestedModelText = (value: unknown): string => typeof value === 'string'
  ? Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')).slice(0, 128).join('') : fail();
const term = (value: unknown): string => typeof value === 'string' && vocabulary.test(value) ? value : fail();
const num = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : fail();
const nnum = (value: unknown): number | null => value === null ? null : num(value);
const count = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fail();
const ocount = (value: unknown): number | null => value === undefined ? null : count(value);
const bool = (value: unknown): boolean => typeof value === 'boolean' ? value : fail();
const nbool = (value: unknown): boolean | null => value === null ? null : bool(value);
// A cursor embeds the last row's id, so a long client id makes it too long to pass back; only that cursor is withheld.
const cursor = (value: unknown): Text | null => value === null ? null : typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value) ? fail()
  : cursorPattern.test(value) ? value : tooLong;

type Money = 'raw' | 'hidden' | null;
function moneyMode(value: unknown): Money {
  return value === undefined ? null : value === 'raw' || value === 'hidden' ? value : fail();
}
/** Absent only when the gateway hides amounts from this reader. */
function cost(value: unknown, money: Money): number | null {
  return value === undefined && money === 'hidden' ? null : num(value);
}
function tokens(value: Data) {
  return Object.fromEntries(tokenFields.map((name) => [name, num(value[name])])) as Record<(typeof tokenFields)[number], number>;
}

function traceSummary(value: unknown, money: Money) {
  const v = obj(value);
  return {
    id: clientId(v.id), traceId: nclientId(v.traceId), title: str(v.title), status: str(v.status), agentName: nstr(v.agentName),
    projectId: ostr(v.projectId), projectName: ostr(v.projectName), endpoint: nstr(v.endpoint), providers: strs(v.providers),
    keyLabel: nstr(v.keyLabel), tags: strs(v.tags), startedAt: ident(v.startedAt), endedAt: nident(v.endedAt),
    responseTimeMs: nnum(v.responseTimeMs), callCount: count(v.callCount), toolCalls: count(v.toolCalls), errors: count(v.errors),
    sessionSource: ostr(v.sessionSource), clientTrajectoryId: ostr(v.clientTrajectoryId), ...tokens(v), costUsd: cost(v.costUsd, money),
  };
}
function structuredError(value: unknown) {
  if (value === null) return null;
  const v = obj(value);
  const status = v.httpStatus === null ? null : count(v.httpStatus);
  return { httpStatus: status, code: nstr(v.code), type: nstr(v.type), retryable: nbool(v.retryable) };
}
function reportedUsage(value: unknown, money: Money) {
  if (value === undefined) return null;
  const v = obj(value);
  return {
    inputTokens: nnum(v.inputTokens), outputTokens: nnum(v.outputTokens), totalTokens: nnum(v.totalTokens),
    cachedInputTokens: nnum(v.cachedInputTokens), cacheCreationInputTokens: nnum(v.cacheCreationInputTokens),
    reasoningOutputTokens: nnum(v.reasoningOutputTokens), costUsd: v.costUsd === undefined && money === 'hidden' ? null : nnum(v.costUsd),
  };
}
function requestSummary(value: unknown) {
  if (value === null) return null;
  const v = obj(value);
  return { messageCount: count(v.messageCount), hasTools: bool(v.hasTools), hasImages: bool(v.hasImages),
    hasReasoning: bool(v.hasReasoning), toolCount: count(v.toolCount) };
}
// Captured text (request, response, error.message) is never projected.
function span(value: unknown, money: Money) {
  const v = obj(value);
  return {
    id: clientId(v.id), trajectoryId: clientId(v.trajectoryId), kind: v.kind === undefined ? null : term(v.kind),
    provider: nstr(v.provider), model: nstr(v.model), agentName: nstr(v.agentName), endpoint: str(v.endpoint), status: str(v.status),
    ...(v.requestedModel === undefined ? {} : { requestedModel: requestedModelText(v.requestedModel) }),
    keyLabel: nstr(v.keyLabel), startedAt: ident(v.startedAt), endedAt: nident(v.endedAt), durationMs: nnum(v.durationMs),
    finishReason: nstr(v.finishReason), tags: strs(v.tags), ...tokens(v), costUsd: cost(v.costUsd, money),
    reportedUsage: reportedUsage(v.reportedUsage, money), requestSummary: requestSummary(v.requestSummary),
    error: structuredError(v.error), toolCallNames: v.toolCallNames === undefined ? null : strs(v.toolCallNames),
  };
}
// Event data is captured text and is never projected.
function traceEvent(value: unknown) {
  const v = obj(value);
  return { id: count(v.id), requestId: clientId(v.requestId), at: ident(v.at), stage: str(v.stage), provider: str(v.provider), model: str(v.model) };
}
function carriesText(detail: Data): boolean {
  return list(detail.calls).some((call) => {
    const v = obj(call);
    return Object.hasOwn(v, 'request') || Object.hasOwn(v, 'response') || (record(v.error) && Object.hasOwn(v.error, 'message'));
  }) || list(detail.events).some((event) => Object.hasOwn(obj(event), 'data'));
}

function call(value: unknown, money: Money) {
  const v = obj(value);
  return {
    id: clientId(v.id), kind: term(v.kind), status: str(v.status), error: structuredError(v.error), trajectoryId: clientId(v.trajectoryId),
    startedAt: ident(v.startedAt), endedAt: nident(v.endedAt), durationMs: nnum(v.durationMs), endpoint: str(v.endpoint),
    provider: nstr(v.provider), model: nstr(v.model), finishReason: nstr(v.finishReason), tags: strs(v.tags),
    ...(v.requestedModel === undefined ? {} : { requestedModel: requestedModelText(v.requestedModel) }),
    keyId: nident(v.keyId), userId: nident(v.userId), workspaceId: nident(v.workspaceId),
    principalKind: v.principalKind === null ? null : term(v.principalKind), ...tokens(v), costUsd: cost(v.costUsd, money),
    usageReported: bool(v.usageReported), costReported: bool(v.costReported),
  };
}
// Reply keys are ids, so they become values, never output names.
function directory(value: unknown) {
  const v = obj(value);
  const entries = (refs: unknown) => Object.entries(obj(refs)).map(([id, ref]) => {
    const r = obj(ref);
    return { id: ident(id), name: nstr(r.name), state: term(r.state) };
  });
  return { keys: entries(v.keys), users: entries(v.users), workspaces: entries(v.workspaces) };
}

function dataValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return num(value);
  return Array.isArray(value) ? strs(value) : str(value);
}
function stagedBudget(value: unknown) {
  const v = obj(value);
  return { window: term(v.window), limitNanoUsd: count(v.limitNanoUsd) };
}
/** The staged change an approved batch applied: its id, the token that staged it, and every binding edit. */
function stagedChange(value: unknown) {
  const v = obj(value);
  return {
    id: ident(v.id), by: { keyId: ident(obj(v.by).keyId) }, workspaceIds: list(v.workspaceIds).map(ident),
    edits: list(v.edits).map((entry) => {
      const edit = obj(entry);
      const before = edit.before === undefined ? null : obj(edit.before);
      return {
        workspaceId: ident(edit.workspaceId), change: term(edit.change), providerId: ident(edit.providerId), group: str(edit.group), role: term(edit.role),
        budget: edit.budget === undefined ? null : stagedBudget(edit.budget),
        before: before === null ? null : { role: term(before.role), budget: before.budget === undefined ? null : stagedBudget(before.budget) },
      };
    }),
  };
}
/** The event under CLI names, with `data` as values only; its constant field names are added after masking. */
function controlEvent(value: unknown) {
  const v = obj(value);
  const node = obj(v.node); const scope = obj(v.scope); const actor = obj(v.actor); const correlation = obj(v.correlation);
  const data = obj(v.data);
  const fields = controlEventDataFields.filter((name) => Object.hasOwn(data, name));
  const resource = v.resource === undefined ? null : obj(v.resource);
  const revisions = v.revisions === undefined ? null : obj(v.revisions);
  return {
    fields,
    event: {
      schemaVersion: count(v.schemaVersion), eventType: term(v.eventType), eventVersion: count(v.eventVersion), eventId: ident(v.eventId),
      journalId: ident(v.journalId), sequence: count(v.sequence), occurredAt: ident(v.occurredAt), recordedAt: ident(v.recordedAt),
      category: term(v.category), severity: term(v.severity), source: term(v.source),
      node: { nodeId: ident(node.nodeId), replicaId: ident(node.replicaId), cellId: nident(node.cellId), region: nident(node.region) },
      scope: { tenantId: nident(scope.tenantId), workspaceId: nident(scope.workspaceId) },
      actor: { kind: term(actor.kind), id: nident(actor.id), authMethod: term(actor.authMethod) },
      correlation: { operationId: ident(correlation.operationId), requestId: oident(correlation.requestId),
        correlationId: oident(correlation.correlationId), causationEventId: oident(correlation.causationEventId) },
      resource: resource === null ? null : { type: term(resource.type), id: ident(resource.id) },
      revisions: revisions === null ? null : { before: oident(revisions.before), candidate: oident(revisions.candidate),
        active: oident(revisions.active), durable: oident(revisions.durable) },
      data: fields.map((name) => name === 'staged' ? stagedChange(data[name]) : dataValue(data[name])),
    },
  };
}
type ProjectedEvent = ReturnType<typeof controlEvent>;
function named({ fields, event }: ProjectedEvent, masked: ProjectedEvent['event']) {
  return { ...masked, data: fields.map((field, index) => ({ field, value: masked.data[index] })) };
}

// --- masking -------------------------------------------------------------------

function leaves(node: unknown, into: unknown[] = []): unknown[] {
  if (Array.isArray(node)) for (const child of node) leaves(child, into);
  else if (record(node)) for (const child of Object.values(node)) leaves(child, into);
  else into.push(node);
  return into;
}
/**
 * Mask a projection's values, never its names: the masker sees a flat list of
 * leaves, and the CLI-named structure is rebuilt from the masked leaves.
 */
function masked<T>(request: Request, response: unknown, projection: T, token: string, failure?: () => CliError, exposure?: MaskContext<unknown>['exposure']): T {
  const projected = leaves(projection);
  // The request path is the CLI's own, so a gateway key id from --key-id in it is public.
  const values = maskedOutput({ request, response, output: projected.map((leaf) => markers.has(leaf) ? null : leaf),
    publicLinks: { 'observability-request': [request.path] }, ...exposure === undefined ? {} : { exposure } }, [token], failure);
  let index = 0;
  const value = () => { const at = index++; return markers.get(projected[at]) ?? values[at]; };
  const rebuild = (node: unknown): unknown => Array.isArray(node) ? node.map(rebuild)
    : record(node) ? Object.fromEntries(Object.entries(node).map(([name, child]) => [name, rebuild(child)])) : value();
  return rebuild(projection) as T;
}
// A masked cursor cannot be passed back. A withheld one prints its marker, which --cursor refuses.
function unchanged<T>(maskedValue: T, raw: T): T {
  if (markers.has(raw)) return maskedValue;
  if (maskedValue !== raw) throw invalidResponse();
  return maskedValue;
}
function pageMaskLimit(): CliError {
  return new CliError(7, 'OUTPUT_MASK_LIMIT', 'The response could not be masked within the fixed output-mask limits; no values are displayed.',
    'Retry with a smaller --limit, or inspect gateway state another way. Masking cannot be disabled and no automatic retry was made.');
}

// --- commands --------------------------------------------------------------------

export async function tracesList(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const sessions = parsed.values.get('sessions');
  const query = { ...pick(parsed, traceFilterNames, filter), sessions: typeof sessions === 'string' ? sessions : undefined, ...paging(parsed) };
  const { connection, request, token } = prepare(parsed, env, '/observability/v1/traces', query);
  const reply = obj(await requestJson(connection, request.path, { method: 'GET' }));
  const page = obj(reply.page); const summary = obj(reply.summary);
  if (reply.object !== 'list') fail();
  const money = moneyMode(reply.money);
  const projection = {
    traces: list(reply.data).map((trace) => traceSummary(trace, money)),
    summary: { trajectories: count(summary.trajectories), errorTrajectories: count(summary.errorTrajectories), spans: count(summary.spans),
      unpricedCalls: ocount(summary.unpricedCalls), ...tokens(summary), costUsd: cost(summary.costUsd, money) },
    nextCursor: cursor(page.next),
  };
  const hasMore = bool(page.hasMore);
  const result = masked(request, reply, projection, token, pageMaskLimit);
  return { traces: result.traces, summary: result.summary, money, hasMore, nextCursor: unchanged(result.nextCursor, projection.nextCursor) };
}

export async function tracesShow(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = idInput(parsed.values.get('id'));
  const { connection, request, token } = prepare(parsed, env, `/observability/v1/traces/${encodeURIComponent(id)}`, {}, [id]);
  const reply = obj(await requestJson(connection, request.path, { method: 'GET' }));
  const money = moneyMode(reply.money);
  const projection = { ...traceSummary(reply, money), captureText: bool(reply.captureText),
    calls: list(reply.calls).map((entry) => span(entry, money)), events: list(reply.events).map(traceEvent) };
  return { trace: masked(request, reply, projection, token), textWithheld: carriesText(reply) };
}

export async function callsList(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const kind = parsed.values.get('kind');
  const query = { kind: typeof kind === 'string' ? kind : undefined, ...pick(parsed, traceFilterNames, filter), ...paging(parsed) };
  const { connection, request, token } = prepare(parsed, env, '/observability/v1/calls', query);
  const reply = obj(await requestJson(connection, request.path, { method: 'GET' }));
  const page = obj(reply.page); const summary = obj(reply.summary); const coverage = obj(summary.coverage);
  if (reply.object !== 'list') fail();
  const money = moneyMode(reply.money);
  const projection = {
    calls: list(reply.data).map((entry) => call(entry, money)),
    summary: { calls: count(summary.calls), coverage: { calls: count(coverage.calls), usageReported: count(coverage.usageReported),
      costReported: count(coverage.costReported), errored: count(coverage.errored) }, ...tokens(summary),
    costUsd: cost(summary.costUsd, money), refused: ocount(summary.refused) },
    directory: directory(reply.directory),
    nextCursor: cursor(page.next),
  };
  const hasMore = bool(page.hasMore);
  const result = masked(request, reply, projection, token, pageMaskLimit);
  return { calls: result.calls, summary: result.summary, money, directory: result.directory, hasMore,
    nextCursor: unchanged(result.nextCursor, projection.nextCursor) };
}

export async function eventsList(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const query = {
    ...pick(parsed, { since: 'since', until: 'until', category: 'category', outcome: 'outcome', 'resource-id': 'resourceId',
      'operation-id': 'operationId', 'workspace-id': 'workspaceId' }, filter),
    ...pick(parsed, { 'event-type': 'eventType', action: 'action', 'resource-type': 'resourceType' }, vocabularyFilter),
    ...paging(parsed),
  };
  const { connection, request, token } = prepare(parsed, env, '/control/v1/events', query);
  const reply = obj(await requestJson(connection, request.path, { method: 'GET', cursorExpiry: true }));
  const page = obj(reply.page);
  if (reply.object !== 'list') fail();
  const events = list(reply.data).map(controlEvent);
  const projection = { events: events.map((entry) => entry.event), nextCursor: cursor(page.next), earliest: cursor(page.earliest) };
  const hasMore = bool(page.hasMore);
  const result = masked(request, reply, projection, token, pageMaskLimit);
  return { events: events.map((entry, index) => named(entry, result.events[index]!)), hasMore,
    nextCursor: unchanged(result.nextCursor, projection.nextCursor), earliest: unchanged(result.earliest, projection.earliest) };
}

export async function eventsShow(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = idInput(parsed.values.get('id'));
  const { connection, request, token } = prepare(parsed, env, `/control/v1/events/${encodeURIComponent(id)}`, {}, [id]);
  const reply = await requestJson(connection, request.path, { method: 'GET' });
  const event = controlEvent(reply);
  return { event: named(event, masked(request, reply, event.event, token)) };
}

// --- audit stream -------------------------------------------------------------

export interface Frame { id: string | null; data: string }

/**
 * WHATWG event-stream framing over strictly decoded UTF-8: lines end in LF, CRLF or CR; data lines join with LF;
 * comments and unknown fields are ignored; a blank line dispatches. Each frame must carry its own id. A partial
 * frame is held until its blank line, so one cut off by the end of the stream is never returned.
 */
export function sseParser() {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // After a CR: whether it ended a field line, a dispatched blank line, or a blank line held at exactly the limit.
  let partial = ''; let afterCr: 'line' | 'blank' | 'held' | null = null; let bytes = 0;
  let data: string | null = null; let id: string | null = null;
  const tooLarge = () => new CliError(7, 'RESPONSE_TOO_LARGE', 'One gateway stream frame exceeded the 1 MiB limit.',
    'Resume with --cursor=<cursor> set to the cursor of the last printed line; no part of the frame was displayed.');
  const dispatch = (frames: Frame[]) => {
    if (data !== null) frames.push({ id, data });
    data = null; id = null; bytes = 0;
  };
  const line = (content: string, cr: boolean, frames: Frame[]): typeof afterCr => {
    bytes += Buffer.byteLength(content) + 1;
    if (bytes > frameLimit) throw tooLarge();
    if (content === '') {
      // At exactly the limit an LF completing this CRLF would exceed it, so wait for the next character.
      if (cr && bytes === frameLimit) return 'held';
      dispatch(frames);
      return cr ? 'blank' : null;
    }
    if (content.startsWith(':')) return cr ? 'line' : null;
    const colon = content.indexOf(':');
    const name = colon < 0 ? content : content.slice(0, colon);
    let value = colon < 0 ? '' : content.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (name === 'data') data = data === null ? value : `${data}\n${value}`;
    else if (name === 'id' && !value.includes('\0')) id = value;
    return cr ? 'line' : null;
  };
  return (chunk: Uint8Array): Frame[] => {
    let decoded: string;
    try { decoded = decoder.decode(chunk, { stream: true }); } catch { throw invalidResponse(); }
    const frames: Frame[] = [];
    let start = 0;
    for (let index = 0; index < decoded.length; index++) {
      const character = decoded[index];
      if (afterCr !== null) {
        const previous = afterCr;
        afterCr = null;
        if (previous === 'held') {
          if (character === '\n') throw tooLarge();
          dispatch(frames);
        } else if (character === '\n') {
          // A CRLF counts as two bytes of the line it ends; a dispatched blank line had room for its LF.
          if (previous === 'line') {
            bytes += 1;
            if (bytes > frameLimit) throw tooLarge();
          }
          start = index + 1; continue;
        }
      }
      if (character === '\r' || character === '\n') {
        afterCr = line(partial + decoded.slice(start, index), character === '\r', frames);
        partial = ''; start = index + 1;
      }
    }
    partial += decoded.slice(start);
    if (bytes + Buffer.byteLength(partial) > frameLimit) throw tooLarge();
    return frames;
  };
}

async function* follow(stream: ByteStream, request: Request, token: string, maxEvents: number, stopped: AbortSignal,
  release: () => void): AsyncGenerator<Data> {
  try {
    const parse = sseParser();
    let printed = 0;
    // Token body positions printed so far in this session; earlier lines cannot be masked any more:
    // a token learned in a later frame counts only from that frame; the known bearer counts from the first.
    const exposure: NonNullable<MaskContext<unknown>['exposure']> = { mode: 'printed', bodies: new Map() };
    for (;;) {
      const chunk = await stream.read();
      if (stopped.aborted) return;
      if (chunk === null) throw streamClosed();
      for (const frame of parse(chunk)) {
        if (frame.id === null || !cursorPattern.test(frame.id)) fail();
        let raw: unknown;
        try { raw = JSON.parse(frame.data) as unknown; } catch { fail(); }
        const event = controlEvent(raw);
        // Each frame is masked with the frame as the whole raw reply, and against the session's printed positions.
        const result = masked(request, { id: frame.id, data: raw }, { event: event.event, cursor: frame.id }, token, undefined, exposure);
        yield { event: named(event, result.event), cursor: unchanged(result.cursor, frame.id) };
        if (stopped.aborted || ++printed >= maxEvents) return;
      }
    }
  } finally {
    release();
    await stream.close();
  }
}

/** Records printed one per line; `stopped` aborts on the first SIGINT or SIGTERM. */
export async function eventsStream(parsed: ParsedCommand, env: Environment): Promise<AsyncIterable<Data> & { readonly stopped: AbortSignal }> {
  const maxEvents = positive(parsed, 'max-events', Number.MAX_SAFE_INTEGER) ?? Number.POSITIVE_INFINITY;
  const idle = positive(parsed, 'idle-timeout', 3600) ?? 60;
  const raw = parsed.values.get('cursor');
  const { connection, request, token } = prepare(parsed, env, '/control/v1/events/stream', { cursor: raw === undefined ? undefined : cursorInput(raw) });
  const stopper = new AbortController();
  // Removed by the first signal, so a second one terminates by default.
  const release = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); };
  const stop = () => { release(); stopper.abort(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let stream: ByteStream;
  try { stream = await requestStream(connection, request.path, idle * 1000, stopper.signal); }
  catch (error: unknown) {
    release();
    if (!stopper.signal.aborted) throw error;
    // Stopped while connecting: nothing to print.
    stream = { read: () => Promise.resolve(null), close: () => Promise.resolve() };
  }
  const records = follow(stream, request, token, maxEvents, stopper.signal, release);
  return { stopped: stopper.signal, [Symbol.asyncIterator]: () => records };
}
