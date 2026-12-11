// Staged identity-provider binding changes. A person's own access token
// stages a batch; only the person, signed in to the dashboard, applies it, on
// the gateway's /approve page with the code this terminal shows. The CLI
// stages, prints the page and the code, and waits for how the change ended.
// These routes are outside the gateway's HttpRoute types, so each reply is
// checked here and masked with the request and the whole raw reply. Only the
// state and the error code, which the CLI validates, print unmasked.
import { setTimeout as delay } from 'node:timers/promises';
import { readInput } from './api.js';
import { namedPage, pageToOpen, showCode } from './browser-sign-in.js';
import { commandName } from './command-name.js';
import type { BearerConnection, Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { STALE_FIX, STALE_HINT, bearerConnection, invalidResponse, requestJson } from './http.js';
import { assertPublicStrings, preview, publicInput, record, writeResponseInvalid } from './keys.js';
import type { OutputStreams } from './main.js';
import { maskedOutput, preflightRequest } from './masked-output.js';
import { openBrowser } from './open.js';
import type { ParsedCommand } from './parser.js';

type Data = Record<string, unknown>;

const STAGE_ROUTE = '/control/v1/staged-changes';
const STAGED_ID = /^stg_[A-Za-z0-9_-]{22}$/u;
const USER_CODE = /^[A-Z]{4}-[A-Z]{4}$/u;
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const POLL_MS = 2000;
/** A change being applied when its code expires is settled by the gateway's next read: wait this much past it. */
const SETTLE_MS = 30_000;
/** However long the gateway gives a change, the CLI stops waiting after this. */
const WAIT_LIMIT_MS = 15 * 60_000;
/** `staged-changes wait` knows no expiry: a change waits at most 10 minutes for its person. */
const LATER_WAIT_MS = 10 * 60_000 + SETTLE_MS;

const STATES = ['pending', 'applying', 'applied', 'denied', 'cancelled', 'stale', 'refused', 'expired', 'unknown'] as const;
type State = typeof STATES[number];
const isState = (value: unknown): value is State => (STATES as readonly unknown[]).includes(value);
const final = (state: State) => state !== 'pending' && state !== 'applying';
/** `unknown` may still turn `applied` when a late commit lands, so a wait reads it again, for at most `SETTLE_MS`. */
const settled = (state: State) => final(state) && state !== 'unknown';
const TRANSIENT = new Set(['GATEWAY_UNAVAILABLE', 'REQUEST_TIMEOUT', 'TRANSPORT_FAILED']);

// ── Local input ─────────────────────────────────────────────────────────────

const BINDING_FIELDS = ['providerId', 'group', 'role', 'budget'];
const BUDGET_FIELDS = ['window', 'limit'];

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) throw usageError(
    `Invalid ${label}.`, 'Use 1-512 characters without control or format characters; never a credential.');
  assertPublicStrings(value);
  return value;
}

function only(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (!record(value) || Object.keys(value).some((name) => !fields.includes(name))) throw usageError(`Invalid ${label}.`,
    `Use a JSON object with only ${fields.join(', ')}; the gateway validates the values.`);
  assertPublicStrings(value);
  return value;
}

function binding(value: unknown, label: string): Record<string, unknown> {
  const shape = only(value, BINDING_FIELDS, label);
  if (shape.budget !== undefined && shape.budget !== null) only(shape.budget, BUDGET_FIELDS, `${label} budget`);
  return shape;
}

function jsonOption(parsed: ParsedCommand, name: string): unknown {
  const raw = parsed.values.get(name);
  if (raw === undefined) return undefined;
  try { return JSON.parse(String(raw)) as unknown; } catch { throw usageError(`Invalid --${name} JSON.`, 'Pass inline JSON; the gateway validates its fields.'); }
}

/** One workspace's edit, from the workspaces idp-bindings command that names it. */
function workspaceEdit(parsed: ParsedCommand): Data {
  const workspaceId = publicInput(parsed.values.get('id'));
  const target = () => ({ providerId: text(parsed.values.get('provider'), 'identity provider id'), group: text(parsed.values.get('group'), 'group') });
  switch (parsed.node.name) {
    case 'add': {
      const budget = jsonOption(parsed, 'budget');
      if (budget !== undefined) only(budget, BUDGET_FIELDS, '--budget');
      if (budget !== undefined && parsed.values.get('no-budget') === true) throw usageError('--budget and --no-budget conflict.', 'Pass --budget to set the group\'s budget, or --no-budget to remove it.');
      return { workspaceId, add: [{ ...target(), role: text(parsed.values.get('role'), 'role'), ...(budget === undefined ? {} : { budget }) }] };
    }
    case 'remove': return { workspaceId, remove: [target()] };
    default: {
      const bindings = jsonOption(parsed, 'bindings');
      if (!Array.isArray(bindings)) throw usageError('Invalid --bindings JSON.', 'Use a JSON array of {"providerId","group","role","budget"} objects; [] removes every binding.');
      return { workspaceId, bindings: bindings.map((entry) => binding(entry, '--bindings entry')) };
    }
  }
}

/** A batch file, in the stage route's body shape: `{ "op": "idp_bindings", "edits": [...] }`. */
async function batchFile(parsed: ParsedCommand): Promise<Data> {
  const invalid = () => usageError('The batch file must hold {"op":"idp_bindings","edits":[...]}.',
    'Each edit is {"workspaceId","add","remove"} or {"workspaceId","bindings"}; UTF-8 JSON of at most 1 MiB. No file content is displayed.');
  const path = parsed.values.get('file');
  let value: unknown;
  try { value = JSON.parse(await readInput(String(path))) as unknown; } catch { throw invalid(); }
  if (!record(value) || value.op !== 'idp_bindings' || !Array.isArray(value.edits) || Object.keys(value).some((name) => name !== 'op' && name !== 'edits')) throw invalid();
  const edits = value.edits.map((entry: unknown) => {
    if (!record(entry) || Object.keys(entry).some((name) => !['workspaceId', 'add', 'remove', 'bindings'].includes(name))) throw invalid();
    for (const name of ['add', 'bindings'] as const) {
      if (entry[name] === undefined) continue;
      if (!Array.isArray(entry[name])) throw invalid();
      for (const item of entry[name]) binding(item, `${name} entry`);
    }
    if (entry.remove !== undefined) {
      if (!Array.isArray(entry.remove)) throw invalid();
      for (const item of entry.remove) only(item, ['providerId', 'group'], 'remove entry');
    }
    return entry;
  });
  assertPublicStrings(edits);
  return { op: 'idp_bindings', edits };
}

const MONEY = /^\d{1,9}(\.\d{1,9})?$/u;
const WINDOW = /^[a-z]{1,16}$/u;

/**
 * An add that names no budget keeps the one the group's binding has now: the
 * gateway replaces a binding whole, so sending none would remove it.
 */
async function keepBudget(connection: BearerConnection, edit: Data, streams: Pick<OutputStreams, 'stderr'>): Promise<Data> {
  const [entry] = edit.add as readonly Data[];
  const reply = await requestJson(connection, `/control/v1/workspaces/${String(edit.workspaceId)}`, { method: 'GET' });
  if (!record(reply) || reply.object !== 'workspace') throw invalidResponse();
  if (!Array.isArray(reply.idpBindings)) throw usageError('This token cannot read the workspace\'s bindings, so the group\'s budget cannot be kept.',
    'Pass --budget to set the budget, or --no-budget to stage the binding without one.');
  const held = reply.idpBindings.find((binding: unknown) => record(binding) && binding.providerId === entry!.providerId && binding.group === entry!.group) as Data | undefined;
  if (held?.budget === undefined || held.budget === null) return edit;
  const budget = held.budget;
  if (!record(budget) || typeof budget.window !== 'string' || !WINDOW.test(budget.window) || typeof budget.limit !== 'string' || !MONEY.test(budget.limit)) throw invalidResponse();
  streams.stderr(`The binding keeps its budget of ${budget.limit} a ${budget.window}; --no-budget removes it.\n`);
  return { ...edit, add: [{ ...entry, budget: { window: budget.window, limit: budget.limit } }] };
}

function stagedId(parsed: ParsedCommand): string {
  const id = parsed.values.get('id');
  if (typeof id !== 'string' || !STAGED_ID.test(id)) throw usageError('Invalid staged change id.', 'Use the stg_… id a stage printed.');
  return id;
}

// ── Outcomes ────────────────────────────────────────────────────────────────

/** How a change that did not apply ends the command. */
function outcomeError(state: Exclude<State, 'applied' | 'pending' | 'applying'>, errorCode: string | null): CliError {
  const again = 'Stage the change again if you still want it.';
  switch (state) {
    case 'denied': return new CliError(4, 'STAGED_CHANGE_DENIED', 'The change was denied in the browser. Nothing was applied.', again);
    case 'cancelled': return new CliError(6, 'STAGED_CHANGE_CANCELLED', `The change was cancelled with ${commandName} staged-changes cancel. Nothing was applied.`, again);
    case 'expired': return new CliError(6, 'STAGED_CHANGE_EXPIRED', 'The change was not approved before its code expired, or this token did not stage it. Nothing was applied.',
      `${again} Approve it in the browser before the code expires.`);
    case 'stale': return new CliError(6, 'STAGED_CHANGE_STALE', STALE_HINT, STALE_FIX);
    case 'refused': return new CliError(6, 'STAGED_CHANGE_REFUSED', `The gateway refused to apply the change when it was approved${errorCode === null ? '' : ` (${errorCode})`}. Nothing was applied.`,
      `Read the current state, fix what the error names, then stage the change again.`);
    case 'unknown': return new CliError(7, 'STAGED_CHANGE_UNKNOWN', 'The change was being applied when the gateway lost track of it; whether it applied is unknown.',
      `Check ${commandName} workspaces show before you stage it again.`);
  }
}

/** `staged-changes wait` on an id the gateway holds nothing for, for this token: it cannot say how the change ended. */
function notHeld(): CliError {
  return new CliError(5, 'STAGED_CHANGE_NOT_FOUND', 'The gateway holds no change with this id for this token. It expired without approval, ended more than 24 hours ago, or another token staged it (auth login replaces the profile\'s token). Whether it applied is not known here.',
    `Read the workspace's bindings with ${commandName} workspaces show --id <workspace-id> before you stage it again.`);
}

/** A read of the change; `missing` when the gateway answered 404. */
interface Reading { state: State; errorCode: string | null; reply: unknown; missing?: true }

function reading(value: unknown, id: string): Reading {
  if (!record(value) || value.object !== 'staged_change' || value.id !== id || !isState(value.state)) throw invalidResponse();
  const errorCode = value.errorCode ?? null;
  if (errorCode !== null && (typeof errorCode !== 'string' || !ERROR_CODE.test(errorCode))) throw invalidResponse();
  return { state: value.state, errorCode, reply: value };
}

/**
 * Polls the change until it settles or the deadline passes, and an `unknown`
 * for `SETTLE_MS` at most. A change the gateway no longer holds reads as
 * expired, and missing.
 */
async function waitFor(connection: BearerConnection, id: string, deadline: number, readFirst = false): Promise<Reading> {
  const path = `${STAGE_ROUTE}/${id}`;
  let last: Reading = { state: 'pending', errorCode: null, reply: null };
  let until = deadline;
  for (let polls = 0; Date.now() < until; polls += 1) {
    if (polls > 0 || !readFirst) await delay(POLL_MS);
    try {
      last = reading(await requestJson(connection, path, { method: 'GET' }), id);
    } catch (error) {
      if (error instanceof CliError && error.code === 'NOT_FOUND') return { state: 'expired', errorCode: null, reply: null, missing: true };
      if (error instanceof CliError && TRANSIENT.has(error.code)) continue;
      throw error;
    }
    if (settled(last.state)) return last;
    if (last.state === 'unknown') until = Math.min(until, Date.now() + SETTLE_MS);
  }
  return last;
}

/** The change as the command prints it: its id masked like any gateway value, its state and error code as validated. */
function shown(connection: BearerConnection, request: Data, id: string, read: Reading): Data {
  const masked = maskedOutput({ request, response: read.reply, output: { id } }, [connection.token]);
  return { ...masked, state: read.state, errorCode: read.errorCode };
}

function settle(connection: BearerConnection, request: Data, id: string, read: Reading): Data {
  if (read.state === 'applied') return shown(connection, request, id, read);
  if (final(read.state)) throw outcomeError(read.state as Parameters<typeof outcomeError>[0], read.errorCode);
  throw new CliError(7, 'STAGED_CHANGE_WAITING', `The change is still ${read.state} after the wait ended.`,
    `Read how it ends with ${commandName} staged-changes wait --id ${id}. Nothing else was sent.`);
}

// ── Commands ────────────────────────────────────────────────────────────────

/**
 * Stages a batch, shows the approval page and the code, then waits for the
 * change to end. A dry run sends nothing and reads no profile or credential.
 */
async function stage(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>, staged: Data,
  complete?: (connection: BearerConnection) => Promise<Data>): Promise<Data> {
  if (parsed.values.get('dry-run') === true) {
    return { stagedChange: null, approval: null, preview: preview(parsed, env, { action: parsed.node.operation!.id, method: 'POST', path: STAGE_ROUTE, body: staged }) };
  }
  const connection = bearerConnection(parsed, env);
  const body = complete === undefined ? staged : await complete(connection);
  assertPublicStrings(body, connection.token);
  const request = { method: 'POST', path: STAGE_ROUTE, body };
  preflightRequest(request, [connection.token]);
  const reply = await requestJson(connection, STAGE_ROUTE, { method: 'POST', body, mutating: true, staging: true });
  const named = record(reply) ? namedPage(reply.approvalUrl, '/approve') : undefined;
  if (!record(reply) || reply.object !== 'staged_change' || typeof reply.id !== 'string' || !STAGED_ID.test(reply.id) || named === undefined
    || typeof reply.userCode !== 'string' || !USER_CODE.test(reply.userCode) || typeof reply.expiresAt !== 'string'
    || typeof reply.expiresIn !== 'number' || !Number.isInteger(reply.expiresIn) || reply.expiresIn < 1) throw writeResponseInvalid();
  const id = reply.id;
  const url = pageToOpen(named, connection.source.origin);
  // Timed on this machine's clock from the relative expiry: the gateway's may differ.
  const expires = Date.now() + Math.min(WAIT_LIMIT_MS, reply.expiresIn * 1000);
  const approval = maskedOutput({ request, response: reply, output: { id, url, userCode: reply.userCode, expiresAt: reply.expiresAt } }, [connection.token], writeResponseInvalid);
  showCode(streams, url, reply.userCode, expires);
  const opened = await openBrowser(url, env, parsed.values.get('no-browser') === true).catch(() => false);
  const output = { url: approval.url, userCode: approval.userCode, expiresAt: approval.expiresAt };
  if (parsed.values.get('no-wait') === true) {
    streams.stderr(`${opened ? 'Opened your browser. ' : ''}Read how the change ends with ${commandName} staged-changes wait --id ${id}.\n`);
    return { stagedChange: { id: approval.id, state: 'pending', errorCode: null }, approval: output, preview: null };
  }
  streams.stderr(`Staged ${id}. ${opened ? 'Opened your browser. ' : ''}Waiting for approval… (Ctrl-C stops waiting; the change stays staged: read how it ends with ${commandName} staged-changes wait --id ${id})\n`);
  const read = await waitFor(connection, id, expires + SETTLE_MS);
  return { stagedChange: settle(connection, request, id, read), approval: output, preview: null };
}

export async function workspacesIdpBindings(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>): Promise<Data> {
  const edit = workspaceEdit(parsed);
  const keep = parsed.node.name === 'add' && parsed.values.get('budget') === undefined && parsed.values.get('no-budget') !== true;
  return stage(parsed, env, streams, { op: 'idp_bindings', edits: [edit] },
    keep ? async (connection) => ({ op: 'idp_bindings', edits: [await keepBudget(connection, edit, streams)] }) : undefined);
}

export async function idpBindingsStage(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>): Promise<Data> {
  return stage(parsed, env, streams, await batchFile(parsed));
}

export async function stagedChangesWait(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = stagedId(parsed);
  const connection = bearerConnection(parsed, env);
  const maxWait = parsed.values.get('max-wait');
  if (maxWait !== undefined && (typeof maxWait !== 'number' || !Number.isInteger(maxWait) || maxWait < 1 || maxWait * 1000 > LATER_WAIT_MS)) {
    throw usageError('Invalid --max-wait.', `Use whole seconds from 1 to ${LATER_WAIT_MS / 1000}.`);
  }
  const read = await waitFor(connection, id, Date.now() + (maxWait === undefined ? LATER_WAIT_MS : maxWait * 1000), true);
  if (read.missing === true) throw notHeld();
  return { stagedChange: settle(connection, { method: 'GET', path: `${STAGE_ROUTE}/${id}` }, id, read) };
}

export async function stagedChangesCancel(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = stagedId(parsed);
  const path = `${STAGE_ROUTE}/${id}`;
  if (parsed.values.get('dry-run') === true) {
    return { stagedChange: null, preview: preview(parsed, env, { action: parsed.node.operation!.id, method: 'DELETE', path, body: null }) };
  }
  const connection = bearerConnection(parsed, env);
  const request = { method: 'DELETE', path };
  const reply = await requestJson(connection, path, { method: 'DELETE', mutating: true });
  let read: Reading;
  try { read = reading(reply, id); } catch { throw writeResponseInvalid(); }
  if (read.state !== 'cancelled') throw writeResponseInvalid();
  return { stagedChange: shown(connection, request, id, read), preview: null };
}
