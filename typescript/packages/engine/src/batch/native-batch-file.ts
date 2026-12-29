import { stringifyBatchJson } from './batch-json.js';
import {
  batchJson,
  batchMultipart,
  batchSegment,
  batchString,
  cleanupRejectedBatchInput,
  isDefiniteBatchRejection,
  NativeBatchResultsUnavailable,
  readBatchObject,
  type NativeBatchHandle,
  type NativeBatchHttp,
  type NativeBatchItem,
  type NativeBatchLifecycle,
  type NativeBatchResults,
} from './native-batch-wire.js';

const PENDING_FILE_BATCH_STATUSES = ['created', 'validating', 'in_progress', 'finalizing', 'cancelling'];

function requestFile(endpoint: string, items: readonly NativeBatchItem[]): string {
  return items.map(({ customId, body }) => stringifyBatchJson({
    custom_id: customId,
    method: 'POST',
    url: endpoint,
    body,
  })).join('\n') + '\n';
}

export async function submitFileBatch(
  http: NativeBatchHttp,
  driverId: 'openai-files' | 'xiaomi-files',
  base: string,
  endpoint: string,
  items: readonly NativeBatchItem[],
  signal?: AbortSignal,
): Promise<NativeBatchHandle> {
  const file = await readBatchObject(await http('POST', `${base}/files`,
    batchMultipart({ purpose: 'batch' }, requestFile(endpoint, items)), signal));
  const fileId = batchString(file.id, 'file.id');
  const fileSegment = batchSegment(fileId);
  let initial: Readonly<Record<string, unknown>>;
  try {
    initial = await readBatchObject(await http('POST', `${base}/batches`, batchJson({
      input_file_id: fileId, endpoint, completion_window: '24h',
      ...(driverId === 'xiaomi-files' ? { name: 'tokedex' } : {}),
    }), signal));
  } catch (error) {
    if (isDefiniteBatchRejection(error)) {
      // Xiaomi documents file expiry but no file deletion endpoint.
      const cleanupPath = driverId === 'openai-files'
        ? `${base}/files/${fileSegment}` : undefined;
      await cleanupRejectedBatchInput(error, http, cleanupPath, signal);
    }
    throw error;
  }
  const id = batchString(initial.id, 'batch.id');
  return { id, initial, ...openFileBatch(http, base, id) };
}

export function openFileBatch(http: NativeBatchHttp, base: string, id: string): NativeBatchLifecycle {
  const path = `${base}/batches/${batchSegment(id)}`;
  const retrieve: NativeBatchHandle['retrieve'] = async (operationSignal) =>
    readBatchObject(await http('GET', path, undefined, operationSignal));

  return {
    retrieve,
    cancel: async (operationSignal) => readBatchObject(await http('POST', `${path}/cancel`, undefined, operationSignal)),
    results: async (operationSignal, file) => {
      const batch = await retrieve(operationSignal);
      const filePath = (value: unknown, field: string) => value == null
        ? undefined
        : `${base}/files/${batchSegment(batchString(value, field))}/content`;
      const outputPath = file === 'errors' ? undefined : filePath(batch.output_file_id, 'batch.output_file_id');
      const errorsPath = file === 'output' ? undefined : filePath(batch.error_file_id, 'batch.error_file_id');
      if (outputPath === undefined && errorsPath === undefined
        && typeof batch.status === 'string' && PENDING_FILE_BATCH_STATUSES.includes(batch.status)) {
        throw new NativeBatchResultsUnavailable('Batch result files are not ready');
      }
      const output = outputPath === undefined ? undefined : await http('GET', outputPath, undefined, operationSignal);
      try {
        const errors = errorsPath === undefined ? undefined : await http('GET', errorsPath, undefined, operationSignal);
        return {
          kind: 'files',
          ...(output === undefined ? {} : { output }),
          ...(errors === undefined ? {} : { errors }),
        };
      } catch (error) {
        await output?.body?.cancel().catch(() => undefined);
        throw error;
      }
    },
  };
}

async function readXaiResults(http: NativeBatchHttp, path: string, signal?: AbortSignal): Promise<NativeBatchResults> {
  const results: unknown[] = [];
  const seenTokens = new Set<string>();
  const query = new URLSearchParams({ limit: '100' });
  for (;;) {
    const page = await readBatchObject(await http('GET', `${path}/results?${query}`, undefined, signal));
    if (!Array.isArray(page.results)) throw new TypeError('Invalid xAI Native Batch results');
    results.push(...page.results);
    if (page.pagination_token == null || page.pagination_token === '') return { kind: 'inline', data: results };
    const token = batchString(page.pagination_token, 'pagination_token');
    if (seenTokens.has(token)) throw new TypeError('xAI Native Batch repeated a pagination token');
    seenTokens.add(token);
    query.set('pagination_token', token);
  }
}

export async function submitXaiBatch(
  http: NativeBatchHttp,
  base: string,
  endpoint: string,
  items: readonly NativeBatchItem[],
  signal?: AbortSignal,
): Promise<NativeBatchHandle> {
  const file = await readBatchObject(await http('POST', `${base}/files`,
    batchMultipart({}, requestFile(endpoint, items)), signal));
  const fileId = batchString(file.id, 'file.id');
  const fileSegment = batchSegment(fileId);
  let initial: Readonly<Record<string, unknown>>;
  try {
    initial = await readBatchObject(await http('POST', `${base}/batches`, batchJson({
      name: 'tokedex', input_file_id: fileId,
    }), signal));
  } catch (error) {
    if (isDefiniteBatchRejection(error)) {
      await cleanupRejectedBatchInput(error, http, `${base}/files/${fileSegment}`, signal);
    }
    throw error;
  }
  const id = batchString(initial.batch_id, 'batch.batch_id');
  return { id, initial, ...openXaiBatch(http, base, id) };
}

export function openXaiBatch(http: NativeBatchHttp, base: string, id: string): NativeBatchLifecycle {
  const path = `${base}/batches/${batchSegment(id)}`;
  return {
    retrieve: async (operationSignal) => readBatchObject(await http('GET', path, undefined, operationSignal)),
    cancel: async (operationSignal) => readBatchObject(await http('POST', `${path}:cancel`, undefined, operationSignal)),
    results: (operationSignal) => readXaiResults(http, path, operationSignal),
  };
}
