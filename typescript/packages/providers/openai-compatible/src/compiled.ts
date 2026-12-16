import { ConfigurationError, type ProviderClient } from '@tokedex/core';
import type { NativeTransport, RequestAuthorizer } from '@tokedex/core/provider-utils';
import { compiledClientOptions, type CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';

import { openAiCompatibleHost, reviewedHostConventions } from './hosts.js';
import { createOpenAiCompatibleClient, type OpenAiCompatibleDocumentInput } from './openai-compatible.js';

export interface CompiledOpenAiCompatibleClientOptions {
  readonly requestGuard: CompiledRequestGuard;
  /** Resolved from the selected operation's behavior definitions by the composition root. */
  readonly imageInput?: boolean;
  /** The reviewed Provider this client serves; it names the profile, errors and responses. */
  readonly providerId: string;
  readonly operation: {
    readonly operationId: string;
    readonly effectiveBehaviorBindings: readonly { readonly behaviorContractId: string }[];
  };
  /** The ProviderAPI origin. The host's path prefix (`/v1` unless its row says otherwise) and `/chat/completions` are appended to it. */
  readonly baseUrl: string;
  readonly authorize: RequestAuthorizer;
  readonly nativeTransport?: NativeTransport;
  readonly modelPathSegments?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  /** Attach the verbatim upstream response, for a compiled audit. */
  readonly keepRaw?: boolean;
  /**
   * A host the catalogue reviewed (a row in `OPENAI_COMPATIBLE_HOSTS`): it serves a request for
   * encrypted reasoning with a disclosure, since its reasoning comes back as
   * reasoning_content, hands that reasoning back in the router's plain
   * envelope and replays it, takes back a Chat client's echoed
   * reasoning_content, carries a custom tool as a string function, and
   * drops a prompt-cache hint it has no carrier for, the last two where the
   * Group admits them. An operator-declared host is not reviewed, so it does
   * none of these.
   */
  readonly reviewedHost?: boolean;
  /** How the deployment reads documents, from its reviewed file authority. */
  readonly documentInput?: OpenAiCompatibleDocumentInput;
  /**
   * The native field that carries the output cap, for an operator-declared model on a
   * reviewed host whose row documents one. Nothing else of that row applies.
   */
  readonly maxTokensField?: 'max_completion_tokens' | 'max_tokens';
}

/**
 * The Chat Completions client a compiled deployment on an OpenAI-compatible
 * host executes through. It declares everything the Chat Completions wire can
 * carry, since per-model admission belongs to the sealed catalogue, and it
 * holds the host to exact reasoning aliases and faithful empty-content replay.
 * The legacy `openAiCompatible` client keeps the lenient codec defaults.
 */
export function createCompiledOpenAiCompatibleClient(opts: CompiledOpenAiCompatibleClientOptions): ProviderClient {
  if (typeof opts.authorize !== 'function') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Compiled requests require authorization' });
  opts = compiledClientOptions(opts, ['providerId', 'operation', 'imageInput', 'baseUrl', 'authorize', 'nativeTransport', 'modelPathSegments', 'headers', 'fetch', 'keepRaw', 'reviewedHost', 'requestGuard', 'documentInput', 'maxTokensField'], opts.requestGuard);
  const host = openAiCompatibleHost(opts.providerId);
  const imageInput = opts.operation.operationId === 'chat.completions' && opts.imageInput === true;
  const binds = (contractId: string) => opts.operation.operationId === 'chat.completions'
    && opts.operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === contractId);
  return createOpenAiCompatibleClient({
    name: opts.providerId,
    baseUrl: opts.baseUrl,
    ...(opts.headers === undefined ? {} : { headers: opts.headers }),
    pathPrefix: host?.pathPrefix ?? '/v1',
    authorize: opts.authorize,
    ...(opts.nativeTransport === undefined ? {} : { nativeTransport: opts.nativeTransport }),
    ...(opts.modelPathSegments === undefined ? {} : { modelPathSegments: opts.modelPathSegments }),
    capabilities: ['toolCalling', 'parallelToolCalls', 'structuredOutput', 'reasoning', ...(imageInput ? ['vision' as const] : [])],
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    ...(opts.keepRaw === undefined ? {} : { keepRaw: opts.keepRaw }),
    ...(opts.documentInput === undefined ? {} : { documentInput: { mode: opts.documentInput.mode, ...(opts.documentInput.fetchDocument === undefined ? {} : { fetchDocument: opts.documentInput.fetchDocument }) } }),
  }, {
    exactReasoningAliases: true,
    preserveEmptyAssistantContent: true,
    ...(opts.reviewedHost === true ? reviewedHostConventions(host) : {}),
    ...(opts.maxTokensField === undefined ? {} : { maxTokensField: opts.maxTokensField }),
    imageDetailOriginal: imageInput && binds('behavior.chat.original-image-detail.v1'),
    // A host's media part reaches only a deployment reviewed to read that medium.
    ...(host?.mediaInput?.audio !== undefined && binds('behavior.chat.audio-input.v1') ? { audioInput: host.mediaInput.audio } : {}),
    ...(host?.mediaInput?.video !== undefined && binds('behavior.chat.video-input.v1') ? { videoInput: host.mediaInput.video } : {}),
    ...(binds('behavior.chat.omit-blank-tool-reasoning.v1') ? { omitBlankToolReasoning: true as const } : {}),
    ...(binds('behavior.chat.explicit-function-strict-default.v1') ? { explicitFunctionStrictDefault: true as const } : {}),
    ...(binds('behavior.chat.kimi-tool-call-ids.v1') ? { kimiToolCallIds: true as const } : {}),
    ...(binds('behavior.chat.tool-call-format-instruction.v1') ? { toolCallFormatInstruction: true as const } : {}),
    ...(binds('behavior.chat.unfenced-tool-calls.v1') ? { unfencedToolCalls: true as const } : {}),
    ...(binds('behavior.chat.tool-message-text.v1') ? { toolMessageText: true as const } : {}),
    ...(binds('behavior.chat.json-tool-call-format-instruction.v1') ? { jsonToolCallFormatInstruction: true as const } : {}),
    ...(binds('behavior.chat.reasoning-off-by-default.v1') ? { reasoningOffByDefault: true as const } : {}),
    ...(binds('behavior.chat.disable-thinking-switch.v1') ? { disableThinkingSwitch: true as const } : {}),
    ...(binds('behavior.chat.single-call-turns.v1') ? { singleCallTurns: true as const } : {}),
    ...(binds('behavior.chat.leading-system-message.v1') ? { systemMessages: 'leading-only' as const } : {}),
  }, opts.requestGuard);
}
