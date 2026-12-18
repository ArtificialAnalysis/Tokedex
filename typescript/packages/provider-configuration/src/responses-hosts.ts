/**
 * The hosts other than OpenAI that serve the OpenAI Responses wire through
 * OpenAI's own client. Each row is the one place its account binding is
 * written down: the trusted binding and the catalogue projection both read it
 * here. It imports nothing, so the isolated catalogue build can load it.
 *
 * Every row keeps the conversation itself: the router replays the full
 * history on each turn and never forwards `previous_response_id`, so a host
 * whose Responses API stores nothing, or whose account has retention off,
 * serves the same as one that stores.
 */
export interface ResponsesHost {
  /** The trusted implementation id, which is also the adapter id. */
  readonly implementationId: string;
  /** The reviewed Provider id, which is also the host's slug in the AA database. */
  readonly providerId: string;
  /** The Provider's display name. */
  readonly displayName: string;
  /** The host's Responses ProviderAPI id; also its fidelity policy id. */
  readonly providerApiId: string;
  readonly providerApiDisplayName: string;
  /** The ProviderAPI origin, exactly as the catalogue records it: everything before `/v1/responses`. */
  readonly origin: string;
  readonly providerTenantId: string;
  /** The environment variable that holds the host's key, or the secret half of its signing key. */
  readonly credential: string;
  /** The account-scoped parts of a templated origin, and where each comes from. */
  readonly slots?: Readonly<Record<string, { readonly kind: 'host-label' | 'path-segment'; readonly pattern: string }>>;
  readonly slotResolverRefs?: Readonly<Record<string, { readonly kind: 'environment'; readonly reference: string }>>;
  /**
   * The one signing profile the host authenticates with, where it is not the
   * bearer key of the host's OpenAI-compatible row (`<providerId>.bearer`).
   */
  readonly authProfiles?: Readonly<Record<string, {
    readonly type: 'aws-sigv4';
    readonly service: string;
    readonly accessKeyIdReference: string;
    readonly sessionTokenReference?: string;
    readonly bearerTokenReference?: string;
  }>>;
  /**
   * The continuation domain of the reasoning the host encrypts itself. It
   * reads OpenAI's reasoning state type; no other host reads its items, so a
   * replayed foreign item is dropped and reported.
   */
  readonly continuationDomainId: string;
  /** The host refuses the request `metadata` a client may send, so it is dropped and reported. */
  readonly refusesRequestMetadata?: true;
  /**
   * The host streams `response.output_text.delta` and `.done` without the
   * `logprobs` field OpenAI always sends, so a missing field reads as none.
   * OpenAI's own stream keeps refusing it.
   */
  readonly streamsTextWithoutLogprobs?: true;
}

/**
 * Bedrock Runtime's OpenAI-compatible Responses API, which AWS documents at
 * `/openai/v1` on the Runtime host, signed for the `bedrock` service on the
 * same key pair and region slot as Converse and InvokeModel. The `/openai`
 * segment travels in the origin so the OpenAI client's own `/v1/responses`
 * path lands on `/openai/v1/responses`, the way Azure's row carries `/openai`.
 * Mantle's `https://bedrock-mantle.{region}.api.aws` routes are a different
 * host and a different signing service, and keep their own ProviderAPIs.
 * Bedrock refuses the JSON Claude Code sends as its user id in `metadata`.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html
 */
export const BEDROCK_RUNTIME_RESPONSES_HOST = Object.freeze({
  implementationId: 'amazon-bedrock-runtime.responses',
  providerId: 'amazon-bedrock',
  displayName: 'Amazon Bedrock',
  providerApiId: 'amazon-bedrock-runtime-responses',
  providerApiDisplayName: 'Amazon Bedrock Runtime OpenAI Responses',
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
  continuationDomainId: 'amazon-bedrock-runtime.responses.conversation',
  refusesRequestMetadata: true,
} as const);

const HOST_ROWS = Object.freeze([
  BEDROCK_RUNTIME_RESPONSES_HOST,
  // Nebius Token Factory documents a Responses API at /v1/responses beside its
  // Chat API, on the same host and key
  // (https://docs.tokenfactory.nebius.com/api-reference/inference/create-a-response.md).
  Object.freeze({
    implementationId: 'nebius.responses',
    providerId: 'nebius',
    displayName: 'Nebius',
    providerApiId: 'nebius-responses',
    providerApiDisplayName: 'Nebius OpenAI Responses',
    origin: 'https://api.tokenfactory.nebius.com',
    providerTenantId: 'nebius-default',
    credential: 'NEBIUS_API_KEY',
    continuationDomainId: 'nebius.responses.conversation',
  }),
  // Upstage documents a Responses API at /v1/responses beside its Chat API, on
  // the same host and key, for Solar Pro 4 and Solar Mini 4.5. It refuses
  // `store: true` and `previous_response_id`, which the router never sends
  // (https://console.upstage.ai/api/responses).
  // Its streamed text events carry no `logprobs` (probed 2026-12-13).
  Object.freeze({
    implementationId: 'upstage.responses',
    providerId: 'upstage',
    displayName: 'Upstage',
    providerApiId: 'upstage-responses',
    providerApiDisplayName: 'Upstage OpenAI Responses',
    origin: 'https://api.upstage.ai',
    providerTenantId: 'upstage-default',
    credential: 'UPSTAGE_API_KEY',
    continuationDomainId: 'upstage.responses.conversation',
    streamsTextWithoutLogprobs: true,
  }),
  // Wafer serves /v1/responses beside its Chat API, on the same host and key.
  // Its streamed text events carry no `logprobs` (probed 2026-12-17).
  Object.freeze({
    implementationId: 'wafer.responses',
    providerId: 'wafer',
    displayName: 'Wafer',
    providerApiId: 'wafer-responses',
    providerApiDisplayName: 'Wafer OpenAI Responses',
    origin: 'https://pass.wafer.ai',
    providerTenantId: 'wafer-default',
    credential: 'WAFER_API_KEY',
    continuationDomainId: 'wafer.responses.conversation',
    streamsTextWithoutLogprobs: true,
  }),
] as const) satisfies readonly ResponsesHost[];

export const RESPONSES_HOSTS: readonly ResponsesHost[] = HOST_ROWS;

export function responsesHost(implementationId: string): ResponsesHost | undefined {
  return RESPONSES_HOSTS.find((host) => host.implementationId === implementationId);
}

/** The profile a row's operations name: its own declared profile, else its OpenAI-compatible row's bearer key. */
export function responsesHostAuthProfileId(host: ResponsesHost): string {
  const declared = Object.keys(host.authProfiles ?? {});
  if (declared.length > 1) throw new Error(`Responses host ${host.implementationId} declares more than one auth profile`);
  return declared[0] ?? `${host.providerId}.bearer`;
}
