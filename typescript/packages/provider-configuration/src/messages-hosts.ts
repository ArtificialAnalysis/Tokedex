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
  /** The ProviderAPI origin, exactly as the catalogue records it: everything before `/v1/messages`. */
  readonly origin: string;
  readonly providerTenantId: string;
  /** The environment variable that holds the host's API key. */
  readonly credential: string;
  /** The wire profile the host authenticates with, where it is not Anthropic's `x-api-key`. */
  readonly authProfileId?: string;
}

export const MESSAGES_HOSTS: readonly MessagesHost[] = Object.freeze([
  // MiniMax documents its Anthropic Messages API, under /anthropic, as its
  // native wire; it takes the Anthropic client unchanged.
  Object.freeze({
    implementationId: 'minimax.messages',
    providerId: 'minimax',
    origin: 'https://api.minimax.io/anthropic',
    providerTenantId: 'minimax-default',
    credential: 'MINIMAX_API_KEY',
  }),
  // xAI documents the Anthropic Messages API at /v1/messages beside its Chat
  // and Responses APIs, in the REST reference's legacy section. It takes the
  // Anthropic client, authenticated with xAI's own bearer profile rather than
  // Anthropic's `x-api-key`: a 2026-12-01 probe reached it with a bearer and
  // the `anthropic-version` header the client already sends.
  Object.freeze({
    implementationId: 'xai.messages',
    providerId: 'xai',
    origin: 'https://api.x.ai',
    providerTenantId: 'xai-default',
    credential: 'XAI_API_KEY',
    authProfileId: 'xai.bearer',
  }),
]);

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
