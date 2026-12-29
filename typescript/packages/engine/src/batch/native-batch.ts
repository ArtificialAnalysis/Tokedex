import { parseBatchJson, stringifyBatchJson } from './batch-json.js';
import type { CompiledDeployment, CompiledOperationContract } from '@tokedex/provider-configuration';
import type { RequestAuthorizer } from '@tokedex/core/provider-utils';
import type { TenantEndpoint } from '@tokedex/provider-configuration/tenant-slots';
import type { CompiledPublicAddress } from '../host/execution-context.js';
import { openAnthropicBatch, openFireworksBatch, openGoogleBatch, submitAnthropicBatch, submitFireworksBatch, submitGoogleBatch } from './native-batch-direct.js';
import { openFileBatch, openXaiBatch, submitFileBatch, submitXaiBatch } from './native-batch-file.js';
import { nativeBatchHttp, NativeBatchInputError, type NativeBatchHandle, type NativeBatchHttp, type NativeBatchItem, type NativeBatchLifecycle, type NativeBatchOperation } from './native-batch-wire.js';

export interface CompiledBatchSubmission {
  /** Native provider request format shared by every item in the job. */
  readonly operation: NativeBatchOperation;
  /** Each body contains native inference parameters. The engine supplies the selected model. */
  readonly items: readonly NativeBatchItem[];
}

export interface CompiledBatchJob extends NativeBatchHandle {
  readonly deploymentId: string;
  readonly locator: CompiledBatchLocator;
}

/** Trusted host data. Protect it from clients before using it to reopen a job. */
export interface CompiledBatchLocator {
  readonly address: CompiledPublicAddress;
  readonly operation: NativeBatchOperation;
  readonly deploymentId: string;
  readonly upstreamId: string;
  readonly binding: string;
}

/** Trusted embedder configuration for providers with a separate batch service. */
export interface CompiledBatchOptions {
  /** The account that owns the input and output datasets. */
  readonly fireworksAccountId?: string;
  /** Regional Batch service URL shown in the Xiaomi account console. */
  readonly xiaomiBatchOrigin?: string;
}

/** Discovery only: reviewed upstream support is distinct from local readiness. */
export interface CompiledBatchCapability {
  readonly operation: NativeBatchOperation;
  readonly status: 'supported' | 'unsupported' | 'unverified';
  readonly available: boolean;
  readonly unavailableReason?: 'unsupported' | 'unverified' | 'disabled' | 'wire-binding-unavailable' | 'batch-configuration-unavailable' | 'credentials-unavailable';
}

const NATIVE_OPERATIONS = {
  'chat.completions': 'openai.chat-completions.create',
  responses: 'openai.responses.create',
  messages: 'anthropic.messages.create',
  generateContent: 'google.generate-content.create',
} as const;

export function nativeBatchOperation(operation: CompiledOperationContract): NativeBatchOperation | undefined {
  return (Object.keys(NATIVE_OPERATIONS) as NativeBatchOperation[]).find((format) => NATIVE_OPERATIONS[format] === operation.nativeOperationId);
}

/** Uses the same driver admission as execution, without resolving a secret or making a request. */
export function nativeBatchCapability(
  deployment: CompiledDeployment,
  operation: CompiledOperationContract,
  options: CompiledBatchOptions | undefined,
): CompiledBatchCapability | undefined {
  const format = nativeBatchOperation(operation);
  if (format === undefined) return undefined;
  const status = deployment.nativeBatch?.status ?? 'unverified';
  const unavailableReason = !deployment.enabled ? 'disabled'
    : status !== 'supported' ? status
    : deployment.wireModelId !== undefined && deployment.wireModelId !== deployment.upstreamModelId ? 'wire-binding-unavailable'
    : nativeBatchDriver(deployment, operation, format, options) === undefined ? 'batch-configuration-unavailable'
    : undefined;
  return Object.freeze({ operation: format, status, available: unavailableReason === undefined, ...(unavailableReason === undefined ? {} : { unavailableReason }) });
}

// Batch bypasses inference admission. No batch contract verifies search yet.
// Inspect only native carriers, never user text, function names or schemas.
export function requestsBatchSearch({ body }: NativeBatchItem): boolean {
  const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  const search = (value: unknown): boolean => record(value) && (
    (typeof value.type === 'string' && /^web_search(?:_|$)/u.test(value.type))
    || value.googleSearch != null || value.google_search != null || value.googleSearchRetrieval != null || value.google_search_retrieval != null
    || (value.type === 'server_tool_use' && value.name === 'web_search')
    || ((value.type === 'namespace' || value.type === 'allowed_tools' || value.type === 'tool_search' || value.type === 'deferred')
      && ((Array.isArray(value.tools) && value.tools.some(search))
        || (record(value.config) && Array.isArray(value.config.tools) && value.config.tools.some(search))))
    || ((value.type === 'additional_tools' || value.type === 'tool_search_output')
      && Array.isArray(value.tools) && value.tools.some(search))
  );
  return body.web_search_options != null || search(body.tool_choice)
    || (Array.isArray(body.tools) && body.tools.some(search))
    || (Array.isArray(body.input) && body.input.some(search))
    || (Array.isArray(body.instructions) && body.instructions.some(search))
    || (Array.isArray(body.messages) && body.messages.some((message: unknown) =>
      record(message) && Array.isArray(message.content) && message.content.some(search)));
}

export function snapshotBatchItems(format: NativeBatchOperation, items: readonly NativeBatchItem[]): readonly NativeBatchItem[] {
  if (!Object.hasOwn(NATIVE_OPERATIONS, format)) throw new NativeBatchInputError('Invalid Native Batch operation');
  if (!Array.isArray(items) || items.length === 0) throw new NativeBatchInputError('Native Batch requires at least one item');
  const ids = new Set<string>();
  return Array.from(items, (item: NativeBatchItem) => {
    const customId = item?.customId;
    if (typeof customId !== 'string' || customId.trim() === '' || ids.has(customId)) {
      throw new NativeBatchInputError('Native Batch requires unique nonempty custom IDs');
    }
    ids.add(customId);
    const serialized = stringifyBatchJson(item.body);
    const snapshot: unknown = serialized === undefined ? undefined : parseBatchJson(serialized);
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new NativeBatchInputError('Native Batch requires a JSON object for each item');
    }
    const body = snapshot as Record<string, unknown>;
    if ((body.stream !== undefined && body.stream !== false)
        || (body.background !== undefined && body.background !== false)
        || ['fallbacks', 'models', 'provider', 'previous_response_id', 'conversation'].some((key) => Object.hasOwn(body, key))) {
      throw new NativeBatchInputError('Native Batch items must be independent non-streaming requests');
    }
    delete body.model;
    return { customId, body };
  });
}

interface NativeBatchDriver {
  submit(http: NativeBatchHttp, items: readonly NativeBatchItem[], signal?: AbortSignal): Promise<NativeBatchHandle>;
  open(http: NativeBatchHttp, id: string): NativeBatchLifecycle;
}

export function nativeBatchDriver(
  deployment: CompiledDeployment,
  operation: CompiledOperationContract,
  format: NativeBatchOperation,
  options: CompiledBatchOptions | undefined,
): NativeBatchDriver | undefined {
  const model = deployment.upstreamModelId;
  if (!deployment.enabled || deployment.nativeBatch?.status !== 'supported'
      || (deployment.wireModelId !== undefined && deployment.wireModelId !== model)
      || operation.nativeOperationId !== NATIVE_OPERATIONS[format]) return undefined;

  const transport = deployment.nativeBatchTransport;
  const selected = transport?.operations.find((op) => op.nativeOperationId === operation.nativeOperationId);
  if (transport === undefined || selected === undefined) return undefined;
  const { basePath, driverId } = transport;
  switch (driverId) {
    case 'anthropic-messages': return {
      submit: (http, items, signal) => submitAnthropicBatch(http, basePath, items, signal),
      open: (http, id) => openAnthropicBatch(http, basePath, id),
    };
    case 'google-inline': return {
      submit: (http, items, signal) => submitGoogleBatch(http, basePath, model, items, signal),
      open: (http, id) => openGoogleBatch(http, basePath, id),
    };
    case 'fireworks-datasets': {
      const account = options?.fireworksAccountId;
      return account !== undefined && /^[a-zA-Z0-9_-]+$/u.test(account)
        ? {
            submit: (http, items, signal) => submitFireworksBatch(http, basePath, account, model, items, signal),
            open: (http, id) => openFireworksBatch(http, basePath, account, id),
          }
        : undefined;
    }
    case 'openai-files':
    case 'xiaomi-files':
    case 'xai-files': {
      const endpoint = selected.fileRequestPath;
      if (endpoint === undefined) return undefined;
      return driverId === 'xai-files' ? {
        submit: (http, items, signal) => submitXaiBatch(http, basePath, endpoint, items, signal),
        open: (http, id) => openXaiBatch(http, basePath, id),
      } : {
        submit: (http, items, signal) => submitFileBatch(http, driverId, basePath, endpoint, items, signal),
        open: (http, id) => openFileBatch(http, basePath, id),
      };
    }
  }
}

export function nativeBatchOrigin(
  deployment: CompiledDeployment,
  endpoint: TenantEndpoint,
  options: CompiledBatchOptions | undefined,
): string | undefined {
  const url = new URL(endpoint.origin);
  const policy = deployment.nativeBatchTransport?.originPolicy;
  if (policy === undefined) return undefined;
  if (typeof policy === 'object') {
    const regional = options?.xiaomiBatchOrigin;
    const [before, after] = policy.regionalHostTemplate.split('{region}');
    const prefix = `https://${before}`;
    if (endpoint.origin !== deployment.providerApiOrigin || regional === undefined || after === undefined
        || !regional.startsWith(prefix) || !regional.endsWith(after)) return undefined;
    const region = regional.slice(prefix.length, -after.length);
    return region.length > 0 && !/[^a-z0-9-]/u.test(region) ? regional : undefined;
  }
  // Management requests use the host root. A path-scoped override must match the reviewed real-time path.
  return url.pathname === '/' || (policy === 'fireworks-management' && url.pathname === new URL(deployment.providerApiOrigin).pathname)
    ? url.origin : undefined;
}

export function nativeBatchConnection(
  format: NativeBatchOperation,
  origin: string,
  headers: Readonly<Record<string, string>>,
  authorize: RequestAuthorizer,
  fetchImpl: typeof fetch,
) {
  return nativeBatchHttp(origin, format === 'messages' ? { ...headers, 'anthropic-version': '2023-06-01' } : headers, authorize, fetchImpl);
}

/** Configuration changes elsewhere in the catalogue do not invalidate jobs. */
export async function nativeBatchBinding(
  deployment: CompiledDeployment,
  operation: CompiledOperationContract,
  origin: string,
  headers: Readonly<Record<string, string>>,
  options?: CompiledBatchOptions,
): Promise<string> {
  const identity = JSON.stringify([
    deployment.deploymentId, deployment.providerId, deployment.providerApiId, deployment.providerTenantId,
    deployment.credentialResolverRef, deployment.upstreamModelId, operation.nativeOperationId,
    operation.authProfileId, origin, Object.entries(headers).sort(([left], [right]) => (left < right ? -1 : 1)),
    deployment.nativeBatchTransport?.driverId === 'fireworks-datasets' ? options?.fireworksAccountId : undefined,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
