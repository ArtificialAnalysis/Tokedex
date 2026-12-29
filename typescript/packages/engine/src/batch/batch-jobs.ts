import type { CompiledBatchContext } from '../host/execution-context.js';
import { WEB_SEARCH_UNSUPPORTED, CompiledGroupError, CompiledProviderExcludedError, CompiledProviderNotServedError } from '../groups/compiled-group-errors.js';
import { PROVIDER_PIN_HEADER, ProviderPinError } from '../groups/provider-pin.js';
import type { CompiledEngine } from '../engine.js';
import { BATCH_CLIENT_DIALECTS, BATCH_RECEIPT_TTL_MS, openBatchReceipt, sealBatchReceipt } from './batch-receipt.js';
import type { CompiledBatchSubmission } from './native-batch.js';
import { NativeBatchCancellationUnavailable, NativeBatchInputError, NativeBatchProviderError, NativeBatchResultsUnavailable } from './native-batch-wire.js';

export class BatchJobUnavailable extends Error {}
export class BatchFileUnavailable extends Error {}
export class BatchReceiptSealError extends Error {}

/** The public Batch failure shared by embedded clients and HTTP hosts. */
export function classifyBatchFailure(error: unknown, creating: boolean): {
  status: number; code: string; message: string;
  /** For a refused provider pin: the request field it names, and the providers that can serve. */
  param?: string; providers?: readonly string[];
} {
  if (error instanceof CompiledGroupError && error.kind === 'NotFound' && creating) {
    return { status: 404, code: 'model_not_found', message: 'The requested model is unavailable.' };
  }
  if (error instanceof BatchJobUnavailable
    || (error instanceof CompiledGroupError && error.kind === 'NotFound')
    || (error instanceof NativeBatchProviderError && error.status === 404 && !creating)) {
    return { status: 404, code: 'batch_not_found', message: 'The Batch job is unavailable.' };
  }
  if (error instanceof BatchFileUnavailable) return { status: 404, code: 'batch_file_unavailable', message: 'The requested Batch result file is unavailable.' };
  if (error instanceof NativeBatchInputError) return { status: 400, code: 'invalid_request', message: error.message };
  if (error instanceof NativeBatchCancellationUnavailable) return { status: 501, code: 'batch_cancel_unavailable', message: 'The provider does not support cancelling this Batch job.' };
  if (error instanceof NativeBatchResultsUnavailable) return { status: 409, code: 'batch_results_unavailable', message: 'Batch results are unavailable.' };
  if (error instanceof CompiledProviderExcludedError) return { status: 403, code: 'permission_denied', message: 'The requested model is not available to this key.' };
  if (error instanceof CompiledProviderNotServedError) return { status: 422, code: 'provider_not_served', message: error.message, param: PROVIDER_PIN_HEADER, providers: error.providers };
  if (error instanceof ProviderPinError) return { status: 400, code: 'invalid_request', message: error.message, param: error.param };
  if (error instanceof CompiledGroupError && error.kind === 'UnsupportedRequest') {
    if (error.publicReason === 'web-search-unsupported') return { status: 422, code: 'unsupported', message: WEB_SEARCH_UNSUPPORTED };
    return { status: 400, code: 'batch_unsupported', message: 'No available deployment supports Batch for this request.' };
  }
  return { status: 502, code: 'batch_provider_error', message: 'The Batch request could not be completed.' };
}

interface BatchAddressedSubmission extends CompiledBatchSubmission {
  readonly model: string;
  readonly clientDialectId?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeSubmission(value: unknown): BatchAddressedSubmission {
  if (!record(value) || typeof value.model !== 'string' || !value.model.trim() || value.model.length > 512
      || typeof value.operation !== 'string' || !Object.hasOwn(BATCH_CLIENT_DIALECTS, value.operation)
      || (value.clientDialectId !== undefined && (typeof value.clientDialectId !== 'string' || !value.clientDialectId.trim() || value.clientDialectId.length > 128))
      || !Array.isArray(value.items) || !value.items.every((item: unknown) =>
        record(item) && typeof item.customId === 'string' && record(item.body))) {
    throw new NativeBatchInputError('Batch requires a model, native operation, and items with customId and body.');
  }
  return {
    model: value.model,
    operation: value.operation as CompiledBatchSubmission['operation'],
    items: value.items as BatchAddressedSubmission['items'],
    ...(value.clientDialectId === undefined ? {} : { clientDialectId: value.clientDialectId }),
  };
}

/** Native provider jobs bound to one tenant and receipt owner. Hosts supply the key and frame results. */
export class OwnedBatchJobs {
  constructor(
    private readonly engine: Pick<CompiledEngine, 'submitBatch' | 'reopenBatch'>,
    private readonly tenantId: string,
    private readonly receiptKey: () => Promise<CryptoKey>,
    private readonly receiptContext: Uint8Array<ArrayBuffer>,
    private readonly now: () => number,
  ) {}

  async create(input: unknown, context: CompiledBatchContext) {
    const { model, clientDialectId, ...submission } = decodeSubmission(input);
    const key = await this.receiptKey();
    const job = await this.engine.submitBatch({
      tenantId: this.tenantId, publicModelId: model, clientDialectId: clientDialectId ?? BATCH_CLIENT_DIALECTS[submission.operation],
    }, submission, context);
    try {
      const id = await sealBatchReceipt(key, this.receiptContext, { locator: job.locator, expiresAt: this.now() + BATCH_RECEIPT_TTL_MS });
      return { id, native: job.initial };
    } catch (cause) {
      throw new BatchReceiptSealError('Could not seal Batch receipt', { cause });
    }
  }

  private async locator(id: string) {
    if (!/^[A-Za-z0-9_-]{1,8192}$/u.test(id)) throw new BatchJobUnavailable();
    const locator = await openBatchReceipt(await this.receiptKey(), this.receiptContext, id, this.now());
    if (!locator) throw new BatchJobUnavailable();
    return locator;
  }

  async job(action: 'retrieve' | 'cancel', id: string, context: CompiledBatchContext) {
    const job = await this.engine.reopenBatch(await this.locator(id), context);
    return { id, native: await job[action](context.signal) };
  }

  async results(id: string, file: string, context: CompiledBatchContext) {
    const locator = await this.locator(id);
    if (file !== 'output' && file !== 'errors') throw new NativeBatchInputError('Batch file must be output or errors.');
    const job = await this.engine.reopenBatch(locator, context);
    const result = await job.results(context.signal, file);
    if (result.kind !== 'files') return result;
    const response = result[file];
    if (!response) throw new BatchFileUnavailable();
    return { kind: 'file' as const, response };
  }
}
