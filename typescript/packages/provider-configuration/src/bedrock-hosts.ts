/**
 * Amazon Bedrock's Converse API: one request shape for every Bedrock model,
 * at /model/{model}/converse and /model/{model}/converse-stream, signed with
 * SigV4 for the `bedrock` service, on the same key pair and region slot as
 * InvokeModel. Without the key pair, a Bedrock API key is sent as a bearer token. The stream arrives as AWS event-stream frames.
 * https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html
 * It is the one place the host's account binding is written down; it imports
 * nothing, so the isolated catalogue build can load it. Transport only until
 * the catalogue projects a deployment from it.
 */
export const BEDROCK_CONVERSE_HOST = Object.freeze({
  implementationId: 'amazon-bedrock.converse',
  providerId: 'amazon-bedrock',
  providerApiId: 'amazon-bedrock-converse',
  origin: 'https://bedrock-runtime.{region}.amazonaws.com',
  providerTenantId: 'amazon-bedrock-default',
  credential: 'AWS_BEDROCK_SECRET_ACCESS_KEY',
  slots: { region: { kind: 'host-label', pattern: '^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$' } },
  slotResolverRefs: { region: { kind: 'environment', reference: 'AWS_BEDROCK_REGION' } },
  nativeTransport: {
    basePath: '',
    requestPath: '/model/{model}/converse',
    streamPath: '/model/{model}/converse-stream',
  },
  authProfiles: {
    'amazon-bedrock.converse.aws-sigv4': {
      type: 'aws-sigv4', service: 'bedrock',
      accessKeyIdReference: 'AWS_BEDROCK_ACCESS_KEY_ID', sessionTokenReference: 'AWS_BEDROCK_SESSION_TOKEN',
      bearerTokenReference: 'AWS_BEDROCK_API_KEY',
    },
  },
} as const);

/**
 * Bedrock Runtime's OpenAI-compatible Responses API, which AWS documents at
 * `/openai/v1` on the Runtime host, signed for the `bedrock` service on the
 * same key pair and region slot as Converse and InvokeModel. The `/openai`
 * segment travels in the origin so the OpenAI client's own `/v1/responses`
 * path lands on `/openai/v1/responses`, the way Azure's row carries `/openai`.
 * Mantle's `https://bedrock-mantle.{region}.api.aws` routes are a different
 * host and a different signing service, and keep their own ProviderAPIs.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html
 * Transport only until the catalogue projects a deployment from it.
 */
export const BEDROCK_RUNTIME_RESPONSES_HOST = Object.freeze({
  implementationId: 'amazon-bedrock-runtime.responses',
  providerId: 'amazon-bedrock',
  providerApiId: 'amazon-bedrock-runtime-responses',
  origin: 'https://bedrock-runtime.{region}.amazonaws.com/openai',
  providerTenantId: 'amazon-bedrock-default',
  credential: 'AWS_BEDROCK_SECRET_ACCESS_KEY',
  slots: { region: { kind: 'host-label', pattern: '^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$' } },
  slotResolverRefs: { region: { kind: 'environment', reference: 'AWS_BEDROCK_REGION' } },
  authProfiles: {
    'amazon-bedrock-runtime.responses.aws-sigv4': {
      type: 'aws-sigv4', service: 'bedrock',
      accessKeyIdReference: 'AWS_BEDROCK_ACCESS_KEY_ID', sessionTokenReference: 'AWS_BEDROCK_SESSION_TOKEN',
      bearerTokenReference: 'AWS_BEDROCK_API_KEY',
    },
  },
} as const);

/**
 * The Chat Completions half of the same Bedrock Runtime OpenAI-compatible API,
 * on the same account, key pair, region slot and signing service as its
 * Responses row. It is served by OpenAI's own client, not the
 * OpenAI-compatible one: that client resolves its host row by provider id, and
 * Bedrock's row there is Mantle's `/v1` Chat route, whose conventions are not
 * this surface's. AWS serves Ergo on Responses first, then here.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html
 * Transport only until the catalogue projects a deployment from it.
 */
export const BEDROCK_RUNTIME_CHAT_HOST = Object.freeze({
  implementationId: 'amazon-bedrock-runtime.chat-completions',
  providerId: 'amazon-bedrock',
  providerApiId: 'amazon-bedrock-runtime-chat-completions',
  origin: 'https://bedrock-runtime.{region}.amazonaws.com/openai',
  providerTenantId: 'amazon-bedrock-default',
  credential: 'AWS_BEDROCK_SECRET_ACCESS_KEY',
  slots: { region: { kind: 'host-label', pattern: '^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$' } },
  slotResolverRefs: { region: { kind: 'environment', reference: 'AWS_BEDROCK_REGION' } },
  authProfiles: {
    'amazon-bedrock-runtime.chat-completions.aws-sigv4': {
      type: 'aws-sigv4', service: 'bedrock',
      accessKeyIdReference: 'AWS_BEDROCK_ACCESS_KEY_ID', sessionTokenReference: 'AWS_BEDROCK_SESSION_TOKEN',
      bearerTokenReference: 'AWS_BEDROCK_API_KEY',
    },
  },
} as const);
