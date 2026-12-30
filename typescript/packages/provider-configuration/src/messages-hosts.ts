/**
 * The hosts other than Anthropic that serve their own models on the Anthropic
 * Messages wire. Each row is the one place its account binding is written
 * down: the trusted binding and the catalogue projection both read it here.
 * It imports nothing, so the isolated catalogue build can load it.
 */
export interface MessagesHost {
  /** The trusted implementation id, which is also the adapter id. */
  readonly implementationId: string;
  /** The reviewed Provider id, which is also the host's slug in the AA database. */
  readonly providerId: string;
  /** The host's Messages ProviderAPI id; also its fidelity policy id. */
  readonly providerApiId: string;
  /** The host's display name; its ProviderAPI is shown as "<displayName> Messages". */
  readonly displayName: string;
  /** The ProviderAPI origin, exactly as the catalogue records it: everything before `/v1/messages`. */
  readonly origin: string;
  readonly providerTenantId: string;
  /** The environment variable that holds the host's API key. */
  readonly credential: string;
  /** The account-scoped parts of a templated origin, and where each comes from. */
  readonly slots?: Readonly<Record<string, { readonly kind: 'host-label' | 'path-segment'; readonly pattern: string }>>;
  readonly slotResolverRefs?: Readonly<Record<string, { readonly kind: 'environment'; readonly reference: string }>>;
  /** The wire profile the host authenticates with, where it is not Anthropic's `x-api-key`. */
  readonly authProfileId?: string;
  /**
   * The continuation domain of the thinking the host signs itself. No other
   * host reads its signatures, so a replayed foreign item is dropped and reported.
   */
  readonly continuationDomainId: string;
  /**
   * The host accepts tool choice, parallel tool use and stop sequences that a
   * model may ignore. A model's reviewed wire record says which it ignores,
   * and the gateway forwards each one and reports it unhonoured.
   */
  readonly reportsUnhonouredControls?: true;
  /**
   * The host streams `message_start` without the `stop_reason` and
   * `stop_sequence` fields Anthropic always sends as null, so a missing field
   * reads as null. A present value must still be null, and Anthropic's own
   * stream keeps refusing a missing one.
   */
  readonly streamsMessageStartWithoutStopFields?: true;
  /** Alternate spelling in streamed usage.output_tokens_details. */
  readonly streamReasoningTokenField?: 'reasoning_tokens';
}

const HOST_ROWS = Object.freeze([
  // MiniMax documents its Anthropic Messages API, under /anthropic, as its
  // native wire; it takes the Anthropic client unchanged.
  Object.freeze({
    implementationId: 'minimax.messages',
    providerId: 'minimax',
    providerApiId: 'minimax-messages',
    displayName: 'MiniMax',
    origin: 'https://api.minimax.io/anthropic',
    providerTenantId: 'minimax-default',
    credential: 'MINIMAX_API_KEY',
    continuationDomainId: 'minimax.messages.conversation',
    reportsUnhonouredControls: true,
  }),
  // xAI documents the Anthropic Messages API at /v1/messages beside its Chat
  // and Responses APIs, in the REST reference's legacy section. It takes the
  // Anthropic client, authenticated with xAI's own bearer profile rather than
  // Anthropic's `x-api-key`: a 2026-12-01 probe reached it with a bearer and
  // the `anthropic-version` header the client already sends.
  Object.freeze({
    implementationId: 'xai.messages',
    providerId: 'xai',
    providerApiId: 'xai-messages',
    displayName: 'xAI',
    origin: 'https://api.x.ai',
    providerTenantId: 'xai-default',
    credential: 'XAI_API_KEY',
    authProfileId: 'xai.bearer',
    continuationDomainId: 'xai.messages.conversation',
  }),
  // Meta's Model API speaks the Messages wire beside its Responses and Chat
  // APIs, at the same host: "All three run the same models, use the same
  // bearer-token auth" (https://dev.meta.ai/docs/protocols), with the SDK
  // pointed at https://api.meta.ai (https://dev.meta.ai/docs/protocols/messages).
  Object.freeze({
    implementationId: 'meta.messages',
    providerId: 'meta',
    providerApiId: 'meta-messages',
    displayName: 'Meta',
    origin: 'https://api.meta.ai',
    providerTenantId: 'meta-default',
    credential: 'META_API_KEY',
    authProfileId: 'meta.bearer',
    continuationDomainId: 'meta.messages.conversation',
  }),
  // Alibaba Cloud Model Studio documents an Anthropic-compatible Messages API
  // under /apps/anthropic beside its Chat API, taking the key as x-api-key or
  // a bearer (https://www.alibabacloud.com/help/en/model-studio/anthropic-api-messages).
  // A 2026-12-11 probe reached Qwen4 35B A3B there with a bearer key; it
  // ignored disable_parallel_tool_use, which the gateway forwards and reports.
  // Its stream's message_start carries no stop_reason or stop_sequence (probed 2026-12-13).
  Object.freeze({
    implementationId: 'alibaba.messages',
    providerId: 'alibaba',
    providerApiId: 'alibaba-messages',
    displayName: 'Alibaba Cloud Model Studio',
    origin: 'https://dashscope-intl.aliyuncs.com/apps/anthropic',
    providerTenantId: 'alibaba-default',
    credential: 'DASHSCOPE_API_KEY',
    authProfileId: 'alibaba.bearer',
    continuationDomainId: 'alibaba.messages.conversation',
    reportsUnhonouredControls: true,
    streamsMessageStartWithoutStopFields: true,
    streamReasoningTokenField: 'reasoning_tokens',
  }),
  // Z.ai lists an Anthropic Messages endpoint as a general endpoint beside its
  // Chat API (https://docs.z.ai/devpack/notice/api-key-management). A
  // 2026-12-10 probe with a Standard key reached GLM-5.4 there with a bearer
  // key; it ignored tool_choice any and disable_parallel_tool_use, which the
  // gateway forwards and reports.
  Object.freeze({
    implementationId: 'zai.messages',
    providerId: 'zai',
    providerApiId: 'zai-messages',
    displayName: 'Z.ai',
    origin: 'https://api.z.ai/api/anthropic',
    providerTenantId: 'zai-default',
    credential: 'ZAI_API_KEY',
    authProfileId: 'zai.bearer',
    continuationDomainId: 'zai.messages.conversation',
    reportsUnhonouredControls: true,
  }),
  // Baseten documents the Messages API at /v1/messages for its Model APIs'
  // language models, with the key as a bearer token: "the Anthropic SDK's
  // default x-api-key header isn't accepted"
  // (https://docs.baseten.co/reference/inference-api/messages.md).
  Object.freeze({
    implementationId: 'baseten.messages',
    providerId: 'baseten',
    providerApiId: 'baseten-messages',
    displayName: 'Baseten',
    origin: 'https://inference.baseten.co',
    providerTenantId: 'baseten-default',
    credential: 'BASETEN_API_KEY',
    authProfileId: 'baseten.bearer',
    continuationDomainId: 'zai.messages.conversation',
  }),
  // Verda lists /v1/messages for its whole inference API, with an x-api-key or
  // bearer key; "to call another model, change model to its model ID"
  // (https://docs.verda.com/inference/anthropic-compatibility/).
  Object.freeze({
    implementationId: 'verda.messages',
    providerId: 'verda',
    providerApiId: 'verda-messages',
    displayName: 'Verda',
    origin: 'https://inference.verda.com',
    providerTenantId: 'verda-default',
    credential: 'VERDA_API_KEY',
    authProfileId: 'verda.bearer',
    continuationDomainId: 'zai.messages.conversation',
    reportsUnhonouredControls: true,
  }),
  // FriendliAI documents its serverless Messages API at
  // /serverless/v1/messages with a bearer key; it "may not be supported by all
  // models" (https://friendli.ai/docs/openapi/serverless/messages.md), so each
  // model joins only on a probe that reached it.
  Object.freeze({
    implementationId: 'friendli-ai.messages',
    providerId: 'friendli-ai',
    providerApiId: 'friendli-ai-messages',
    displayName: 'FriendliAI',
    origin: 'https://api.friendli.ai/serverless',
    providerTenantId: 'friendli-ai-default',
    credential: 'FRIENDLI_AI_API_KEY',
    authProfileId: 'friendli-ai.bearer',
    continuationDomainId: 'zai.messages.conversation',
  }),
  // GMI Cloud lists /v1/messages beside its Chat and Responses routes, for
  // "any id from /v1/models", with a bearer key (https://www.gmicloud.ai/developers).
  // Its stream's message_start carries no stop_sequence (probed 2026-12-11).
  Object.freeze({
    implementationId: 'gmi.messages',
    providerId: 'gmi',
    providerApiId: 'gmi-messages',
    displayName: 'GMI Cloud',
    origin: 'https://api.gmi-serving.com',
    providerTenantId: 'gmi-default',
    credential: 'GMI_API_KEY',
    authProfileId: 'gmi.bearer',
    continuationDomainId: 'zai.messages.conversation',
    reportsUnhonouredControls: true,
    streamsMessageStartWithoutStopFields: true,
  }),
  // Novita documents an Anthropic-compatible Messages API under /anthropic, with
  // its key as a bearer token (https://novita.ai/docs/guides/llm-anthropic-compatibility).
  // Its message_start omits both stop fields (probed 2026-12-29).
  Object.freeze({
    implementationId: 'novita.messages',
    providerId: 'novita',
    providerApiId: 'novita-messages',
    displayName: 'Novita',
    origin: 'https://api.novita.ai/anthropic',
    providerTenantId: 'novita-default',
    credential: 'NOVITA_API_KEY',
    authProfileId: 'novita.bearer',
    continuationDomainId: 'zai.messages.conversation',
    reportsUnhonouredControls: true,
    streamsMessageStartWithoutStopFields: true,
  }),
  // Crusoe's managed inference answers /v1/messages beside its Chat route, on the
  // same host and bearer key. Its docs don't list the route, so a model joins
  // only on a probe that reached it.
  Object.freeze({
    implementationId: 'crusoe.messages',
    providerId: 'crusoe',
    providerApiId: 'crusoe-messages',
    displayName: 'Crusoe',
    origin: 'https://managed-inference-api-proxy.crusoecloud.com',
    providerTenantId: 'crusoe-default',
    credential: 'CRUSOE_API_KEY',
    authProfileId: 'crusoe.bearer',
    continuationDomainId: 'zai.messages.conversation',
  }),
  // Databricks serves the Messages API through its AI gateway at
  // /ai-gateway/anthropic on the workspace's own host, with the workspace token as
  // a bearer and the Unity Catalog name (system.ai.<model>) as the model.
  Object.freeze({
    implementationId: 'databricks.messages',
    providerId: 'databricks',
    providerApiId: 'databricks-messages',
    displayName: 'Databricks',
    origin: 'https://{instance}.cloud.databricks.com/ai-gateway/anthropic',
    providerTenantId: 'databricks-default',
    credential: 'DATABRICKS_API_KEY',
    slots: Object.freeze({ instance: Object.freeze({ kind: 'host-label', pattern: '^[a-z0-9][a-z0-9-]{1,62}$' }) }),
    slotResolverRefs: Object.freeze({ instance: Object.freeze({ kind: 'environment', reference: 'DATABRICKS_WORKSPACE' }) }),
    authProfileId: 'databricks.bearer',
    continuationDomainId: 'zai.messages.conversation',
    reportsUnhonouredControls: true,
  }),
  // DeepInfra documents an Anthropic-compatible Messages API under /anthropic,
  // with its key as a bearer token (https://docs.deepinfra.com/integrations/anthropic).
  Object.freeze({
    implementationId: 'deepinfra.messages',
    providerId: 'deepinfra',
    providerApiId: 'deepinfra-messages',
    displayName: 'DeepInfra',
    origin: 'https://api.deepinfra.com/anthropic',
    providerTenantId: 'deepinfra-default',
    credential: 'DEEPINFRA_API_KEY',
    authProfileId: 'deepinfra.bearer',
    continuationDomainId: 'alibaba.messages.conversation',
    reportsUnhonouredControls: true,
  }),
  // Makora lists /v1/messages beside its Chat API, on the same host and bearer key.
  Object.freeze({
    implementationId: 'makora.messages',
    providerId: 'makora',
    providerApiId: 'makora-messages',
    displayName: 'Makora',
    origin: 'https://inference.makora.com',
    providerTenantId: 'makora-default',
    credential: 'MAKORA_API_KEY',
    authProfileId: 'makora.bearer',
    continuationDomainId: 'alibaba.messages.conversation',
    reportsUnhonouredControls: true,
  }),
  // Bitdeer documents an Anthropic-compatible POST /v1/messages beside its Chat
  // API, on the same origin and bearer key
  // (https://developers.bitdeer.ai/docs/api/bitdeer-llm/text-generation/create-message). A 2026-12-21
  // probe replayed its unsigned thinking to Alibaba, DeepInfra and Makora, and
  // theirs to it, after a tool call.
  Object.freeze({
    implementationId: 'bitdeer.messages',
    providerId: 'bitdeer',
    providerApiId: 'bitdeer-messages',
    displayName: 'Bitdeer',
    origin: 'https://api-inference.bitdeer.ai',
    providerTenantId: 'bitdeer-default',
    credential: 'BITDEER_API_KEY',
    authProfileId: 'bitdeer.bearer',
    continuationDomainId: 'alibaba.messages.conversation',
    reportsUnhonouredControls: true,
  }),
  Object.freeze({
    implementationId: 'togetherai.messages',
    providerId: 'togetherai',
    providerApiId: 'togetherai-messages',
    displayName: 'Together',
    origin: 'https://api.together.ai',
    providerTenantId: 'togetherai-default',
    credential: 'TOGETHERAI_API_KEY',
    authProfileId: 'togetherai.bearer',
    continuationDomainId: 'zai.messages.conversation',
  }),
] as const) satisfies readonly MessagesHost[];

export const MESSAGES_HOSTS: readonly MessagesHost[] = HOST_ROWS;

/** Each row's adapter id, kept literal so the native registry can tell the adapters apart. */
export const MESSAGES_HOST_IMPLEMENTATION_IDS = HOST_ROWS.map((host) => host.implementationId);

/**
 * The continuation domains whose hosts take thinking back under any key: they
 * return it unsigned, or check no signature on it. The hosts of a domain read
 * each other's thinking, so this holds for the domain, not for one host.
 */
export const KEYLESS_THINKING_DOMAINS: readonly string[] = Object.freeze(['alibaba.messages.conversation', 'zai.messages.conversation']);

export function messagesHost(implementationId: string): MessagesHost | undefined {
  return MESSAGES_HOSTS.find((host) => host.implementationId === implementationId);
}

/** Reviewed tenant-bound Messages transport; resource values are never catalogue facts. */
export const AZURE_MESSAGES_HOST = Object.freeze({
  implementationId: 'azure.messages',
  providerId: 'azure',
  providerApiId: 'azure-foundry-messages',
  origin: 'https://{resource}.services.ai.azure.com/anthropic',
  providerTenantId: 'azure-default',
  credential: 'AZURE_API_KEY',
  slots: { resource: { kind: 'host-label', pattern: '^[a-z0-9][a-z0-9-]{1,62}$' } },
  slotResolverRefs: { resource: { kind: 'environment', reference: 'AZURE_RESOURCE_NAME' } },
  authProfiles: { 'azure.messages.key': { type: 'api-key', header: 'x-api-key' } },
} as const);

/**
 * Claude on Amazon Bedrock through InvokeModel: the Messages body, without its
 * model or `stream`, at /model/{model}/invoke and
 * /model/{model}/invoke-with-response-stream, signed with SigV4 for the
 * `bedrock` service, or, without the key pair, with a Bedrock API key as a bearer token. The stream arrives as AWS event-stream `chunk` frames.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-request-response.html
 * Transport only until the catalogue projects a deployment from it.
 */
export const BEDROCK_MESSAGES_HOST = Object.freeze({
  implementationId: 'amazon-bedrock.messages',
  providerId: 'amazon-bedrock',
  providerApiId: 'amazon-bedrock-invoke-messages',
  origin: 'https://bedrock-runtime.{region}.amazonaws.com',
  providerTenantId: 'amazon-bedrock-default',
  credential: 'AWS_BEDROCK_SECRET_ACCESS_KEY',
  slots: { region: { kind: 'host-label', pattern: '^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$' } },
  slotResolverRefs: { region: { kind: 'environment', reference: 'AWS_BEDROCK_REGION' } },
  nativeTransport: {
    basePath: '',
    requestPath: '/model/{model}/invoke',
    streamPath: '/model/{model}/invoke-with-response-stream',
    // `refusedBetas`: the `anthropic-beta` values Bedrock answers with HTTP 400
    // ("Unexpected value(s) ... for the `anthropic-beta` header"), where the
    // Anthropic API and Azure Foundry accept them. Found by live probes of every
    // beta Claude Code sends to Claude 5.x models, one per request: of 2.1.280's
    // ten, Bedrock refused only prompt-caching-scope; of 2.1.334's ten, only
    // advanced-tool-use, which it sends with deferred tools.
    messagesEnvelope: { model: 'path', anthropicVersion: 'bedrock-2023-05-31', stream: 'path', betas: 'body', streamFraming: 'aws-event-stream', refusedBetas: ['prompt-caching-scope-2026-01-05', 'advanced-tool-use-2025-11-20'] },
  },
  authProfiles: {
    'amazon-bedrock.messages.aws-sigv4': {
      type: 'aws-sigv4', service: 'bedrock',
      accessKeyIdReference: 'AWS_BEDROCK_ACCESS_KEY_ID', sessionTokenReference: 'AWS_BEDROCK_SESSION_TOKEN',
      bearerTokenReference: 'AWS_BEDROCK_API_KEY',
    },
  },
} as const);
