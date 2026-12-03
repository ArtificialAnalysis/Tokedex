import {
  NativeBatchProviderError,
  NativeBatchTransportError,
  type CompiledBatchContext,
  classifyBatchFailure, stringifyBatchJson, BatchReceiptSealError, OwnedBatchJobs, batchReceiptKey, batchReceiptContext,
  type CompiledEngine,
  type NativeBatchDiagnostic,
} from '@tokedex/engine';

export type HttpBatchRoute = { readonly kind: 'create' } | {
  readonly kind: 'retrieve' | 'cancel' | 'results';
  readonly id: string;
};

export type HttpBatchFailure =
  | { readonly stage: 'receipt_key' | 'receipt_seal' | 'transport' | 'execution' }
  | { readonly stage: 'provider_http'; readonly providerStatus: number; readonly diagnostic: NativeBatchDiagnostic };

export function matchHttpBatchRoute(method: string, path: string): HttpBatchRoute | undefined {
  if (method === 'POST' && path === '/v1/batches') return { kind: 'create' };
  const match = /^\/v1\/batches\/([A-Za-z0-9_-]{1,8192})(?:\/(cancel|results))?$/u.exec(path);
  if (match?.[1] === undefined) return undefined;
  const [, id, action] = match;
  if (method === 'POST' && action === 'cancel') return { kind: 'cancel', id };
  if (method === 'GET' && action !== 'cancel') return { kind: action === 'results' ? 'results' : 'retrieve', id };
  return undefined;
}

const CACHE_HEADERS = { 'cache-control': 'no-store' };
interface HttpBatchOptions extends CompiledBatchContext {
  readonly route: HttpBatchRoute;
  readonly engine: Pick<CompiledEngine, 'submitBatch' | 'reopenBatch'>;
  readonly body?: unknown;
  readonly file?: string | null;
  readonly tenantId: string;
  readonly ownerKey: string;
  /** Stable, high-entropy host secret. The Batch key is derived separately. */
  readonly receiptSecret: string;
  /** Reports only classified diagnostic metadata and provider HTTP status to the host. */
  readonly onFailure?: (diagnostic: HttpBatchFailure) => void;
  readonly now?: () => number;
}

function json(data: unknown, status = 200): Response {
  return new Response(stringifyBatchJson(data), { status, headers: { ...CACHE_HEADERS, 'content-type': 'application/json' } });
}

function problem(status: number, code: string, message: string, extras: { readonly param?: string; readonly providers?: readonly string[] } = {}): Response {
  return json({ error: { code, message, ...(extras.param === undefined ? {} : { param: extras.param }), ...(extras.providers === undefined ? {} : { providers: extras.providers }) } }, status);
}

function reportFailure(options: HttpBatchOptions, diagnostic: HttpBatchFailure): void {
  try { options.onFailure?.(diagnostic); } catch { /* Telemetry must not change the response. */ }
}

/** Shared API framing. Hosts authenticate and bound request bodies before calling this. */
export async function serveHttpBatch(options: HttpBatchOptions): Promise<Response> {
  const { engine, route, tenantId, signal, exposureScope, excludedProviders, providerConfinement, providerOrder } = options;
  const context = {
    ...(options.credentialScope === undefined ? {} : { credentialScope: options.credentialScope }),
    ...(options.providerFileAccount === undefined ? {} : { providerFileAccount: options.providerFileAccount }),
    ...(signal === undefined ? {} : { signal }),
    ...(exposureScope === undefined ? {} : { exposureScope }),
    ...(excludedProviders === undefined ? {} : { excludedProviders }),
    ...(providerConfinement === undefined ? {} : { providerConfinement }),
    // Only a submission routes, so only `create` reads the caller's order.
    ...(providerOrder === undefined || route.kind !== 'create' ? {} : { providerOrder }),
    ...(options.onBatchDispatch === undefined ? {} : { onBatchDispatch: options.onBatchDispatch }),
  };
  let stage: 'receipt_key' | 'execution' = 'receipt_key';
  try {
    const key = await batchReceiptKey(options.receiptSecret);
    stage = 'execution';
    const jobs = new OwnedBatchJobs(engine, tenantId, () => Promise.resolve(key), batchReceiptContext(options), options.now ?? Date.now);
    if (route.kind === 'create') return json(await jobs.create(options.body, context), 201);
    if (route.kind !== 'results') return json(await jobs.job(route.kind, route.id, context));
    const result = await jobs.results(route.id, options.file ?? 'output', context);
    if (result.kind !== 'file') return json(result);
    return new Response(result.response.body, { headers: { ...CACHE_HEADERS, 'content-type': 'application/x-ndjson' } });
  } catch (error) {
    const { status, code, message, ...extras } = classifyBatchFailure(error, route.kind === 'create');
    if (error instanceof NativeBatchProviderError) {
      reportFailure(options, { stage: 'provider_http', providerStatus: error.status, diagnostic: error.diagnostic });
    } else if (code === 'batch_provider_error') {
      reportFailure(options, { stage: error instanceof NativeBatchTransportError ? 'transport' : error instanceof BatchReceiptSealError ? 'receipt_seal' : stage });
    }
    return problem(status, code, message, extras);
  }
}

export * from './gemini-files.js';
