import {
  classifyBatchFailure, parseBatchJson, OwnedBatchJobs, batchReceiptContext, batchReceiptKey, requestProviderLayer,
  type CompiledBatchOptions, type CompiledBatchSubmission, type CompiledEngine,
} from '@tokedex/engine';
import type { GatewayConnection } from './gateway.js';
import { callProviderPin, callerPinError } from './provider-pin.js';
import { callProviderOrder } from './provider-order.js';

/** A job to submit to a router's native Batch API. */
export interface HttpBatchSubmission extends CompiledBatchSubmission {
  /** The public model to serve the job. */
  readonly model: string;
  /** The public dialect the model is published under, when it isn't the operation's default. */
  readonly clientDialectId?: string;
}

/** A submitted job. */
export interface HttpBatchJob {
  /** The opaque router job ID. Keep it: it's the only way back to this job. */
  readonly id: string;
  /** The provider's native response, with its status and result metadata. */
  readonly native: Readonly<Record<string, unknown>>;
}

/** A job's results, in the form its provider returns them. */
export type HttpBatchResult =
  | { readonly kind: 'file'; readonly response: Response }
  | { readonly kind: 'inline'; readonly data: unknown }
  | { readonly kind: 'downloads'; readonly urls: Readonly<Record<string, string>> };

/** Stable receipt identity and provider-specific service settings for embedded Batch jobs. */
export interface RouterBatchOptions extends CompiledBatchOptions {
  /** Stable high-entropy receipt encryption secret. Overrides TOKEDEX_BATCH_RECEIPT_SECRET and the local per-user key. */
  readonly receiptSecret?: string;
  /** Owner of receipts for this tenant. Defaults to embedded. */
  readonly ownerKey?: string;
}

/** Options for one Batch request. */
export interface BatchCallOptions {
  /** Cancels the request. */
  readonly signal?: AbortSignal;
  /**
   * On `create`: the providers allowed to serve the job, overriding the
   * embedded Router's default. Reading a job back follows its deployment.
   */
  readonly providers?: readonly string[];
  /**
   * On `create`: the providers to try first for the job, as a call's
   * `providerOrder` option. It replaces the Router's `providerOrder` for the
   * submission's model.
   */
  readonly providerOrder?: readonly string[];
}

/** Options for reading a job's results. */
export interface BatchResultOptions extends BatchCallOptions {
  /** The result file to read. Defaults to the output file. */
  readonly file?: 'output' | 'errors';
}

/** Native Batch jobs on this Router. */
export interface RouterBatches {
  /** Submit a job. Repeating a submission can create another upstream job. */
  create(input: HttpBatchSubmission, options?: BatchCallOptions): Promise<HttpBatchJob>;
  /** Read a job's current status from its provider. */
  retrieve(id: string, options?: BatchCallOptions): Promise<HttpBatchJob>;
  /** Request cancellation of an active job. */
  cancel(id: string, options?: BatchCallOptions): Promise<HttpBatchJob>;
  /** Read a job's results as a file stream, inline data or download links. */
  results(id: string, options?: BatchResultOptions): Promise<HttpBatchResult>;
}

/** A Batch HTTP error or an invalid Batch response, with its HTTP status. */
export class BatchClientError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'BatchClientError';
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jobPath(id: string): string {
  if (id === '' || id === '.' || id === '..' || /[/\\]/u.test(id)) throw new TypeError('Invalid Batch job ID');
  return `/${encodeURIComponent(id)}`;
}

async function readJob(response: Response): Promise<HttpBatchJob> {
  const value = await readJson(response, 'Invalid Batch job response');
  if (record(value) && typeof value.id === 'string' && record(value.native)) return { id: value.id, native: value.native };
  throw new BatchClientError(response.status, 'Invalid Batch job response');
}

async function readJson(response: Response, message: string): Promise<unknown> {
  const body = await response.text();
  try {
    return parseBatchJson(body);
  } catch (error) {
    if (error instanceof SyntaxError) throw new BatchClientError(response.status, message);
    throw error;
  }
}

async function readResults(response: Response): Promise<HttpBatchResult> {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType === 'application/x-ndjson') return { kind: 'file', response };
  const value = await readJson(response, 'Invalid Batch results response');
  if (record(value)) {
    if (value.kind === 'inline' && Object.hasOwn(value, 'data')) return { kind: 'inline', data: value.data };
    if (value.kind === 'downloads' && record(value.urls) && Object.values(value.urls).every((url) => typeof url === 'string')) {
      return { kind: 'downloads', urls: value.urls as Record<string, string> };
    }
  }
  throw new BatchClientError(response.status, 'Invalid Batch results response');
}

/** Bind Batch lifecycle calls to the Router's HTTP transport. */
export function gatewayBatches(http: GatewayConnection): RouterBatches {
  const request = (method: 'GET' | 'POST', path: string, signal?: AbortSignal, body?: HttpBatchSubmission, routing?: Pick<BatchCallOptions, 'providers' | 'providerOrder'>) =>
    http.request(method, '/v1/batches' + path, signal, body, routing === undefined ? undefined : {
      ...(routing.providers === undefined ? {} : { providers: routing.providers }),
      ...(routing.providerOrder === undefined ? {} : { providerOrder: routing.providerOrder }),
    }, BatchClientError);
  return {
    create: (input, options) => http.guard(async () => readJob(await request('POST', '', options?.signal, input, options))),
    retrieve: (id, options) => http.guard(async () => readJob(await request('GET', jobPath(id), options?.signal))),
    cancel: (id, options) => http.guard(async () => readJob(await request('POST', `${jobPath(id)}/cancel`, options?.signal))),
    results: (id, options) => http.guard(async () => {
      const query = options?.file === undefined ? '' : `?${new URLSearchParams({ file: options.file })}`;
      return readResults(await request('GET', `${jobPath(id)}/results${query}`, options?.signal));
    }),
  };
}

async function embeddedCall<T>(creating: boolean, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  try { return await run(); } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof BatchClientError) throw error;
    // A refused pin is the error any other call raises, as a gateway's Batch refusal is.
    const pinned = callerPinError(error);
    if (pinned !== error) throw pinned;
    const { status, code, message } = classifyBatchFailure(error, creating);
    throw new BatchClientError(status, message, code);
  }
}

/** Bind Batch lifecycle calls to the compiled engine and a stable receipt owner. */
export function embeddedBatches(
  engine: Pick<CompiledEngine, 'submitBatch' | 'reopenBatch'>,
  tenantId: string,
  options: RouterBatchOptions,
  now: () => number,
  routerOrder: ReadonlyMap<string, readonly string[]> = new Map(),
  routerProviders?: readonly string[],
): RouterBatches {
  const ownerKey = options.ownerKey ?? 'embedded';
  if (!ownerKey.trim()) throw new TypeError('Batch ownerKey must be a nonempty string');
  const context = batchReceiptContext({ tenantId, ownerKey }, 'tokedex/sdk-batch/v1');
  let key: Promise<CryptoKey> | undefined;
  const receiptKey = () => key ??= (async () => {
    const environment = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    const explicit = options.receiptSecret ?? environment?.TOKEDEX_BATCH_RECEIPT_SECRET;
    if (explicit === '') throw new BatchClientError(503, 'Batch receiptSecret must be nonempty');
    if (explicit !== undefined) return batchReceiptKey(explicit);
    try {
      const { localBatchReceiptSecret } = await import('./batch-receipt-key.js');
      return await batchReceiptKey(await localBatchReceiptSecret());
    } catch {
      throw new BatchClientError(503, 'Cannot use the local Batch receipt key. Check state directory permissions or set TOKEDEX_BATCH_RECEIPT_SECRET.');
    }
  })().catch((error: unknown) => { key = undefined; throw error; });
  const jobs = new OwnedBatchJobs(engine, tenantId, receiptKey, context, now);
  return {
    create: async ({ ...submission }, { providers, providerOrder, ...call } = {}) => {
      // A malformed pin or order is the caller's TypeError, before anything is read or sent.
      const pin = providers === undefined ? routerProviders : callProviderPin(providers, undefined);
      const order = callProviderOrder(providerOrder, undefined) ?? (typeof submission.model === 'string' ? routerOrder.get(submission.model) : undefined);
      return embeddedCall(true, call.signal, () => jobs.create(submission, {
        ...call,
        ...(pin === undefined ? {} : { providerConfinement: [requestProviderLayer(pin)] }),
        ...(order === undefined ? {} : { providerOrder: order }),
      }));
    },
    retrieve: (id, call = {}) => embeddedCall(false, call.signal, () => jobs.job('retrieve', id, call)),
    cancel: (id, call = {}) => embeddedCall(false, call.signal, () => jobs.job('cancel', id, call)),
    results: (id, call = {}) => embeddedCall(false, call.signal, async () => {
      const result = await jobs.results(id, call.file ?? 'output', call);
      if (result.kind !== 'file') return result;
      return { kind: 'file', response: new Response(result.response.body, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } }) };
    }),
  };
}
