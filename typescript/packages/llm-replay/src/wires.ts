import type { IncomingHttpHeaders } from "node:http";
import { createRequestAuthorizerRegistry, type AwsSigV4AuthProfile, type FinalProviderRequest } from "@tokedex/core/provider-utils";
import { openAiCompatibleHost } from "@tokedex/openai-compatible";
import { BEDROCK_CONVERSE_HOST, BEDROCK_RUNTIME_CHAT_HOST } from "@tokedex/provider-configuration/bedrock-hosts";
import { RESPONSES_HOSTS, type ResponsesHost } from "@tokedex/provider-configuration/responses-hosts";
import { AZURE_MESSAGES_HOST, BEDROCK_MESSAGES_HOST } from "@tokedex/provider-configuration/messages-hosts";
import { VERTEX_CHAT_HOST, VERTEX_GENERATE_CONTENT_HOST, VERTEX_MESSAGES_HOST } from "@tokedex/provider-configuration/vertex-hosts";

import type { JsonRecord } from "./json.js";

/**
 * The provider-boundary table: one entry per provider wire a gateway can
 * emit through the loopback proxy. The loopback rewrite keeps the upstream
 * path and names the upstream host in an `_upstream` tag (path-tags.ts): a
 * tagged request matches only its own host's entries, since providers share
 * paths. An untagged request is classified from its path alone.
 *
 * Every entry carries the record-mode contract for its provider: the real
 * upstream origin, the auth-header swap, the placeholder the caller must
 * have presented, and the credential-looking patterns that abort a
 * recording.
 */

/**
 * The placeholder credential a gateway presents on every provider auth
 * header when it targets the loopback proxy. Real keys exist only in the
 * recorder process and are swapped in on the outbound leg.
 */
const LOCAL_PLACEHOLDER = "local-provider-stub";

/**
 * The access key id a gateway signs with, beside the placeholder secret, when
 * it targets the loopback proxy. A request signed with any other key id is a
 * real signature and aborts the exchange.
 */
const LOCAL_PLACEHOLDER_ACCESS_KEY_ID = "AKIDLOCALREPLAYSTUB";

/** Path-match details a wire entry extracts from the observed URL. */
interface WireMatch {
  model?: string;
  streaming?: boolean;
}

interface ProviderWireEntry {
  authHeaders(
    apiKey: string,
    inbound: IncomingHttpHeaders,
  ): Record<string, string>;
  credential: string;
  credentialLike(headers: IncomingHttpHeaders): boolean;
  match(url: URL): WireMatch | undefined;
  modelFrom(body: JsonRecord, match: WireMatch): string | undefined;
  placeholderPresented(headers: IncomingHttpHeaders): boolean;
  provider: string;
  streamRequested(body: JsonRecord, match: WireMatch): boolean;
  upstreamBase: string;
  wire: string;
  /**
   * A templated-slot wire (an account in the path, a resource in the host)
   * bound for one recording: the gateway resolves the slot with a synthetic
   * value, so the real one stays in the recorder. `templatePath` turns the
   * matched path back into its template, which is what is classified and
   * recorded; `resolvePath` and `forwardBase` put the real value on the
   * outbound request only; `recordedOrigin` is the template origin a row
   * names; and `sensitiveValues` are the real values, redacted from every row.
   */
  templatePath?(pathname: string): string;
  resolvePath?(templatePath: string): string;
  forwardBase?: string;
  recordedOrigin?: string;
  sensitiveValues?: readonly string[];
  /**
   * A signing wire's outbound headers, in place of `authHeaders`: the proxy
   * signs the exact request it forwards, after any body rewrite, with the
   * recorder's own credential and companions.
   */
  signUpstream?(
    request: FinalProviderRequest,
    credentials: Readonly<Record<string, string>>,
    registerSensitiveValues: (...values: readonly string[]) => void,
  ): Promise<Readonly<Record<string, string>>>;
  /**
   * How a streamed answer is framed when it is not server-sent events:
   * Bedrock InvokeModelWithResponseStream and ConverseStream use AWS events.
   */
  streamFraming?: "aws-event-stream";
}

function headerText(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

// What every JSON wire with the model and stream flag in its body shares.
function jsonBodyWire(provider: string, credential: string, upstreamBase: string, path: string, wire: string) {
  return {
    credential,
    match: (url: URL) => (url.pathname === path ? {} : undefined),
    modelFrom: (body: JsonRecord) =>
      typeof body.model === "string" ? body.model : undefined,
    provider,
    streamRequested: (body: JsonRecord) => body.stream === true,
    upstreamBase,
    wire,
  };
}

function bearerJsonWire(provider: string, credential: string, upstreamBase: string, path: string, credentialPattern: RegExp, wire: string): ProviderWireEntry {
  return Object.freeze({
    ...jsonBodyWire(provider, credential, upstreamBase, path, wire),
    authHeaders: (apiKey: string) => ({ authorization: `Bearer ${apiKey}` }),
    credentialLike: (headers: IncomingHttpHeaders) =>
      credentialPattern.test(headerText(headers.authorization)),
    placeholderPresented: (headers: IncomingHttpHeaders) =>
      headers.authorization === `Bearer ${LOCAL_PLACEHOLDER}`,
  });
}

const SIGV4_KEY_ID = /^AWS4-HMAC-SHA256 Credential=([^/\s,]+)\//u;
const BEDROCK_INVOKE_PATH = /^\/model\/([^/]+)\/(invoke|invoke-with-response-stream)$/u;
const BEDROCK_CONVERSE_PATH = /^\/model\/([^/]+)\/(converse|converse-stream)$/u;
const sigV4Signer = createRequestAuthorizerRegistry({ kinds: ["aws-sigv4"] });

// A SigV4 wire records by re-signing: the gateway signs for the loopback proxy
// with the placeholder pair, and the proxy signs the forwarded request again
// with the gateway's own SigV4 authorizer and the recorder's key. A signature
// under any other key id, or a session token, is a real credential. The proxy
// buffers a signed answer, streamed or not, and checks it whole before the
// gateway or a row sees it.
function sigV4Recording(provider: string, credential: string, profile: AwsSigV4AuthProfile) {
  return {
    authHeaders: (): Record<string, string> => {
      throw new Error(`${provider} signs each forwarded request; use signUpstream`);
    },
    credentialLike: (headers: IncomingHttpHeaders) => {
      const authorization = headerText(headers.authorization);
      return headers["x-amz-security-token"] !== undefined
        || (/AWS4-HMAC-SHA256/u.test(authorization) && SIGV4_KEY_ID.exec(authorization)?.[1] !== LOCAL_PLACEHOLDER_ACCESS_KEY_ID);
    },
    placeholderPresented: (headers: IncomingHttpHeaders) =>
      SIGV4_KEY_ID.exec(headerText(headers.authorization))?.[1] === LOCAL_PLACEHOLDER_ACCESS_KEY_ID,
    signUpstream: (request: FinalProviderRequest, credentials: Readonly<Record<string, string>>, registerSensitiveValues: (...values: readonly string[]) => void) =>
      sigV4Signer.authorizer(profile, { tenantId: "llm-replay", providerTenantId: "llm-replay", reference: credential }, {
        candidateId: credential,
        read: () => credentials[credential] ?? "",
        readCompanion: (name: string) => credentials[name],
      })(request, { signal: AbortSignal.timeout(30_000), registerSensitiveValues }),
  };
}

// An OpenAI-compatible host signed with SigV4, such as Bedrock's Mantle
// endpoint: the model and stream flag travel in the body, and the signing
// profile is the host row's own.
function sigV4JsonWire(providerId: string, path: string, wire: string): ProviderWireEntry {
  const host = openAiCompatibleHost(providerId);
  if (host?.authProfile?.type !== "aws-sigv4") throw new Error(`${providerId} is not a SigV4 host`);
  return Object.freeze({
    ...jsonBodyWire(providerId, host.credential, new URL(host.origin).origin, path, wire),
    ...sigV4Recording(providerId, host.credential, host.authProfile),
  });
}

// Bedrock Runtime's own OpenAI-compatible routes, beside Mantle: the origin
// carries the `/openai` segment, so the wire path does too.
function bedrockRuntimeOpenAiWire(host: typeof BEDROCK_RUNTIME_CHAT_HOST, path: string, wire: string): ProviderWireEntry {
  const [profile] = Object.values(host.authProfiles) as AwsSigV4AuthProfile[];
  const origin = new URL(host.origin);
  return Object.freeze({
    ...jsonBodyWire(host.providerId, host.credential, origin.origin, `${origin.pathname}${path}`, wire),
    ...sigV4Recording(host.providerId, host.credential, profile!),
  });
}

// A Responses host row's wire: the row's origin path, then `/v1/responses`, signed
// with the row's own profile or sent with its bearer key.
function responsesHostWire(host: ResponsesHost): ProviderWireEntry {
  const origin = new URL(host.origin);
  const path = `${origin.pathname.replace(/\/$/u, "")}/v1/responses`;
  if (host.authProfiles === undefined) {
    return bearerJsonWire(host.providerId, host.credential, origin.origin, path, /Bearer (?!local-provider-stub)\S{20,}/u, "responses");
  }
  const [profile] = Object.values(host.authProfiles) as AwsSigV4AuthProfile[];
  return Object.freeze({
    ...jsonBodyWire(host.providerId, host.credential, origin.origin, path, "responses"),
    ...sigV4Recording(host.providerId, host.credential, profile!),
  });
}

// Bedrock InvokeModel. The model travels in the path, and so does streaming:
// InvokeModelWithResponseStream answers in AWS event-stream frames.
function bedrockInvokeWire(): ProviderWireEntry {
  const { credential, providerId } = BEDROCK_MESSAGES_HOST;
  const [profile] = Object.values(BEDROCK_MESSAGES_HOST.authProfiles);
  return Object.freeze({
    ...sigV4Recording(providerId, credential, profile!),
    credential,
    match: (url: URL) => {
      const matched = BEDROCK_INVOKE_PATH.exec(url.pathname);
      return matched === null
        ? undefined
        : { model: decodeURIComponent(matched[1] ?? ""), streaming: matched[2] === "invoke-with-response-stream" };
    },
    modelFrom: (_body: JsonRecord, match: WireMatch) => match.model,
    provider: providerId,
    streamFraming: "aws-event-stream" as const,
    streamRequested: (_body: JsonRecord, match: WireMatch) => match.streaming === true,
    // The region is a host label, so the seed origin keeps the template; the compiled recorder replaces it.
    upstreamBase: new URL(BEDROCK_MESSAGES_HOST.origin).origin,
    wire: "messages",
  });
}

// The recorder's token exchange runs on the global fetch it is given when it
// records, so a test can stand in for the token endpoint.
const oauthExchanger = createRequestAuthorizerRegistry({ kinds: ["oauth2-jwt-bearer"], fetch: (input, init) => globalThis.fetch(input, init) });
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// Vertex records by re-authorizing, as SigV4 wires re-sign: the gateway
// presents the placeholder bearer token to the loopback proxy, and the proxy
// exchanges the recorder's own service-account key for an access token with
// the gateway's OAuth 2.0 JWT bearer authorizer and sends that upstream. Any
// other bearer token or a Gemini API key is a real credential. Every Vertex
// row shares the account, so the three wires share this recording; streamed
// exchanges are refused, like every re-authorized wire's.
type VertexHost = typeof VERTEX_GENERATE_CONTENT_HOST | typeof VERTEX_MESSAGES_HOST | typeof VERTEX_CHAT_HOST;
function vertexRecording(host: VertexHost) {
  const [profile] = Object.values(host.authProfiles);
  return {
    authHeaders: (): Record<string, string> => {
      throw new Error(`${host.providerId} exchanges its key for a token on each forwarded request; use signUpstream`);
    },
    credential: host.credential,
    credentialLike: (headers: IncomingHttpHeaders) =>
      /^Bearer (?!local-provider-stub$)\S+/u.test(headerText(headers.authorization)) || headers["x-goog-api-key"] !== undefined,
    placeholderPresented: (headers: IncomingHttpHeaders) => headers.authorization === `Bearer ${LOCAL_PLACEHOLDER}`,
    provider: host.providerId,
    signUpstream: (request: FinalProviderRequest, credentials: Readonly<Record<string, string>>, registerSensitiveValues: (...values: readonly string[]) => void) =>
      oauthExchanger.authorizer(profile!, { tenantId: "llm-replay", providerTenantId: "llm-replay", reference: host.credential }, {
        candidateId: host.credential,
        read: () => credentials[host.credential] ?? "",
      })(request, { signal: AbortSignal.timeout(30_000), registerSensitiveValues }),
  };
}

/** A Vertex row's global address, whose project the compiled recorder resolves. */
function vertexGlobalBase(host: VertexHost): URL {
  return new URL(host.templates.find((template) => !Object.hasOwn(template.slots, "location"))!.origin);
}

// Gemini on Vertex: the model travels in the path of the global address.
function vertexGenerateContentWire(): ProviderWireEntry {
  const base = vertexGlobalBase(VERTEX_GENERATE_CONTENT_HOST);
  const path = new RegExp(`^${escapeRegExp(base.pathname)}/publishers/google/models/([^:/]+):(generateContent|streamGenerateContent)$`, "u");
  return Object.freeze({
    ...vertexRecording(VERTEX_GENERATE_CONTENT_HOST),
    match: (url: URL) => {
      const matched = path.exec(url.pathname);
      return matched === null ? undefined : { model: decodeURIComponent(matched[1] ?? ""), streaming: matched[2] === "streamGenerateContent" };
    },
    modelFrom: (_body: JsonRecord, match: WireMatch) => match.model,
    streamRequested: (_body: JsonRecord, match: WireMatch) => match.streaming === true,
    upstreamBase: base.origin,
    wire: "generate-content",
  });
}

// Claude on Vertex: the Messages body under Anthropic's publisher path of the
// global address, the model in the path and streaming in the path's verb.
function vertexMessagesWire(): ProviderWireEntry {
  const base = vertexGlobalBase(VERTEX_MESSAGES_HOST);
  const path = new RegExp(`^${escapeRegExp(base.pathname)}/publishers/anthropic/models/([^:/]+):(rawPredict|streamRawPredict)$`, "u");
  return Object.freeze({
    ...vertexRecording(VERTEX_MESSAGES_HOST),
    match: (url: URL) => {
      const matched = path.exec(url.pathname);
      return matched === null ? undefined : { model: decodeURIComponent(matched[1] ?? ""), streaming: matched[2] === "streamRawPredict" };
    },
    modelFrom: (_body: JsonRecord, match: WireMatch) => match.model,
    streamRequested: (_body: JsonRecord, match: WireMatch) => match.streaming === true,
    upstreamBase: base.origin,
    wire: "messages",
  });
}

// Partner models on Vertex: the Chat body at Vertex's OpenAI endpoint, the
// model in the body. The global address seeds the entry; the compiled
// recorder resolves the deployment's own address, global or regional.
function vertexChatWire(): ProviderWireEntry {
  const base = vertexGlobalBase(VERTEX_CHAT_HOST);
  return Object.freeze({
    ...jsonBodyWire(VERTEX_CHAT_HOST.providerId, VERTEX_CHAT_HOST.credential, base.origin, `${base.pathname}${VERTEX_CHAT_HOST.nativeTransport.requestPath}`, "chat-completions"),
    ...vertexRecording(VERTEX_CHAT_HOST),
  });
}

// Bedrock Converse shares the runtime host with InvokeModel, so it is its own
// wire, told apart by path. Both APIs use AWS frames but different events.
function bedrockConverseWire(): ProviderWireEntry {
  const { credential, providerId } = BEDROCK_CONVERSE_HOST;
  const [profile] = Object.values(BEDROCK_CONVERSE_HOST.authProfiles);
  return Object.freeze({
    ...sigV4Recording(providerId, credential, profile!),
    credential,
    match: (url: URL) => {
      const matched = BEDROCK_CONVERSE_PATH.exec(url.pathname);
      return matched === null ? undefined : { model: decodeURIComponent(matched[1] ?? ""), streaming: matched[2] === "converse-stream" };
    },
    modelFrom: (_body: JsonRecord, match: WireMatch) => match.model,
    provider: providerId,
    streamFraming: "aws-event-stream" as const,
    streamRequested: (_body: JsonRecord, match: WireMatch) => match.streaming === true,
    // The region is a host label, so the seed origin keeps the template; the compiled recorder replaces it.
    upstreamBase: new URL(BEDROCK_CONVERSE_HOST.origin).origin,
    wire: "converse",
  });
}

// A Snowflake key-pair wire signs its own JWT with the user's key, so, as with
// SigV4, recording by swapping a static key is refused: no placeholder is
// accepted, and any bearer token or token-type header reads as a credential.
function keyPairJwtJsonWire(provider: string, credential: string, upstreamBase: string, path: string, wire: string): ProviderWireEntry {
  return Object.freeze({
    ...jsonBodyWire(provider, credential, upstreamBase, path, wire),
    authHeaders: () => {
      throw new Error(`${provider} signs its requests with a key-pair JWT; recording it is not supported`);
    },
    credentialLike: (headers: IncomingHttpHeaders) =>
      /^Bearer (?!local-provider-stub$)\S+/u.test(headerText(headers.authorization)) || headers["x-snowflake-authorization-token-type"] !== undefined,
    placeholderPresented: () => false,
  });
}

// The gateway's Anthropic client stamps its own anthropic-version and passes
// the caller's betas on; the recorder forwards both verbatim so the upstream
// sees the protocol revision and beta fields the live path sends. Without the
// beta a request carrying a beta field, such as context_management, is refused.
function messagesWire(provider: string, credential: string, upstreamBase: string, path: string, credentialPattern: RegExp): ProviderWireEntry {
  return Object.freeze({
    authHeaders: (apiKey: string, inbound: IncomingHttpHeaders) => ({
      "x-api-key": apiKey,
      ...Object.fromEntries(
        (["anthropic-version", "anthropic-beta"] as const).flatMap((name) => {
          const value = inbound[name];
          return typeof value === "string" ? [[name, value]] : [];
        }),
      ),
    }),
    ...jsonBodyWire(provider, credential, upstreamBase, path, "messages"),
    credentialLike: (headers: IncomingHttpHeaders) =>
      credentialPattern.test(headerText(headers["x-api-key"])),
    placeholderPresented: (headers: IncomingHttpHeaders) =>
      headers["x-api-key"] === LOCAL_PLACEHOLDER,
  });
}

// A Messages host that takes its key as a bearer token (Z.ai) rather than
// Anthropic's `x-api-key`; the version and beta headers pass as above.
function bearerMessagesWire(provider: string, credential: string, upstreamBase: string, path: string, credentialPattern: RegExp): ProviderWireEntry {
  const messages = messagesWire(provider, credential, upstreamBase, path, credentialPattern);
  return Object.freeze({
    ...messages,
    authHeaders: (apiKey: string, inbound: IncomingHttpHeaders) => {
      const { "x-api-key": _key, ...versioned } = messages.authHeaders(apiKey, inbound);
      return { authorization: `Bearer ${apiKey}`, ...versioned };
    },
    credentialLike: (headers: IncomingHttpHeaders) =>
      credentialPattern.test(headerText(headers.authorization)),
    placeholderPresented: (headers: IncomingHttpHeaders) =>
      headers.authorization === `Bearer ${LOCAL_PLACEHOLDER}`,
  });
}

const GOOGLE_PATH_PATTERN =
  /^\/v1beta\/models\/([^:/]+):(generateContent|streamGenerateContent)$/u;

const PROVIDER_WIRES: readonly ProviderWireEntry[] = Object.freeze([
  bearerJsonWire("openai", "OPENAI_API_KEY", "https://api.openai.com", "/v1/responses", /sk-/u, "responses"),
  bearerJsonWire("openai", "OPENAI_API_KEY", "https://api.openai.com", "/v1/chat/completions", /sk-/u, "chat-completions"),
  messagesWire("anthropic", "ANTHROPIC_API_KEY", "https://api.anthropic.com", "/v1/messages", /sk-ant-/u),
  Object.freeze({
    authHeaders: (apiKey: string) => ({ "x-goog-api-key": apiKey }),
    credential: "GOOGLE_AI_API_KEY",
    credentialLike: (headers: IncomingHttpHeaders) =>
      /AIza/u.test(headerText(headers["x-goog-api-key"])),
    // Google's model id travels in the URL path, with the streaming variant
    // marked by the streamGenerateContent method.
    match: (url: URL) => {
      const matched = GOOGLE_PATH_PATTERN.exec(url.pathname);
      if (matched === null) return undefined;
      return {
        model: decodeURIComponent(matched[1] ?? ""),
        streaming: matched[2] === "streamGenerateContent",
      };
    },
    modelFrom: (_body: JsonRecord, match: WireMatch) => match.model,
    placeholderPresented: (headers: IncomingHttpHeaders) =>
      headers["x-goog-api-key"] === LOCAL_PLACEHOLDER,
    provider: "google",
    streamRequested: (_body: JsonRecord, match: WireMatch) =>
      match.streaming === true,
    upstreamBase: "https://generativelanguage.googleapis.com",
    wire: "generate-content",
  }),
  // Hosts on OpenAI's wires. An untagged path stays OpenAI's.
  bearerJsonWire("xai", "XAI_API_KEY", "https://api.x.ai", "/v1/chat/completions", /xai-/u, "chat-completions"),
  bearerJsonWire("xai", "XAI_API_KEY", "https://api.x.ai", "/v1/responses", /xai-/u, "responses"),
  bearerJsonWire("fireworks", "FIREWORKS_API_KEY", "https://api.fireworks.ai", "/inference/v1/chat/completions", /fw_/u, "chat-completions"),
  bearerJsonWire("deepinfra", "DEEPINFRA_API_KEY", "https://api.deepinfra.com", "/v1/openai/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("novita", "NOVITA_API_KEY", "https://api.novita.ai", "/openai/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("deepseek", "DEEPSEEK_API_KEY", "https://api.deepseek.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("stepfun", "STEPFUN_API_KEY", "https://api.stepfun.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("xiaomi", "XIAOMI_API_KEY", "https://api.xiaomimimo.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("zai", "ZAI_API_KEY", "https://api.z.ai", "/api/paas/v4/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  // And on the Anthropic Messages wire, under /api/anthropic, with the same key as a bearer.
  bearerMessagesWire("zai", "ZAI_API_KEY", "https://api.z.ai", "/api/anthropic/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("coreweave", "COREWEAVE_API_KEY", "https://api.inference.wandb.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("kimi", "MOONSHOT_API_KEY", "https://api.moonshot.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("baseten", "BASETEN_API_KEY", "https://inference.baseten.co", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("baseten", "BASETEN_API_KEY", "https://inference.baseten.co", "/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("togetherai", "TOGETHERAI_API_KEY", "https://api.together.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("togetherai", "TOGETHERAI_API_KEY", "https://api.together.ai", "/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  // MiniMax serves its own models on the Anthropic Messages wire, under /anthropic.
  messagesWire("minimax", "MINIMAX_API_KEY", "https://api.minimax.io", "/anthropic/v1/messages", /^(?!local-provider-stub$)\S{20,}$/u),
  // DeepInfra and Novita share that path, so they follow it: an untagged request there stays MiniMax's.
  bearerMessagesWire("deepinfra", "DEEPINFRA_API_KEY", "https://api.deepinfra.com", "/anthropic/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerMessagesWire("novita", "NOVITA_API_KEY", "https://api.novita.ai", "/anthropic/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  // And on OpenAI's Chat wire, under /v1, with the same key.
  bearerJsonWire("minimax", "MINIMAX_API_KEY", "https://api.minimax.io", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  // A template is not an upstream destination. The compiled recorder already
  // replaces this seed with the validated runtime origin and exact path.
  messagesWire(AZURE_MESSAGES_HOST.providerId, AZURE_MESSAGES_HOST.credential,
    new URL(AZURE_MESSAGES_HOST.origin).origin, `${new URL(AZURE_MESSAGES_HOST.origin).pathname}/v1/messages`, /^(?!local-provider-stub$)\S+$/u),
  bearerJsonWire("wafer", "WAFER_API_KEY", "https://pass.wafer.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("digitalocean", "DIGITALOCEAN_API_KEY", "https://inference.do-ai.run", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("nebius", "NEBIUS_API_KEY", "https://api.tokenfactory.nebius.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("siliconflow", "SILICONFLOW_API_KEY", "https://api.siliconflow.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("mistral", "MISTRAL_API_KEY", "https://api.mistral.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("parasail", "PARASAIL_API_KEY", "https://api.parasail.io", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("gmi", "GMI_API_KEY", "https://api.gmi-serving.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("gmi", "GMI_API_KEY", "https://api.gmi-serving.com", "/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("makora", "MAKORA_API_KEY", "https://inference.makora.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("makora", "MAKORA_API_KEY", "https://inference.makora.com", "/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("crusoe", "CRUSOE_API_KEY", "https://managed-inference-api-proxy.crusoecloud.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("crusoe", "CRUSOE_API_KEY", "https://managed-inference-api-proxy.crusoecloud.com", "/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("alibaba", "DASHSCOPE_API_KEY", "https://dashscope-intl.aliyuncs.com", "/compatible-mode/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  // And on the Anthropic Messages wire, under /apps/anthropic, with the same bearer key.
  bearerMessagesWire("alibaba", "DASHSCOPE_API_KEY", "https://dashscope-intl.aliyuncs.com", "/apps/anthropic/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("bitdeer", "BITDEER_API_KEY", "https://api-inference.bitdeer.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("bitdeer", "BITDEER_API_KEY", "https://api-inference.bitdeer.ai", "/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("cerebras", "CEREBRAS_API_KEY", "https://api.cerebras.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("celeris", "CELERIS_API_KEY", "https://inference.celeris.ai", "/celeris-1/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("groq", "GROQ_API_KEY", "https://api.groq.com", "/openai/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("multiverse-computing", "COMPACTIFAI_API_KEY", "https://api.compactif.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("sambanova", "SAMBANOVA_API_KEY", "https://api.sambanova.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("scaleway", "SCW_SECRET_KEY", "https://api.scaleway.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("public-ai", "PUBLIC_AI_API_KEY", "https://api.publicai.co", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("thinking-machines", "TINKER_API_KEY", "https://tinker.thinkingmachines.dev", "/services/tinker-prod/oai/api/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("agnes-ng", "AGNES_API_KEY", "https://apihub.agnes-ai.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("arcee", "ARCEE_API_KEY", "https://api.arcee.ai", "/api/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("friendli-ai", "FRIENDLI_AI_API_KEY", "https://api.friendli.ai", "/serverless/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("friendli-ai", "FRIENDLI_AI_API_KEY", "https://api.friendli.ai", "/serverless/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("hyperbolic", "HYPERBOLIC_API_KEY", "https://api.hyperbolic.ai", "/inference/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("inco", "INCO_API_KEY", "https://api.inco.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("tencent", "TENCENT_API_KEY", "https://tokenhub-intl.tencentcloudmaas.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("liquid-ai", "LIQUID_API_KEY", "https://api.liquid.ai", "/openai/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("meta", "META_API_KEY", "https://api.meta.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  // And on the Anthropic Messages wire, at the same host, with the same bearer key.
  bearerMessagesWire("meta", "META_API_KEY", "https://api.meta.ai", "/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  bearerJsonWire("modular", "MODULAR_API_KEY", "https://api.modular.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("reka-ai", "REKA_API_KEY", "https://api.reka.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("sarvam", "SARVAM_API_KEY", "https://api.sarvam.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("upstage", "UPSTAGE_API_KEY", "https://api.upstage.ai", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire("verda", "VERDA_API_KEY", "https://inference.verda.com", "/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("verda", "VERDA_API_KEY", "https://inference.verda.com", "/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  // Account-scoped hosts: the seed path keeps the template (URL-encoded, as a parsed URL holds it); the
  // compiled recorder replaces it with the validated runtime origin and exact path.
  bearerJsonWire("cloudflare", "CLOUDFLARE_WORKERS_AI_API_KEY", "https://api.cloudflare.com",
    new URL("https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1/chat/completions").pathname, /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerJsonWire(AZURE_MESSAGES_HOST.providerId, AZURE_MESSAGES_HOST.credential,
    new URL(AZURE_MESSAGES_HOST.origin).origin, "/openai/v1/chat/completions", /Bearer (?!local-provider-stub)\S+/u, "chat-completions"),
  bearerJsonWire(AZURE_MESSAGES_HOST.providerId, AZURE_MESSAGES_HOST.credential,
    new URL(AZURE_MESSAGES_HOST.origin).origin, "/openai/v1/responses", /Bearer (?!local-provider-stub)\S+/u, "responses"),
  // The region is a host label, so the seed origin keeps the template; the compiled recorder replaces it.
  sigV4JsonWire("amazon-bedrock", "/v1/chat/completions", "chat-completions"),
  bedrockRuntimeOpenAiWire(BEDROCK_RUNTIME_CHAT_HOST, "/v1/chat/completions", "chat-completions"),
  ...RESPONSES_HOSTS.map(responsesHostWire),
  bedrockInvokeWire(),
  bedrockConverseWire(),
  // The account is a host label, so the seed origin keeps the template; the compiled recorder replaces it.
  keyPairJwtJsonWire("snowflake", "SNOWFLAKE_PRIVATE_KEY", new URL("https://{account}.snowflakecomputing.com").origin, "/api/v2/cortex/v1/chat/completions", "chat-completions"),
  // The AWS workspace's instance name is a host label, so the seed origin keeps the template; the compiled recorder replaces it.
  bearerJsonWire("databricks", "DATABRICKS_API_KEY", new URL("https://{instance}.cloud.databricks.com").origin, "/ai-gateway/mlflow/v1/chat/completions", /Bearer (?!local-provider-stub)\S{20,}/u, "chat-completions"),
  bearerMessagesWire("databricks", "DATABRICKS_API_KEY", new URL("https://{instance}.cloud.databricks.com").origin, "/ai-gateway/anthropic/v1/messages", /Bearer (?!local-provider-stub)\S{20,}/u),
  // The project is a path segment, so the seed path keeps the template; the compiled recorder replaces it.
  vertexGenerateContentWire(),
  vertexMessagesWire(),
  vertexChatWire(),
]);

/**
 * Resolve an observed request URL to its provider-wire entry, or undefined.
 * With an upstream host, only that host's entries can match.
 */
function matchProviderWire(
  url: URL,
  upstreamHost: string | undefined = undefined,
  entries: readonly ProviderWireEntry[] = PROVIDER_WIRES,
): { entry: ProviderWireEntry; match: WireMatch } | undefined {
  for (const entry of entries) {
    if (
      upstreamHost !== undefined &&
      new URL(entry.upstreamBase).host !== upstreamHost
    ) {
      continue;
    }
    const match = entry.match(url);
    if (match !== undefined) return { entry, match };
  }
  return undefined;
}

export { LOCAL_PLACEHOLDER, LOCAL_PLACEHOLDER_ACCESS_KEY_ID, PROVIDER_WIRES, matchProviderWire };
export type { ProviderWireEntry, WireMatch };
