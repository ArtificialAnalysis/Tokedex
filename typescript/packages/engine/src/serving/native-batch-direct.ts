import { stringifyBatchJson } from './batch-json.js';
import {
  batchJson,
  batchMultipart,
  batchSegment,
  batchString,
  cleanupRejectedBatchInput,
  isDefiniteBatchRejection,
  NativeBatchCancellationUnavailable,
  NativeBatchInputError,
  NativeBatchResultsUnavailable,
  readBatchObject,
  type NativeBatchHandle,
  type NativeBatchHttp,
  type NativeBatchItem,
  type NativeBatchLifecycle,
} from './native-batch-wire.js';

function batchRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

const messagesCollection = (basePath: string) => `${basePath}/messages/batches`;

export async function submitAnthropicBatch(
  http: NativeBatchHttp,
  basePath: string,
  items: readonly NativeBatchItem[],
  signal?: AbortSignal,
): Promise<NativeBatchHandle> {
  const requests = items.map(({ customId, body }) => {
    if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(customId)) throw new NativeBatchInputError('Invalid Anthropic Batch custom ID');
    return { custom_id: customId, params: body };
  });
  const initial = await readBatchObject(await http('POST', messagesCollection(basePath), batchJson({ requests }), signal));
  const id = batchString(initial.id, 'Anthropic Batch ID');
  return { id, initial, ...openAnthropicBatch(http, basePath, id) };
}

export function openAnthropicBatch(http: NativeBatchHttp, basePath: string, id: string): NativeBatchLifecycle {
  const path = `${messagesCollection(basePath)}/${batchSegment(id)}`;
  return {
    retrieve: async (signal) => readBatchObject(await http('GET', path, undefined, signal)),
    cancel: async (signal) => readBatchObject(await http('POST', `${path}/cancel`, undefined, signal)),
    results: async (signal, file) => file === 'errors'
      ? { kind: 'files' }
      : { kind: 'files', output: await http('GET', `${path}/results`, undefined, signal) },
  };
}

export async function submitGoogleBatch(
  http: NativeBatchHttp,
  basePath: string,
  model: string,
  items: readonly NativeBatchItem[],
  signal?: AbortSignal,
): Promise<NativeBatchHandle> {
  const modelId = model.replace(/^models\//u, '');
  if (modelId.includes('/')) throw new TypeError('Invalid Google Batch model ID');
  const requests = items.map(({ customId, body }) => ({ request: body, metadata: { key: customId } }));
  const payload = batchJson({ batch: { displayName: 'tokedex-batch', inputConfig: { requests: { requests } } } });
  const initial = await readBatchObject(await http('POST', `${basePath}/models/${batchSegment(modelId)}:batchGenerateContent`, payload, signal));
  const id = batchString(initial.name, 'Google Batch name');
  return { id, initial, ...openGoogleBatch(http, basePath, id) };
}

export function openGoogleBatch(http: NativeBatchHttp, basePath: string, id: string): NativeBatchLifecycle {
  const match = /^batches\/([^/]+)$/u.exec(id);
  if (match?.[1] === undefined) throw new TypeError('Invalid Google Batch name');
  const path = `${basePath}/batches/${batchSegment(match[1])}`;
  const retrieve: NativeBatchHandle['retrieve'] = async (signal) => readBatchObject(await http('GET', path, undefined, signal));
  return {
    retrieve,
    cancel: async (signal) => {
      const response = await http('POST', `${path}:cancel`, batchJson({}), signal);
      await response.body?.cancel();
      return {};
    },
    results: async (signal) => {
      const job = await retrieve(signal);
      const response = batchRecord(job.response);
      const inline = batchRecord(response?.inlinedResponses)?.inlinedResponses;
      if (!Array.isArray(inline)) throw new NativeBatchResultsUnavailable('Google Batch inline results are unavailable');
      return { kind: 'inline', data: inline };
    },
  };
}

export async function submitFireworksBatch(
  http: NativeBatchHttp,
  basePath: string,
  accountId: string,
  model: string,
  items: readonly NativeBatchItem[],
  signal?: AbortSignal,
): Promise<NativeBatchHandle> {
  if (!/^[a-zA-Z0-9_-]+$/u.test(accountId)) throw new TypeError('Invalid Fireworks Batch account ID');
  if (!/^accounts\/[a-zA-Z0-9_-]+\/models\/[a-zA-Z0-9_.-]+$/u.test(model)) throw new TypeError('Invalid Fireworks Batch model name');
  const file = items.map(({ customId, body }) => {
    // Fireworks selects the model at job level. Dataset rows carry only inference parameters.
    const { model: _model, ...parameters } = body;
    if (Array.isArray(parameters.messages) === Array.isArray(parameters.prompt_token_ids)) {
      throw new NativeBatchInputError('Fireworks Batch rows require exactly one of messages or prompt_token_ids');
    }
    return stringifyBatchJson({ custom_id: customId, body: parameters });
  }).join('\n') + '\n';
  const account = `accounts/${accountId}`;
  const idSuffix = crypto.randomUUID();
  const jobId = `tokedex-${idSuffix}`;
  const inputId = `${jobId}-input`;
  const outputId = `${jobId}-output`;
  const datasetCollection = `${basePath}/${account}/datasets`;
  const jobCollection = `${basePath}/${account}/batchInferenceJobs`;
  const jobBody = batchJson({ model, inputDatasetId: `${account}/datasets/${inputId}`, outputDatasetId: `${account}/datasets/${outputId}` });
  const upload = batchMultipart({}, file);
  await (await http('POST', datasetCollection, batchJson({ datasetId: inputId, dataset: { userUploaded: {}, exampleCount: String(items.length) } }), signal)).body?.cancel();
  let initial: Readonly<Record<string, unknown>>;
  try {
    await (await http('POST', `${datasetCollection}/${inputId}:upload`, upload, signal)).body?.cancel();
    initial = await readBatchObject(await http('POST', `${jobCollection}?batchInferenceJobId=${jobId}`, jobBody, signal));
  } catch (error) {
    if (isDefiniteBatchRejection(error)) {
      await cleanupRejectedBatchInput(error, http, `${datasetCollection}/${inputId}`, signal);
    }
    throw error;
  }
  const id = batchString(initial.name, 'Fireworks Batch name');
  if (id !== `${account}/batchInferenceJobs/${jobId}`) throw new TypeError('Unexpected Fireworks Batch name');
  return { id, initial, ...openFireworksBatch(http, basePath, accountId, id) };
}

export function openFireworksBatch(http: NativeBatchHttp, basePath: string, accountId: string, id: string): NativeBatchLifecycle {
  const account = `accounts/${accountId}`;
  const prefix = `${account}/batchInferenceJobs/`;
  if (!id.startsWith(prefix)) throw new TypeError('Unexpected Fireworks Batch name');
  const jobId = batchSegment(id.slice(prefix.length));
  const path = `${basePath}/${prefix}${jobId}`;
  return {
    retrieve: async (signal) => readBatchObject(await http('GET', path, undefined, signal)),
    cancel: async () => { throw new NativeBatchCancellationUnavailable('Fireworks Batch does not support cancellation'); },
    results: async (signal) => {
      const results = await readBatchObject(await http('GET', `${basePath}/${account}/datasets/${jobId}-output:getDownloadEndpoint`, undefined, signal));
      const links = batchRecord(results.filenameToSignedUrls);
      if (links === undefined || Object.keys(links).length === 0) throw new NativeBatchResultsUnavailable('Fireworks Batch result files are unavailable');
      const urls = Object.fromEntries(Object.entries(links).map(([filename, value]) => {
        const link = batchString(value, 'Fireworks Batch download URL');
        if (!URL.canParse(link)) throw new TypeError('Invalid Fireworks Batch download URL');
        const url = new URL(link);
        if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw new TypeError('Invalid Fireworks Batch download URL');
        return [filename, link];
      }));
      return { kind: 'downloads', urls };
    },
  };
}
