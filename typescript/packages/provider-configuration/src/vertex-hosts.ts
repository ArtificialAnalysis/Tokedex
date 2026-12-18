// Google Vertex AI's three reviewed wires on one Google Cloud project, each
// at a regional and a global address. Gemini speaks GenerateContent through
// the Google client; Claude speaks Messages through the Anthropic client, with
// the model in the path and `anthropic_version` in the body; partner models
// (MaaS) speak Chat Completions through the OpenAI-compatible client, at
// Vertex's OpenAI endpoint with the model in the body. All three share one
// ProviderTenant, slot references and a service-account profile. A configured
// workload identity replaces the service-account key for all three.
// Paths, version and endpoints are from Google's Vertex AI references; live
// acceptance, model availability and error mappings wait for a probe.

const PROJECT = { kind: 'path-segment', pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' } as const;
// A regional location only: the global and multi-region (`us`, `eu`) aliases
// have their own hosts and never fill this slot.
const LOCATION = { kind: 'host-label', pattern: '^[a-z]+-[a-z]+[0-9]+$' } as const;

/** Every reviewed address of a Vertex family: a regional and a global template. */
export const VERTEX_TEMPLATES = Object.freeze([
  Object.freeze({
    origin: 'https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}',
    slots: Object.freeze({ location: LOCATION, project: PROJECT }),
  }),
  Object.freeze({
    origin: 'https://aiplatform.googleapis.com/v1/projects/{project}/locations/global',
    slots: Object.freeze({ project: PROJECT }),
  }),
] as const);

const PROFILE_ID = 'vertex.service-account';

/** The reviewed key exchange uses Google's endpoint, the Cloud Platform scope and a service-account key. */
export const VERTEX_SERVICE_ACCOUNT_PROFILE = Object.freeze({
  type: 'oauth2-jwt-bearer',
  header: 'authorization',
  credentialFormat: 'service-account-json.v1',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  scope: 'https://www.googleapis.com/auth/cloud-platform',
  assertionLifetimeSeconds: 3600,
  refreshSkewSeconds: 300,
  exchangeTimeoutSeconds: 30,
} as const);

const ACCOUNT = {
  providerId: 'vertex',
  providerTenantId: 'vertex-default',
  credential: 'VERTEX_SERVICE_ACCOUNT_JSON',
  slotResolverRefs: Object.freeze({
    location: Object.freeze({ kind: 'environment', reference: 'VERTEX_LOCATION' }),
    project: Object.freeze({ kind: 'environment', reference: 'VERTEX_PROJECT' }),
  }),
  templates: VERTEX_TEMPLATES,
  authProfiles: Object.freeze({ [PROFILE_ID]: VERTEX_SERVICE_ACCOUNT_PROFILE }),
} as const;

/** Gemini on Vertex: the GenerateContent wire under Google's publisher path. */
export const VERTEX_GENERATE_CONTENT_HOST = Object.freeze({
  ...ACCOUNT,
  implementationId: 'google.vertex',
  providerDialectId: 'google.generate-content',
  nativeTransport: Object.freeze({
    basePath: '',
    requestPath: '/publishers/google/models/{model}:generateContent',
    streamPath: '/publishers/google/models/{model}:streamGenerateContent?alt=sse',
  }),
} as const);

/** Claude on Vertex: the Messages wire under Anthropic's publisher path, streamed by the body's `stream`. */
export const VERTEX_MESSAGES_HOST = Object.freeze({
  ...ACCOUNT,
  implementationId: 'anthropic.vertex',
  providerDialectId: 'anthropic.messages',
  nativeTransport: Object.freeze({
    basePath: '',
    requestPath: '/publishers/anthropic/models/{model}:rawPredict',
    streamPath: '/publishers/anthropic/models/{model}:streamRawPredict',
    messagesEnvelope: Object.freeze({ model: 'path', anthropicVersion: 'vertex-2023-10-16' }),
  }),
} as const);

/**
 * Partner models on Vertex: the Chat Completions wire at Vertex's OpenAI
 * endpoint (`endpoints/openapi`), one path for buffered and streamed calls,
 * the model in the body as Vertex names it (`<publisher>/<model>`). A live
 * probe found the Chat codec's default wire: reasoning arrives as
 * `reasoning_content`, and no reasoning token count is reported. What the
 * host accepts per model (tool choice, reasoning effort, response formats)
 * is catalogue authority, never this row's.
 */
export const VERTEX_CHAT_HOST = Object.freeze({
  ...ACCOUNT,
  implementationId: 'openai-compatible.vertex',
  providerDialectId: 'openai.chat-completions',
  nativeTransport: Object.freeze({
    basePath: '',
    requestPath: '/endpoints/openapi/chat/completions',
  }),
} as const);

export const VERTEX_HOSTS = Object.freeze([VERTEX_GENERATE_CONTENT_HOST, VERTEX_MESSAGES_HOST, VERTEX_CHAT_HOST] as const);
export const VERTEX_SERVICE_ACCOUNT_PROFILE_ID = PROFILE_ID;

// Provider dialects whose Groups may serve members from more than one
// continuation domain. Gemini on Google AI Studio and on Vertex sign with the
// same state type but refuse each other's signatures, each with a 400 the
// Google client marks `signedStateRejected`. OpenAI and Azure OpenAI encrypt
// Responses reasoning under different keys and refuse each other's items with
// a 400 `invalid_encrypted_content`, which the OpenAI client marks the same
// way. The engine retries such a refusal on a member of another domain, so the
// conversation reaches the host that signed it. A dialect whose refusal no
// client marks stays single-domain.
const MULTI_DOMAIN_DIALECTS: ReadonlySet<string> = new Set([VERTEX_GENERATE_CONTENT_HOST.providerDialectId, 'openai.responses']);

/** Whether a Group on this provider dialect may serve members from more than one continuation domain. */
export function mixesContinuationDomains(providerDialectId: string): boolean {
  return MULTI_DOMAIN_DIALECTS.has(providerDialectId);
}
