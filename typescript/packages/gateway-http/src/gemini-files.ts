// Google's Files API over HTTP, as both gateway variants serve it under their
// own Google key; the engine names the account and signs the calls. A Gemini client
// uploads, lists, reads and deletes its files here; the bytes go straight
// through to the one Google account the caller's files live in, and the
// gateway keeps only who owns each file (`ProviderFileStore`), holding each
// owner to its ceilings.
//
// Google's SDK starts a resumable upload at `/upload/v1beta/files` whatever
// API version it is set to, then sends each chunk to the upload URL the start
// answered with. The gateway answers with its own upload URL naming an upload
// id and keeps Google's session URL to itself, so every chunk passes the
// caller's key, the owner check and the declared-size bound before it
// reaches Google. Google serves file management only under `v1beta`, so that
// is what the gateway calls; the caller sees `/v1/files`.

import { PublicError, type CompiledProviderFileAccount, type ProviderFileExchange, type ProviderFileUri } from '@tokedex/engine';
import {
  MAX_PROVIDER_FILE_PAGE_SIZE,
  ProviderFileCapacityError,
  ProviderFileStoreUnavailableError,
  decodeProviderFileCursor,
  type ProviderFileStore,
  type StoredProviderFile,
} from '@tokedex/ports';

/** Where Google's SDK starts an upload, on Google and on this gateway alike. */
export const GEMINI_UPLOAD_PATH = '/upload/v1beta/files';
const GOOGLE_FILES_VERSION = 'v1beta';
/** How long an unfinished upload holds its room. */
export const GEMINI_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 10;
const MAX_METADATA_BYTES = 64 * 1024;
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const UPLOAD_ID = /^[A-Za-z0-9_-]{16,128}$/u;

export type GeminiFilesRoute =
  | { readonly kind: 'start' }
  | { readonly kind: 'chunk'; readonly uploadId: string }
  | { readonly kind: 'list' }
  | { readonly kind: 'get'; readonly name: string }
  | { readonly kind: 'delete'; readonly name: string };

/**
 * The Files route a request names, by its path below the gateway's mount, or
 * undefined for any other path. A path that is a Files path but no route
 * this serves (`files:register`, a download) is refused, not passed on.
 */
export function matchGeminiFilesRoute(method: string, url: URL, pathname: string = url.pathname): GeminiFilesRoute | undefined {
  if (pathname === GEMINI_UPLOAD_PATH) {
    if (method !== 'POST') throw new PublicError('not_found', 'Upload with POST.');
    const uploadId = url.searchParams.get('upload_id');
    if (uploadId === null) return { kind: 'start' };
    if (!UPLOAD_ID.test(uploadId)) throw new PublicError('not_found', 'The upload session is not found or has expired.');
    return { kind: 'chunk', uploadId };
  }
  if (pathname === '/v1/files') {
    if (method === 'GET') return { kind: 'list' };
    throw new PublicError('not_found', `Upload files with POST ${GEMINI_UPLOAD_PATH}.`);
  }
  if (!pathname.startsWith('/v1/files/') && !pathname.startsWith('/v1/files:')) return undefined;
  const id = pathname.slice('/v1/files/'.length);
  if (!pathname.startsWith('/v1/files/') || !FILE_ID.test(id)) throw new PublicError('not_found', 'This gateway serves only uploading, listing, reading and deleting files.');
  if (method === 'GET') return { kind: 'get', name: `files/${id}` };
  if (method === 'DELETE') return { kind: 'delete', name: `files/${id}` };
  throw new PublicError('not_found', 'Read a file with GET or delete it with DELETE.');
}

export interface GeminiFilesContext {
  readonly store: ProviderFileStore;
  readonly ownerKey: string;
  /** The caller's file account; asked only when a route needs Google. */
  readonly account: () => Promise<CompiledProviderFileAccount>;
  /** The URL a caller sends an upload's chunks to, naming its id. */
  readonly uploadUrl: (uploadId: string) => string;
  /** The most bytes one chunk may carry. */
  readonly maxChunkBytes: number;
  readonly now: () => number;
  readonly randomId?: () => string;
  readonly signal?: AbortSignal;
}

function json(body: unknown, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
}

function storeFailure(error: unknown): never {
  if (error instanceof ProviderFileCapacityError) {
    throw new PublicError('request_too_large', 'This key\'s file storage is full: delete files, or wait for them to expire, before uploading more.', { cause: error });
  }
  if (error instanceof ProviderFileStoreUnavailableError) throw new PublicError('provider_unavailable', 'File storage is unavailable; retry with backoff.', { cause: error });
  throw error;
}

async function stored<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) { return storeFailure(error); }
}

/** Google's message when it is safe to repeat: short, and naming no credential signing used. */
async function upstreamMessage(exchange: ProviderFileExchange): Promise<string | undefined> {
  let message: unknown;
  try { message = record(record(JSON.parse(await exchange.response.text()))?.['error'])?.['message']; } catch { return undefined; }
  if (typeof message !== 'string' || message.length === 0 || message.length > 1_000) return undefined;
  const lowered = message.toLowerCase();
  return exchange.secrets.some((secret) => secret.trim() !== '' && lowered.includes(secret.trim().toLowerCase())) ? undefined : message;
}

/**
 * Google's refusal as the gateway's own. A refusal of the gateway's key
 * (401, 403) is the operator's to fix, so the caller hears only that the
 * upstream is unavailable; what Google says about the caller's own request
 * is passed on.
 */
async function upstreamFailure(exchange: ProviderFileExchange): Promise<PublicError> {
  const status = exchange.response.status;
  if (status === 401 || status === 403 || status >= 500 || (status >= 300 && status < 400)) {
    await exchange.response.body?.cancel().catch(() => undefined);
    return new PublicError('provider_unavailable', 'The file store upstream is unavailable; retry with backoff.');
  }
  const message = await upstreamMessage(exchange);
  if (status === 404) return new PublicError('not_found', message ?? 'The file is not found.');
  if (status === 413) return new PublicError('request_too_large', message ?? 'The upload is too large.');
  if (status === 429) return new PublicError('rate_limited', message ?? 'The file store upstream is rate limiting; retry with backoff.');
  return new PublicError('invalid_request', message ?? 'The file store upstream refused the request.');
}

async function exchange(account: CompiledProviderFileAccount, request: Parameters<CompiledProviderFileAccount['send']>[0], signal: AbortSignal | undefined): Promise<ProviderFileExchange> {
  try {
    return await account.send(request, signal);
  } catch (error) {
    if (signal?.aborted === true) throw error;
    throw new PublicError('provider_unavailable', 'The file store upstream is unavailable; retry with backoff.', { cause: error });
  }
}

/** A request body of at most `limit` bytes, or undefined for a longer one. */
async function boundedBytes(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > limit)) {
    await request.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function nonNegativeInteger(value: string | null): number | undefined {
  return value !== null && /^\d{1,15}$/u.test(value) ? Number(value) : undefined;
}

/** The display name a start may set: a file's name is Google's to choose. */
async function startMetadata(request: Request): Promise<{ readonly displayName?: string }> {
  const bytes = await boundedBytes(request, MAX_METADATA_BYTES);
  if (bytes === undefined) throw new PublicError('request_too_large', 'Upload metadata is too large.');
  if (bytes.byteLength === 0) return {};
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new PublicError('invalid_json'); }
  const body = record(value);
  if (body === undefined || Object.keys(body).some((key) => key !== 'file')) throw new PublicError('invalid_request', 'Upload metadata takes only a file object.');
  const file = body['file'] === undefined ? {} : record(body['file']);
  if (file === undefined) throw new PublicError('invalid_request', 'file must be an object.');
  for (const key of Object.keys(file)) {
    if (key === 'name') throw new PublicError('invalid_request', 'file.name is chosen by Google on this gateway; set displayName instead.');
    if (!['displayName', 'mimeType', 'sizeBytes'].includes(key)) throw new PublicError('invalid_request', `file.${key} cannot be set on an upload.`);
  }
  const displayName = file['displayName'];
  if (displayName !== undefined && (typeof displayName !== 'string' || displayName.length > 512)) throw new PublicError('invalid_request', 'file.displayName must be a string of at most 512 characters.');
  return displayName === undefined ? {} : { displayName };
}

/** The upload command a chunk carries, as the words Google's protocol joins. */
function uploadCommand(request: Request): readonly string[] {
  const words = (request.headers.get('x-goog-upload-command') ?? '').toLowerCase().split(',').map((word) => word.trim()).filter(Boolean);
  const command = words.join(', ');
  if (!['upload', 'upload, finalize', 'finalize', 'query', 'cancel'].includes(command)) {
    throw new PublicError('invalid_request', 'X-Goog-Upload-Command must be upload, finalize, "upload, finalize", query or cancel.');
  }
  return words;
}

function fileExpiry(resource: Readonly<Record<string, unknown>>): number | undefined {
  const value = resource['expirationTime'];
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) && at > 0 ? at : undefined;
}

function fileSize(resource: Readonly<Record<string, unknown>>): number | undefined {
  const value = resource['sizeBytes'];
  const size = typeof value === 'string' && /^\d{1,15}$/u.test(value) ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

/** Google's file resource from a response body, or a refusal naming the bad upstream answer. */
async function fileResource(response: Response, wrapped: boolean): Promise<Readonly<Record<string, unknown>>> {
  let value: unknown;
  try { value = JSON.parse(await response.text()); } catch { value = undefined; }
  const resource = wrapped ? record(record(value)?.['file']) : record(value);
  const name = resource?.['name'];
  if (resource === undefined || typeof name !== 'string' || !name.startsWith('files/') || !FILE_ID.test(name.slice('files/'.length))) {
    throw new PublicError('invalid_upstream_response', 'The file store upstream answered with no file.');
  }
  return resource;
}

function sameAccount(account: CompiledProviderFileAccount, owned: { readonly account: string }): boolean {
  return account.account === owned.account;
}

async function start(request: Request, context: GeminiFilesContext): Promise<Response> {
  if (request.headers.get('x-goog-upload-protocol')?.toLowerCase() !== 'resumable' || request.headers.get('x-goog-upload-command')?.toLowerCase() !== 'start') {
    throw new PublicError('invalid_request', 'Start an upload with X-Goog-Upload-Protocol: resumable and X-Goog-Upload-Command: start.');
  }
  const declaredBytes = nonNegativeInteger(request.headers.get('x-goog-upload-header-content-length'));
  if (declaredBytes === undefined || declaredBytes === 0) throw new PublicError('invalid_request', 'X-Goog-Upload-Header-Content-Length must give the file\'s size in bytes.');
  const mimeType = request.headers.get('x-goog-upload-header-content-type');
  const metadata = await startMetadata(request);
  const account = await context.account();
  const uploadId = (context.randomId ?? (() => crypto.randomUUID().replace(/-/gu, '')))();
  const createdAt = context.now();
  const uploadUrl = context.uploadUrl(uploadId);
  await stored(() => context.store.beginUpload({
    ownerKey: context.ownerKey, uploadId, account: account.account,
    declaredBytes, createdAt, expiresAt: createdAt + GEMINI_UPLOAD_TTL_MS,
  }));
  let sessionUrl: string | undefined;
  try {
    const started = await exchange(account, {
      method: 'POST',
      url: `${account.origin}${GEMINI_UPLOAD_PATH}`,
      headers: {
        'content-type': 'application/json',
        'x-goog-upload-protocol': 'resumable',
        'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': String(declaredBytes),
        ...(mimeType === null ? {} : { 'x-goog-upload-header-content-type': mimeType }),
      },
      body: JSON.stringify(metadata.displayName === undefined ? {} : { file: { displayName: metadata.displayName } }),
    }, context.signal);
    if (!started.response.ok) throw await upstreamFailure(started);
    await started.response.body?.cancel().catch(() => undefined);
    const session = started.response.headers.get('x-goog-upload-url');
    const url = session === null ? null : URL.parse(session);
    // A session elsewhere would have the gateway's key signed for another host.
    if (url === null || url.origin !== account.origin) {
      throw new PublicError('invalid_upstream_response', 'The file store upstream answered with no upload session.');
    }
    sessionUrl = url.href;
    context.signal?.throwIfAborted();
    if (!await stored(() => context.store.activateUpload(context.ownerKey, uploadId, url.href))) {
      throw new PublicError('not_found', 'The upload session has expired.');
    }
    const granularity = started.response.headers.get('x-goog-upload-chunk-granularity');
    return new Response(null, {
      status: 200,
      headers: {
        'x-goog-upload-url': uploadUrl,
        'x-goog-upload-status': 'active',
        ...(granularity === null ? {} : { 'x-goog-upload-chunk-granularity': granularity }),
      },
    });
  } catch (error) {
    const cleanup = [context.store.abandonUpload(context.ownerKey, uploadId)];
    if (sessionUrl !== undefined) {
      cleanup.push(account.send({ method: 'POST', url: sessionUrl, headers: { 'x-goog-upload-command': 'cancel' } }, AbortSignal.timeout(3_000))
        .then(({ response }) => response.body?.cancel()));
    }
    await Promise.allSettled(cleanup);
    throw error;
  }
}

async function chunk(uploadId: string, request: Request, context: GeminiFilesContext): Promise<Response> {
  const upload = await stored(() => context.store.getUpload(context.ownerKey, uploadId));
  if (upload === undefined) throw new PublicError('not_found', 'The upload session is not found or has expired.');
  const words = uploadCommand(request);
  const account = await context.account();
  // A key whose account changed since the start cannot finish into the new one.
  if (!sameAccount(account, upload)) {
    throw new PublicError('not_found', 'The upload session is not found or has expired.');
  }
  const command = words.join(', ');
  const carriesBytes = words.includes('upload');
  let offset: number | undefined;
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  if (carriesBytes || words.includes('finalize')) {
    offset = nonNegativeInteger(request.headers.get('x-goog-upload-offset'));
    if (offset === undefined || offset > upload.declaredBytes) throw new PublicError('invalid_request', 'X-Goog-Upload-Offset must be the byte offset of this chunk within the declared size.');
    const room = Math.min(upload.declaredBytes - offset, context.maxChunkBytes);
    bytes = await boundedBytes(request, carriesBytes ? room : 0);
    if (bytes === undefined) {
      throw new PublicError('request_too_large', room < context.maxChunkBytes
        ? 'The chunk runs past the size declared when the upload started.'
        : `Send chunks of at most ${context.maxChunkBytes} bytes.`);
    }
  } else {
    await request.body?.cancel().catch(() => undefined);
  }
  const relayed = await exchange(account, {
    method: 'POST',
    url: upload.sessionUrl,
    headers: { 'x-goog-upload-command': command, ...(offset === undefined ? {} : { 'x-goog-upload-offset': String(offset) }) },
    ...(bytes === undefined ? {} : { body: bytes }),
  }, context.signal);
  const status = relayed.response.headers.get('x-goog-upload-status');
  if (!relayed.response.ok) {
    if (relayed.response.status === 404 || relayed.response.status === 410) await stored(() => context.store.abandonUpload(context.ownerKey, uploadId));
    throw await upstreamFailure(relayed);
  }
  if (command === 'cancel' || status === 'cancelled') {
    await relayed.response.body?.cancel().catch(() => undefined);
    await stored(() => context.store.abandonUpload(context.ownerKey, uploadId));
    return new Response(null, { status: 200, headers: { 'x-goog-upload-status': 'cancelled' } });
  }
  if (status !== 'final') {
    await relayed.response.body?.cancel().catch(() => undefined);
    const received = relayed.response.headers.get('x-goog-upload-size-received');
    return new Response(null, {
      status: 200,
      headers: { 'x-goog-upload-status': status === 'active' ? 'active' : status ?? 'active', ...(received === null ? {} : { 'x-goog-upload-size-received': received }) },
    });
  }
  const resource = await fileResource(relayed.response, true);
  const name = resource['name'] as string;
  const createdAt = context.now();
  const file: StoredProviderFile = {
    ownerKey: context.ownerKey, name, account: upload.account,
    sizeBytes: fileSize(resource) ?? upload.declaredBytes,
    createdAt, expiresAt: fileExpiry(resource) ?? upload.expiresAt, resource,
  };
  if (!await stored(() => context.store.completeUpload(context.ownerKey, uploadId, file))) {
    // A matching name only identifies the same file within the same provider account.
    const recorded = await stored(() => context.store.getFile(context.ownerKey, name));
    if (recorded?.account !== file.account) {
      await exchange(account, { method: 'DELETE', url: `${account.origin}/${GOOGLE_FILES_VERSION}/${name}` }, context.signal)
        .then((deleted) => deleted.response.body?.cancel()).catch(() => undefined);
    }
    throw new PublicError('not_found', 'The upload session is not found or has expired.');
  }
  return json({ file: resource }, { 'x-goog-upload-status': 'final' });
}

async function owned(name: string, context: GeminiFilesContext): Promise<{ readonly file: StoredProviderFile; readonly account: CompiledProviderFileAccount }> {
  const file = await stored(() => context.store.getFile(context.ownerKey, name));
  const notFound = () => new PublicError('not_found', `File ${name.slice('files/'.length)} is not found.`);
  if (file === undefined) throw notFound();
  const account = await context.account();
  if (!sameAccount(account, file)) throw notFound();
  return { file, account };
}

async function get(name: string, context: GeminiFilesContext): Promise<Response> {
  const { file, account } = await owned(name, context);
  const read = await exchange(account, { method: 'GET', url: `${account.origin}/${GOOGLE_FILES_VERSION}/${name}` }, context.signal);
  if (read.response.status === 404) await stored(() => context.store.deleteFile(context.ownerKey, name, account.account));
  if (!read.response.ok) throw await upstreamFailure(read);
  const resource = await fileResource(read.response, false);
  if (resource['name'] !== name) throw new PublicError('invalid_upstream_response', 'The file store upstream answered with another file.');
  await stored(() => context.store.refreshFile({ ...file, resource, expiresAt: fileExpiry(resource) ?? file.expiresAt }));
  return json(resource);
}

async function remove(name: string, context: GeminiFilesContext): Promise<Response> {
  const { account } = await owned(name, context);
  const deleted = await exchange(account, { method: 'DELETE', url: `${account.origin}/${GOOGLE_FILES_VERSION}/${name}` }, context.signal);
  if (!deleted.response.ok && deleted.response.status !== 404) throw await upstreamFailure(deleted);
  await deleted.response.body?.cancel().catch(() => undefined);
  await stored(() => context.store.deleteFile(context.ownerKey, name, account.account));
  return json({});
}

const pageTokenEncoder = new TextEncoder();

function pageTokenKey(account: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', pageTokenEncoder.encode(account), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function pageTokenMessage(ownerKey: string, cursor: string): Uint8Array<ArrayBuffer> {
  return pageTokenEncoder.encode(JSON.stringify(['tokedex-gemini-files-page-v1', ownerKey, cursor]));
}

function readPageToken(value: string) {
  const [, cursor, hex] = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/u.exec(value) ?? [];
  if (cursor === undefined || hex === undefined || decodeProviderFileCursor(cursor) === undefined) return undefined;
  const signature = Uint8Array.from({ length: 32 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
  return { cursor, signature };
}

async function list(url: URL, context: GeminiFilesContext): Promise<Response> {
  const sizeParameter = url.searchParams.get('pageSize');
  const requested = sizeParameter === null ? DEFAULT_PAGE_SIZE : nonNegativeInteger(sizeParameter);
  if (requested === undefined) throw new PublicError('invalid_request', 'pageSize must be a whole number.');
  const pageSize = Math.min(Math.max(requested === 0 ? DEFAULT_PAGE_SIZE : requested, 1), MAX_PROVIDER_FILE_PAGE_SIZE);
  const pageToken = url.searchParams.get('pageToken');
  const token = pageToken ? readPageToken(pageToken) : undefined;
  if (pageToken && token === undefined) throw new PublicError('invalid_request', 'pageToken is invalid.');
  const { account } = await context.account();
  // Use the account fingerprint as a private key for the pagination boundary.
  let key: CryptoKey | undefined;
  if (token !== undefined) {
    key = await pageTokenKey(account);
    if (!await crypto.subtle.verify('HMAC', key, token.signature, pageTokenMessage(context.ownerKey, token.cursor))) {
      throw new PublicError('invalid_request', 'pageToken is invalid.');
    }
  }
  const page = await stored(() => context.store.listFiles(context.ownerKey, { account, pageSize, ...(token === undefined ? {} : { pageToken: token.cursor }) }));
  let nextPageToken: string | undefined;
  if (page.nextPageToken !== undefined) {
    key ??= await pageTokenKey(account);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, pageTokenMessage(context.ownerKey, page.nextPageToken)));
    const hex = Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join('');
    nextPageToken = `${page.nextPageToken}.${hex}`;
  }
  return json({
    ...(page.files.length === 0 ? {} : { files: page.files.map((file) => file.resource) }),
    ...(nextPageToken === undefined ? {} : { nextPageToken }),
  });
}

const FILE_URI_PATH = /^\/v1(?:beta)?\/files\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/u;

/**
 * Refuses file URIs on a reviewed file origin (Gemini Files API URIs) that
 * the caller does not own: the engine's `requestedProviderFileUris` for an
 * inference request, or `nativeProviderFileUris` for a native body such as a
 * Batch item. Every such file sits in a provider project the gateway's key
 * shares among all its callers, so only a file this caller uploaded through
 * the gateway may be named; any other URI on that origin, whatever its
 * spelling, is refused before routing. The store is opened only when a URI
 * is named.
 */
export async function assertOwnedProviderFiles(
  uris: readonly ProviderFileUri[], store: () => ProviderFileStore, ownerKey: string,
  resolveAccount: () => Promise<CompiledProviderFileAccount>,
): Promise<string | undefined> {
  let account: string | undefined;
  for (const { path, url } of uris) {
    const id = FILE_URI_PATH.exec(new URL(url).pathname)?.[1];
    const file = id === undefined ? undefined : await stored(() => store().getFile(ownerKey, `files/${id}`));
    if (file !== undefined) account ??= (await resolveAccount()).account;
    if (file === undefined || file.account !== account) {
      throw new PublicError('permission_denied', `You do not have permission to access the file at ${path}, or it does not exist.`);
    }
  }
  return account;
}

/** Serves one Files route for one authenticated caller. Refusals are thrown as `PublicError`s for the host to encode. */
export async function serveGeminiFiles(route: GeminiFilesRoute, request: Request, context: GeminiFilesContext): Promise<Response> {
  switch (route.kind) {
    case 'start': return start(request, context);
    case 'chunk': return chunk(route.uploadId, request, context);
    case 'list': return list(new URL(request.url), context);
    case 'get': return get(route.name, context);
    case 'delete': return remove(route.name, context);
  }
}
