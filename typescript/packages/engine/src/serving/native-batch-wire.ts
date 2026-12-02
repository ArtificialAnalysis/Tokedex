import { parseBatchJson, stringifyBatchJson } from './batch-json.js';
import { requestAuthorization, type RequestAuthorizer } from '@tokedex/core/provider-utils';

export type NativeBatchOperation = 'chat.completions' | 'responses' | 'messages' | 'generateContent';

export interface NativeBatchItem {
  readonly customId: string;
  readonly body: Readonly<Record<string, unknown>>;
}

export type NativeBatchHttp = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  init?: { readonly body?: string; readonly contentType?: string },
  signal?: AbortSignal,
) => Promise<Response>;

export type NativeBatchResults =
  | { readonly kind: 'inline'; readonly data: unknown }
  | { readonly kind: 'files'; readonly output?: Response; readonly errors?: Response }
  | { readonly kind: 'downloads'; readonly urls: Readonly<Record<string, string>> };

export type NativeBatchFile = 'output' | 'errors';

export interface NativeBatchLifecycle {
  retrieve(signal?: AbortSignal): Promise<Readonly<Record<string, unknown>>>;
  cancel(signal?: AbortSignal): Promise<Readonly<Record<string, unknown>>>;
  results(signal?: AbortSignal, file?: NativeBatchFile): Promise<NativeBatchResults>;
}

export interface NativeBatchHandle extends NativeBatchLifecycle {
  readonly id: string;
  readonly initial: Readonly<Record<string, unknown>>;
}

export class NativeBatchCancellationUnavailable extends Error {}
export class NativeBatchResultsUnavailable extends Error {}
export class NativeBatchInputError extends TypeError {}

export type NativeBatchDiagnosticReason = 'invalid_request' | 'authentication' | 'permission_denied'
  | 'not_found' | 'rate_limited' | 'unavailable' | 'unknown';

export interface NativeBatchCleanupDiagnostic {
  readonly outcome: 'failed' | 'unsupported';
  readonly kind?: 'http' | 'transport' | 'aborted' | 'timeout' | 'unknown';
  readonly status?: number;
}

/** Bounded, classified metadata for trusted host diagnostics; never provider messages. */
export type NativeBatchDiagnostic =
  | { readonly kind: 'transport' }
  | {
      readonly kind: 'http';
      readonly reason: NativeBatchDiagnosticReason;
      readonly code?: string;
      readonly cleanup?: NativeBatchCleanupDiagnostic;
    };

export class NativeBatchTransportError extends Error {
  readonly diagnostic: NativeBatchDiagnostic = Object.freeze({ kind: 'transport' });
  constructor() {
    super('Native Batch transport failed');
  }
}
export class NativeBatchProviderError extends Error {
  private cleanup: NativeBatchCleanupDiagnostic | undefined;
  private readonly providerCode: string | undefined;
  constructor(readonly status: number, providerCode?: string) {
    super(`Native Batch provider returned HTTP ${status}`);
    this.providerCode = safeProviderCode(providerCode);
  }

  get diagnostic(): NativeBatchDiagnostic {
    return Object.freeze({
      kind: 'http', reason: diagnosticReason(this.status),
      ...(this.providerCode === undefined ? {} : { code: this.providerCode }),
      ...(this.cleanup === undefined ? {} : { cleanup: this.cleanup }),
    });
  }

  recordCleanup(diagnostic: NativeBatchCleanupDiagnostic): void {
    this.cleanup = Object.freeze(diagnostic);
  }
}

function diagnosticReason(status: number): NativeBatchDiagnosticReason {
  if (status === 400 || status === 413 || status === 415 || status === 422) return 'invalid_request';
  if (status === 401) return 'authentication';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'unknown';
}

const SAFE_PROVIDER_CODES = new Set([
  'invalid_dataset', 'invalid_request', 'invalid_request_error', 'invalid_argument',
  'authentication_error', 'unauthenticated', 'permission_denied', 'insufficient_permissions',
  'rate_limit_exceeded', 'rate_limit_error', 'resource_exhausted', 'insufficient_quota',
  'not_found', 'failed_precondition', 'zero_data_retention',
]);

function safeProviderCode(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64) return undefined;
  const code = value.toLowerCase();
  return SAFE_PROVIDER_CODES.has(code) ? code : undefined;
}

async function readProviderCode(response: Response, signal: AbortSignal): Promise<string | undefined> {
  if (response.body === null) return undefined;
  const reader = response.body.getReader();
  const limit = 4096;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopReading: () => void = () => undefined;
  const stopped = new Promise<undefined>((resolve) => { stopReading = () => resolve(undefined); });
  timer = setTimeout(stopReading, 250);
  signal.addEventListener('abort', stopReading, { once: true });
  try {
    signal.throwIfAborted();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const chunk = await Promise.race([reader.read(), stopped]);
      signal.throwIfAborted();
      if (chunk === undefined) return undefined;
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) return undefined;
      chunks.push(chunk.value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    const value: unknown = JSON.parse(new TextDecoder().decode(body));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const error: unknown = (value as Record<string, unknown>).error;
    const fields = error !== null && typeof error === 'object' && !Array.isArray(error)
      ? error as Record<string, unknown> : value as Record<string, unknown>;
    return safeProviderCode(fields.code) ?? safeProviderCode(fields.status) ?? safeProviderCode(fields.type);
  } catch {
    signal.throwIfAborted();
    return undefined;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stopReading);
    void reader.cancel().catch(() => undefined);
  }
}

/** A transport loss, server error or malformed success may conceal a created job. */
export function isDefiniteBatchRejection(error: unknown): error is NativeBatchProviderError {
  return error instanceof NativeBatchProviderError && [400, 401, 403, 404, 405, 413, 415, 422].includes(error.status);
}

export async function cleanupRejectedBatchInput(
  error: NativeBatchProviderError,
  http: NativeBatchHttp,
  path: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (path === undefined) {
    error.recordCleanup({ outcome: 'unsupported' });
    return;
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 5000);
  const cleanupSignal = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal]);
  let onAbort: () => void = () => undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(cleanupSignal.reason);
    cleanupSignal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    cleanupSignal.throwIfAborted();
    // Authorization and body cancellation may ignore the signal. Bound the
    // entire task, while handling late rejections and cancelling late responses.
    const cleanup = (async () => {
      await (await http('DELETE', path, undefined, cleanupSignal)).body?.cancel();
    })();
    await Promise.race([cleanup, interrupted]);
  } catch (cleanupError) {
    // Keep the submission error; cleanup is never a reason to resubmit a paid job.
    error.recordCleanup({
      outcome: 'failed',
      kind: signal?.aborted === true ? 'aborted' : deadline.signal.aborted ? 'timeout' : cleanupError instanceof NativeBatchProviderError ? 'http'
        : cleanupError instanceof NativeBatchTransportError ? 'transport' : 'unknown',
      ...(cleanupError instanceof NativeBatchProviderError ? { status: cleanupError.status } : {}),
    });
  } finally {
    clearTimeout(timer);
    cleanupSignal.removeEventListener('abort', onAbort);
  }
}

export function nativeBatchHttp(
  origin: string,
  headers: Readonly<Record<string, string>>,
  authorize: RequestAuthorizer,
  fetchImpl: typeof fetch,
): NativeBatchHttp {
  return async (method, path, init, signal = new AbortController().signal) => {
    signal.throwIfAborted();
    const url = origin + path;
    const finalHeaders = { ...headers, ...(init?.contentType === undefined ? {} : { 'content-type': init.contentType }) };
    const authorization = requestAuthorization(authorize, origin);
    const authorized = await authorization.headers({
      method, url, headers: finalHeaders, body: init?.body ?? '',
    }, signal);
    signal.throwIfAborted();

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method, headers: authorized, redirect: 'manual', signal,
        ...(init?.body === undefined ? {} : { body: init.body }),
      });
    } catch {
      signal.throwIfAborted();
      throw new NativeBatchTransportError();
    }
    if (!response.ok) {
      const code = await readProviderCode(response, signal);
      signal.throwIfAborted();
      // An allowlisted code can still contain the actual key supplied for this operation.
      const echoesKey = code !== undefined && authorization.secrets.some((secret) => code.includes(secret.trim().toLowerCase()));
      throw new NativeBatchProviderError(response.status, echoesKey ? undefined : code);
    }
    return response;
  };
}

export async function readBatchObject(response: Response): Promise<Readonly<Record<string, unknown>>> {
  let value: unknown;
  try { value = parseBatchJson(await response.text()); } catch { throw new Error('Invalid Native Batch JSON response'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Native Batch response object');
  }
  return Object.freeze(value as Record<string, unknown>);
}

export function batchString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`Invalid Native Batch ${field}`);
  return value;
}

export function batchSegment(value: string): string {
  if (value === '' || value === '.' || value === '..' || /[/\\%\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('Invalid Native Batch resource path');
  }
  return encodeURIComponent(value);
}

export function batchJson(body: unknown): { body: string; contentType: string } {
  return { body: stringifyBatchJson(body), contentType: 'application/json' };
}

export function batchMultipart(fields: Readonly<Record<string, string>>, file: string): { body: string; contentType: string } {
  const boundary = `tokedex-${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="requests.jsonl"\r\nContent-Type: application/jsonl\r\n\r\n${file}\r\n--${boundary}--\r\n`);
  return { body: parts.join(''), contentType: `multipart/form-data; boundary=${boundary}` };
}
