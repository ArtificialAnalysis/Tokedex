import { Client, EnvHttpProxyAgent, fetch } from 'undici';
import type { Dispatcher, Response } from 'undici';
import { commandName } from './command-name.js';
import { CliError, usageError } from './errors.js';
import { connectDeadline, requestDeadline } from './deadline.js';
import type { ParsedCommand } from './parser.js';
import { bearerToken, canonicalOrigin, configuredHost, connection, environmentBearerHost, requireMatchingOrigin, selectedProfile } from './connection.js';
import type { BearerConnection, Environment } from './connection.js';
import { readProfile } from './profiles.js';
import { noteUpdateHeader } from './update-notice.js';

/** Explicit ephemeral input wins, including refusal; saved credentials never cross origins. */
export function bearerConnection(parsed: ParsedCommand, env: Environment) {
  const profile = selectedProfile(parsed, env);
  const requested = configuredHost(parsed, env);
  const ephemeral = env.TOKEDEX_TOKEN;
  if (ephemeral !== undefined) {
    const token = bearerToken(ephemeral);
    const host = environmentBearerHost(parsed, env);
    return connection(token, profile, host, 'TOKEDEX_TOKEN', true);
  }
  const saved = readProfile(env, profile.profile);
  const host = requested ?? { origin: canonicalOrigin(saved?.origin), hostSource: 'profile' };
  if (!saved) throw new CliError(3, 'CREDENTIAL_REQUIRED', 'A bearer credential is required.',
    'Sign in with auth login, or supply TOKEDEX_TOKEN for this run.');
  requireMatchingOrigin(saved.origin, host.origin);
  return connection(saved.token, profile, host, 'profile', false, saved.browserSignIn !== undefined);
}

const REFUSED_INPUT = 'The gateway refused the request input.';

/** The gateway answered 400 or 422: it refused the input, and its reason is not shown. */
export function isRefusedInput(error: unknown): boolean {
  return error instanceof CliError && error.code === 'USAGE' && error.hint === REFUSED_INPUT;
}

// A public route sent no credential, so its refusals must not blame one.
function statusError(status: number, mutating: boolean, bearer = true): CliError {
  const unsent = 'No credential was sent: this route is public. Check the selected gateway origin and version.';
  if (status === 401) return new CliError(3, 'AUTHENTICATION_FAILED', bearer ? 'The gateway refused the bearer credential.' : 'The gateway refused an unauthenticated request.', bearer ? 'Supply a valid bearer or explicitly log in again; no credential fallback is attempted.' : unsent);
  if (status === 403) return new CliError(4, 'FORBIDDEN', 'The gateway denied this request.', bearer ? 'Use an authorized credential. Session-only and step-up requirements cannot be bypassed by this CLI.' : unsent);
  if (status === 404) return new CliError(5, 'NOT_FOUND', 'The requested resource or route was not found.', 'Check the resource identifier and selected gateway route.');
  if (status === 409) return new CliError(6, 'CONFLICT', 'The gateway reported a conflict.', 'Inspect gateway state before trying again; no automatic retry was made.');
  if (status === 400 || status === 422) return usageError(REFUSED_INPUT, 'Check the command and gateway version; no server details are displayed.');
  if (status >= 500 && mutating) return new CliError(7, 'GATEWAY_UNAVAILABLE', 'The gateway could not complete the request.',
    'The write outcome may be unknown; inspect gateway state before repeating it. No automatic retry was made.');
  return new CliError(7, 'GATEWAY_UNAVAILABLE', 'The gateway could not complete the request.', 'Check gateway availability or rate limits before trying again; no automatic retry was made.');
}

export function invalidResponse(): CliError {
  return new CliError(7, 'INVALID_RESPONSE', 'The gateway returned an invalid response.', 'Check that the selected self-host gateway supports this command; no response details are displayed.');
}

/** Validate before dispatch, including URL normalization and credential-bearing authority tricks. */
export function requestUrl(origin: string, path: string): URL {
  let url: URL;
  try { url = new URL(path, origin); } catch { throw usageError('Only an origin-relative route is permitted.'); }
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || !/^[\x21-\x7e]+$/u.test(path) ||
    url.origin !== origin || url.pathname !== path.split('?')[0] || path.includes('#')) {
    throw usageError('Only an origin-relative route is permitted.');
  }
  return url;
}

// One proxy-aware dispatcher per request; the signal also owns connecting sockets, before they belong to a Client.
function proxyDispatcher(signal: AbortSignal, extra: { bodyTimeout?: number } = {}): Dispatcher {
  const factory = (origin: string | URL, options: object) => {
    const client = new Client(origin, options);
    // A failed CONNECT can otherwise leave its request queued for reconnection.
    client.once('connectionError', (_origin, _targets, error: Error) => { void client.destroy(error).catch(() => {}); });
    return client;
  };
  const connect = { signal, timeout: 0 };
  return new EnvHttpProxyAgent({ factory, clientFactory: factory, connect, proxyTls: connect, requestTls: connect, ...extra });
}

/** A staged change whose workspace moved: the gateway's refusal and a wait's outcome read the same. */
export const STALE_HINT = 'A workspace this change edits changed after the change was staged. Nothing was applied.';
export const STALE_FIX = `Read the workspace's bindings with ${commandName} workspaces show --id <workspace-id>, then stage the change again. No automatic retry was made.`;

// Gateway conflict codes whose cause the CLI can name. The api command and management-key routes receive the same
// codes as the dedicated commands, so each text holds for every caller and names both the flag and the request form.
const conflicts: Readonly<Record<string, readonly [code: string, hint: string, fix: string]>> = {
  review_required: ['REVIEW_REQUIRED', 'The gateway applies this change only with the digest of its review of it. Nothing was applied.',
    'Get the digest with the same credential by sending the identical request with ?dryRun=true (a workspaces command\'s --help shows the api request for it), then repeat the change with that digest: --acknowledge <digest> on a workspaces command, or the acknowledge field of the request body through the API. No review is displayed and no automatic retry was made.'],
  review_stale: ['REVIEW_STALE', 'The gateway\'s review of this change no longer matches its current state or the digest sent with it. Nothing was applied.',
    'Inspect current gateway state, then repeat the change. If the request carried a review digest, first get a fresh one the same way it was obtained, with the same credential and the identical request. No review is displayed and no automatic retry was made.'],
  slug_taken: ['SLUG_TAKEN', 'Another workspace uses or once used this slug; slugs are never reused.',
    'Choose another slug (--slug on workspaces create), or another name when the slug is derived from it. No automatic retry was made.'],
  rotation_in_progress: ['ROTATION_IN_PROGRESS', 'An earlier secret of this key is still in its grace period, so the gateway refused another rotation.',
    'Wait until that grace period ends, or end it now and rotate: api-keys rotate takes --end-previous-grace, and a rotate request through the API sends endPreviousGrace as true. The earlier secret then stops working. No automatic retry was made.'],
  key_revoked: ['KEY_REVOKED', 'The key is revoked: it cannot be enabled, rotated or changed, and takes no new budget.',
    `Create a new key to replace it, for an API key with ${commandName} api-keys create. No automatic retry was made.`],
  workspace_archived: ['WORKSPACE_ARCHIVED', 'The workspace is archived: it neither changes, mints keys nor gains roles until it is restored.',
    `Restore it first with ${commandName} workspaces restore, or leave it out of the change. No automatic retry was made.`],
  no_change: ['NO_CHANGE', 'An edit of the staged change changes nothing: it removes a binding the workspace does not hold, adds one it already holds, or replaces the list with the same list. Nothing was staged.',
    `Read the workspace's bindings with ${commandName} workspaces show --id <workspace-id>, then drop or correct that edit. No automatic retry was made.`],
  staged_change_stale: ['STAGED_CHANGE_STALE', STALE_HINT, STALE_FIX],
};

// Refusals of the stage request that are not conflicts, under the exit code their status already maps to. Only the stage request maps them:
// other routes send rate_limited for their own limits.
const stagingRefusals: Readonly<Record<string, readonly [status: number, exitCode: 2 | 7, code: string, hint: string, fix: string]>> = {
  batch_too_large: [400, 2, 'BATCH_TOO_LARGE', 'The staged change names more workspaces, or makes more binding edits, than one approval may read. Nothing was staged.',
    'Split it into smaller staged changes. No automatic retry was made.'],
  rate_limited: [429, 7, 'RATE_LIMITED', 'You staged as many changes as the gateway allows a person in an hour. Nothing was staged.',
    'Wait, then stage again. A batch counts as one change, so idp-bindings stage --file can carry several edits. No automatic retry was made.'],
  too_many_staged_changes: [429, 7, 'TOO_MANY_STAGED_CHANGES', 'You have as many changes waiting for approval as a person may. Nothing was staged.',
    `Approve or deny one on the gateway's /approve page, or cancel one with ${commandName} staged-changes cancel --id <staged-change-id>. No automatic retry was made.`],
};

/** The failing edit a staging refusal names, as the gateway's param; validated here, so it may print. */
const EDIT_PARAM = /^edits\[\d{1,3}\](\.(add|remove|bindings|workspaceId)(\[\d{1,3}\])?)?$/u;

/** A refusal of the stage request: its own codes, the reason for a 403, and the edit it names. */
function stagingRefusal(status: number, code: unknown, param: unknown, mutating: boolean): CliError {
  const edit = typeof param === 'string' && EDIT_PARAM.test(param) ? param : undefined;
  if (status === 403 && edit !== undefined && code === 'permission_denied') return new CliError(4, 'STAGED_EDIT_ADMIN',
    `${edit} would bind a group as Admin, or change an Admin binding's budget. Nothing was staged.`,
    'Make that edit in the dashboard: a staged change never makes an Admin binding. Removing an Admin binding, or lowering it to another role, can be staged. No automatic retry was made.');
  if (status === 403 && edit !== undefined && code === 'grant_not_permitted') return new CliError(4, 'STAGED_EDIT_NOT_PERMITTED',
    `${edit} binds a role that grants more than you hold in that workspace. Nothing was staged.`,
    'Bind a role you could assign yourself, or ask someone who holds that role to bind it. No automatic retry was made.');
  if (status === 403) return new CliError(4, 'FORBIDDEN', 'The gateway refused to stage with this credential. Nothing was staged.',
    `Stage with your own personal access token from ${commandName} auth login, which needs idp_bindings.stage; an admin key never stages. No automatic retry was made.`);
  const staging = typeof code === 'string' && Object.hasOwn(stagingRefusals, code) ? stagingRefusals[code]! : undefined;
  const named = status === 409 && typeof code === 'string' && Object.hasOwn(conflicts, code) ? new CliError(6, ...conflicts[code]!)
    : staging !== undefined && status === staging[0] ? new CliError(staging[1], staging[2], staging[3], staging[4]) : statusError(status, mutating);
  return edit === undefined ? named : new CliError(named.exitCode, named.code, named.hint, `${named.fix} The gateway refused ${edit}.`);
}

/** The error for a refused status; never throws. Only journal-cursor callers map an expired cursor, and only the stage request its refusals. */
async function refusal(response: Response, mutating: boolean, cursorExpiry = false, bearer = true, staging = false): Promise<CliError> {
  // Inspect only a bounded JSON error code. Never echo the remote message,
  // URL, parameters or headers, even when the gateway returns credentials.
  let code: unknown;
  let param: unknown;
  if (response.status >= 400 && response.status < 500 && /^application\/json\s*(?:;|$)/iu.test(response.headers.get('content-type') ?? '') && response.body) {
    const reader = response.body.getReader();
    try {
      const chunks: Uint8Array[] = []; let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 64 * 1024) break;
        chunks.push(value);
      }
      if (size <= 64 * 1024) {
        const error = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as { error?: { code?: unknown; param?: unknown } } | null;
        code = error?.error?.code; param = error?.error?.param;
      }
    } catch { /* Unknown or unreadable diagnostics retain the safe status mapping. */ }
    finally { await reader.cancel().catch(() => {}); }
  }
  if (code === 'first_account_required') return new CliError(6, 'FIRST_ACCOUNT_REQUIRED', 'The gateway requires the first account before this operation.',
    'Open the gateway dashboard and complete first-account setup in an interactive master-key session, then use an authorized credential. This bearer-only CLI cannot perform that setup. No bypass or automatic retry was attempted.');
  // The gateway's earliest retained cursor and its message are never shown.
  if (cursorExpiry && response.status === 410 && code === 'CursorExpired') return new CliError(6, 'CURSOR_EXPIRED', 'The gateway no longer holds the position this cursor names.',
    'Restart without --cursor: the journal was pruned past it or replaced since it was issued. No gateway details are displayed and no automatic retry was made.');
  if (staging) return stagingRefusal(response.status, code, param, mutating);
  if (response.status === 409 && typeof code === 'string' && Object.hasOwn(conflicts, code)) return new CliError(6, ...conflicts[code]!);
  // The gateway's only unique conflict on a budget's window: one already holds that target and window.
  if (response.status === 409 && code === 'unique_conflict' && param === 'window') return new CliError(6, 'BUDGET_EXISTS',
    'A budget with this target and window already exists.',
    `Change it with ${commandName} budgets edit (find it with ${commandName} budgets list --target-kind and --target-id), or choose another --window. No automatic retry was made.`);
  return statusError(response.status, mutating, bearer);
}

interface RequestOptions {
  method: string;
  body?: unknown;
  /** Whole-request deadline, including the body read; unset, the read or write default (src/deadline.ts). */
  timeoutMs?: number;
  /** Maximum decoded response size, in MiB. */
  responseLimitMiB?: number;
  /** Whether success means a change was applied; false marks a POST that the gateway never saves. Defaults by method. */
  mutating?: boolean;
  headers?: { 'Idempotency-Key'?: string };
  /** Map 410 CursorExpired to CURSOR_EXPIRED. */
  cursorExpiry?: boolean;
  /** The stage request: map its refusals, the reason for a 403, and the edit a refusal names. */
  staging?: boolean;
}
/** Only the credential and origin reach the transport; inference-key reads build this without profile metadata. */
export interface HttpCredential { readonly token: string; readonly source: { readonly origin: string } }
interface HttpResponse { status: number; body: unknown; bodyFormat: 'json' | 'empty' | 'withheld' }
// A null token is a public route: no Authorization header is sent.
interface RequestTarget { readonly token: string | null; readonly qualificationSession?: string; readonly source: { readonly origin: string; readonly hostSource?: string } }

/** One origin-bound request, no cookies, redirects or retries; bounds include body reading. */
async function request(connection: RequestTarget, path: string, options: RequestOptions,
  format: 'json' | 'response' | 'exact-200'): Promise<HttpResponse> {
  const url = requestUrl(connection.source.origin, path);
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(options.method) ||
    (['GET', 'HEAD'].includes(options.method) && options.body !== undefined)) throw usageError('Invalid HTTP method or request body.');
  let body: string | undefined;
  try { body = options.body === undefined ? undefined : JSON.stringify(options.body); }
  catch { throw usageError('The request body must be JSON.'); }
  if (options.body !== undefined && body === undefined) throw usageError('The request body must be JSON.');
  if (body !== undefined && Buffer.byteLength(body) > 1024 * 1024) throw usageError('The request body exceeds 1 MiB.');
  const idempotencyKey = options.headers?.['Idempotency-Key'];
  if (idempotencyKey !== undefined && !/^[\x21-\x7e]{1,255}$/u.test(idempotencyKey)) throw usageError('Invalid Idempotency-Key.', 'Use 1-255 printable ASCII characters without spaces.');
  const controller = new AbortController();
  const mutating = options.mutating ?? !['GET', 'HEAD', 'OPTIONS'].includes(options.method);
  const limitMs = requestDeadline(mutating, options.timeoutMs);
  const responseLimitMiB = options.responseLimitMiB ?? 1;
  const responseLimitBytes = responseLimitMiB * 1024 * 1024;
  const timeout = setTimeout(() => { controller.abort(); }, limitMs);
  let dispatcher: Dispatcher | undefined;
  let applied = false;
  let acceptedStatus: number | undefined;
  let refusedStatus: number | undefined;
  try {
    // Keep the implicit login direct through redemption, identity validation and cleanup.
    dispatcher = connection.source.hostSource === 'default'
      ? new Client(url.origin, { connect: { timeout: 0, signal: controller.signal } })
      : proxyDispatcher(controller.signal);
    const response = await fetch(url, {
      method: options.method, headers: { ...(connection.token === null ? {} : { Authorization: `Bearer ${connection.token}` }), Accept: 'application/json',
        ...(connection.qualificationSession === undefined ? {} : { 'X-TOKEDEX-Qualification-Session': connection.qualificationSession }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey }) },
      ...(body === undefined ? {} : { body }),
      redirect: 'manual', credentials: 'omit', signal: controller.signal, dispatcher,
    });
    noteUpdateHeader(connection.source.origin, response.headers);
    if (response.status >= 300 && response.status < 400) {
      throw new CliError(7, 'REDIRECT_REFUSED', 'Gateway redirects are not followed.', 'Select the final self-host origin explicitly; credentials were not forwarded to the redirect target.');
    }
    if (!response.ok) {
      refusedStatus = response.status;
      throw await refusal(response, mutating, options.cursorExpiry === true, connection.token !== null, options.staging === true);
    }
    acceptedStatus = response.status;
    applied = mutating;
    if (format !== 'exact-200' && (response.status === 204 || options.method === 'HEAD')) return { status: response.status, body: null, bodyFormat: 'empty' };
    if (format === 'response' && !/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)\s*(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
      return { status: response.status, body: null, bodyFormat: 'withheld' };
    }
    if ((format === 'exact-200' && response.status !== 200) || (format !== 'response' && !/^application\/json\s*(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) || !response.body) throw invalidResponse();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > responseLimitBytes) throw new CliError(7, 'RESPONSE_TOO_LARGE', 'The gateway response exceeded the size limit.', `Use a gateway response no larger than ${responseLimitMiB} MiB.`);
      chunks.push(value);
    }
    try { return { status: response.status, body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown, bodyFormat: 'json' }; }
    catch {
      if (format === 'response') return { status: response.status, body: null, bodyFormat: 'withheld' };
      throw invalidResponse();
    }
  } catch (error: unknown) {
    // A response-format failure cannot erase an already observed write success.
    if (format === 'response' && applied && acceptedStatus !== undefined) return { status: acceptedStatus, body: null, bodyFormat: 'withheld' };
    if (applied) throw new CliError(1, 'CHANGE_APPLIED_RESPONSE_INVALID', 'The gateway accepted the change, but its response could not be read safely.',
      'Inspect gateway state before repeating any write; no response details are displayed and no automatic retry was made.');
    // Diagnostic-body failure cannot erase an already observed refusal.
    if (refusedStatus !== undefined) throw error instanceof CliError ? error : statusError(refusedStatus, mutating, connection.token !== null);
    const uncertain = !mutating ? '' : ' The write outcome may be unknown; inspect gateway state before repeating it.';
    if (controller.signal.aborted) throw new CliError(7, 'REQUEST_TIMEOUT', 'The gateway request timed out.', `Check gateway availability; this request was limited to ${limitMs / 1000} seconds and was not retried. Allow longer with --timeout <seconds> or TOKEDEX_TIMEOUT.${uncertain}`);
    if (error instanceof CliError) throw error;
    throw new CliError(7, 'TRANSPORT_FAILED', 'Unable to reach the selected gateway securely.', `Check the self-host origin, network and TLS configuration; no automatic retry was made.${uncertain}`);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await dispatcher?.destroy();
  }
}

/** Preserve the existing route readers' exact-200, query-free JSON contract. */
export async function getJson(connection: HttpCredential, path: string, options?: Pick<RequestOptions, 'responseLimitMiB'>): Promise<unknown> {
  return getTarget(connection, path, options);
}

/** The same exact-200 read of a public route at a resolved origin, sending no credential. */
export async function getPublicJson(origin: string, path: string): Promise<unknown> {
  return getTarget({ token: null, source: { origin } }, path);
}

async function getTarget(target: RequestTarget, path: string, options?: Pick<RequestOptions, 'responseLimitMiB'>): Promise<unknown> {
  const url = requestUrl(target.source.origin, path);
  if (url.search || path.includes('?')) throw usageError('Only an origin-relative route without a query is permitted.');
  return (await request(target, path, { method: 'GET', ...options }, 'exact-200')).body;
}

/** The same exact-200 read with encoded query parameters in the order given; never a redirect or retry. */
export async function getJsonQuery(connection: HttpCredential, path: string, query: readonly (readonly [string, string])[]): Promise<unknown> {
  if (path.includes('?')) throw usageError('Only an origin-relative route without a query is permitted.');
  const search = new URLSearchParams(query.map(([name, value]) => [name, value])).toString();
  return (await request(connection, search ? `${path}?${search}` : path, { method: 'GET' }, 'exact-200')).body;
}

/** JSON consumers must validate the unknown route response before public output. */
export async function requestJson(connection: BearerConnection, path: string, options: RequestOptions): Promise<unknown> {
  return (await request(connection, path, options, 'json')).body;
}

/** Dedicated human-device transport. Never sends bearer credentials or cookies. */
/** A public route: no credential is sent, and a refusal blames none. */
export async function publicJson(source: RequestTarget['source'], path: string, options: RequestOptions): Promise<unknown> {
  return (await request({ token: null, source }, path, options, 'json')).body;
}

export async function qualificationJson(origin: string, credential: string | null, path: string, options: RequestOptions): Promise<unknown> {
  return (await request({ token: null, source: { origin }, ...(credential === null ? {} : { qualificationSession: credential }) }, path, options, 'json')).body;
}

/** Raw JSON and status for API-owned masking; non-JSON bodies and all headers stay private. */
export async function requestResponse(connection: BearerConnection, path: string, options: RequestOptions): Promise<HttpResponse> {
  return request(connection, path, options, 'response');
}

/** A streamed reply body, read one chunk at a time; reading waits on the consumer, so nothing buffers ahead. */
export interface ByteStream {
  /** The next chunk; null at the end of the body or once closed. */
  read(): Promise<Uint8Array | null>;
  /** Cancel the body and destroy the connection; safe to repeat, and it ends a pending read. */
  close(): Promise<void>;
}

export function streamClosed(): CliError {
  return new CliError(7, 'STREAM_CLOSED', 'The gateway ended the event stream.',
    'Resume with --cursor=<cursor> set to the cursor of the last printed line, or restart without --cursor if none was printed. No automatic reconnection was made.');
}

/**
 * One origin-bound text/event-stream GET with request()'s headers, proxying, redirect and status rules. The connect
 * deadline (3 seconds, or --timeout) lasts until response headers arrive; after that only the idle bound applies, and only while a read waits.
 * Aborting `stop` closes the stream, during connect too.
 */
export async function requestStream(connection: BearerConnection, path: string, idleMs: number, stop: AbortSignal): Promise<ByteStream> {
  const url = requestUrl(connection.source.origin, path);
  const controller = new AbortController();
  const limitMs = connectDeadline();
  const timeout = setTimeout(() => { controller.abort(); }, limitMs);
  let dispatcher: Dispatcher | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let closed = false;
  let idle = false;
  const close = async () => {
    closed = true;
    clearTimeout(timeout);
    stop.removeEventListener('abort', onStop);
    await reader?.cancel().catch(() => {});
    controller.abort();
    await dispatcher?.destroy().catch(() => {});
  };
  const onStop = () => { void close(); };
  if (stop.aborted) onStop();
  else stop.addEventListener('abort', onStop, { once: true });
  let refusedStatus: number | undefined;
  try {
    // The idle bound replaces undici's own body timeout, which is shorter than the longest --idle-timeout.
    dispatcher = proxyDispatcher(controller.signal, { bodyTimeout: 0 });
    const response = await fetch(url, {
      method: 'GET', headers: { Authorization: `Bearer ${connection.token}`, Accept: 'text/event-stream' },
      redirect: 'manual', credentials: 'omit', signal: controller.signal, dispatcher,
    });
    noteUpdateHeader(connection.source.origin, response.headers);
    if (response.status >= 300 && response.status < 400) {
      throw new CliError(7, 'REDIRECT_REFUSED', 'Gateway redirects are not followed.', 'Select the final self-host origin explicitly; credentials were not forwarded to the redirect target.');
    }
    if (!response.ok) {
      refusedStatus = response.status;
      throw await refusal(response, false, true);
    }
    if (response.status !== 200 || !/^text\/event-stream\s*(?:;|$)/iu.test(response.headers.get('content-type') ?? '') || !response.body) throw invalidResponse();
    clearTimeout(timeout);
    reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  } catch (error: unknown) {
    const timedOut = controller.signal.aborted;
    await close();
    if (refusedStatus !== undefined) throw error instanceof CliError ? error : statusError(refusedStatus, false);
    if (error instanceof CliError) throw error;
    if (timedOut) throw new CliError(7, 'REQUEST_TIMEOUT', 'The gateway request timed out.', `Check gateway availability; connecting was limited to ${limitMs / 1000} seconds and was not retried. Allow longer with --timeout <seconds> or TOKEDEX_TIMEOUT.`);
    throw new CliError(7, 'TRANSPORT_FAILED', 'Unable to reach the selected gateway securely.', 'Check the self-host origin, network and TLS configuration; no automatic retry was made.');
  }
  const body = reader;
  const idleTimeout = () => new CliError(7, 'STREAM_IDLE_TIMEOUT', 'The gateway sent nothing within the idle timeout.',
    'Check gateway availability, or raise --idle-timeout above the gateway heartbeat interval. Resume with --cursor=<cursor> set to the cursor of the last printed line.');
  return {
    read: async () => {
      if (closed) return null;
      const timer = setTimeout(() => { idle = true; controller.abort(); }, idleMs);
      try {
        const { done, value } = await body.read();
        // The idle timer can fire after bytes arrived but before this resumes; the timeout wins.
        if (idle) throw idleTimeout();
        return done || closed ? null : value;
      } catch (error: unknown) {
        if (error instanceof CliError) throw error;
        if (closed && !idle) return null;
        if (idle) throw idleTimeout();
        throw streamClosed();
      } finally {
        clearTimeout(timer);
        if (idle) await close();
      }
    },
    close,
  };
}
