import type { CanonicalNode, SensitiveReference } from './values.js';
import type { FidelityPolicy, FidelityReport } from './fidelity-types.js';
import type { CanonicalResponseRequest } from './request.js';
import type { SensitiveValueResolver, DecodeResult } from './provider-contract.js';
import type { ModelInvocationResult } from './response.js';
import type { ModelStreamEvent } from './stream-events.js';

/** Name of a known kind of calling client; other strings are allowed for clients not listed. */
export type ClientProfileId =
  | 'generic'
  | 'openai-sdk'
  | 'anthropic-sdk'
  | 'codex-cli'
  | 'claude-code'
  | 'github-copilot-cli'
  | 'github-copilot-vscode-agent'
  | (string & {});

/** Facts about an incoming client request that decoding and encoding depend on. */
export interface IngressRequestContext extends CanonicalNode {
  /** Wire dialect the client request arrived in. */
  readonly dialect:
    | 'openai.responses'
    | 'openai.chat_completions'
    | 'openai.completions'
    | 'anthropic.messages';
  /** Kind of client that sent the request. */
  readonly clientProfile: ClientProfileId;
  /** Endpoint the client called, such as a request path. */
  readonly endpoint: string;
  /** How the request and response travel: a single JSON body, server-sent events, or a WebSocket. */
  readonly transport: 'json' | 'sse' | 'websocket';
  /** How strictly the request must map onto the provider. */
  readonly fidelityPolicy: FidelityPolicy;
  /** Where `fidelityPolicy` came from: a canonical request field, an endpoint header or an SDK option. */
  readonly fidelityPolicySource?: 'canonical_field' | 'endpoint_header' | 'sdk_option';
  /** API version of the client request. */
  readonly apiVersion?: string;
  /** Beta feature names of the client request. */
  readonly betaFeatures?: readonly string[];
  /** Id of the request. */
  readonly requestId?: string;
}

/** A decoded client request together with the ingress facts it arrived with. */
export interface CanonicalInvocationRequest extends CanonicalNode {
  /** The request in canonical form. */
  readonly request: CanonicalResponseRequest;
  /** How the request arrived. */
  readonly ingress: IngressRequestContext;
}

/** Holds secret strings for one invocation and hands back references to them. */
export interface SensitiveValueRegistry extends SensitiveValueResolver {
  /** Stores a secret and returns a transient reference to it. */
  store(value: string): SensitiveReference;
  /** Discards every stored secret; the registry refuses further use. */
  dispose(): void;
}

/** What a public ingress codec needs to decode a client request. */
export interface PublicIngressContext {
  /** Facts about the incoming request. */
  readonly request: IngressRequestContext;
  /** Registry that receives the secrets found in the request. */
  readonly sensitiveValues: SensitiveValueRegistry;
}

/** Decodes the requests clients send to the router in one dialect. */
export interface PublicIngressCodec<WireRequest> {
  /** Client dialect this codec reads. */
  readonly dialect: IngressRequestContext['dialect'];
  /** Request paths this codec serves. */
  readonly endpoints: readonly string[];
  /** Decodes a client request body into a canonical request. */
  decode(body: WireRequest, context: PublicIngressContext): DecodeResult<CanonicalInvocationRequest>;
  /** Reports the fidelity issues found in the client request. The OpenAI Responses codec does this by attempting the decode and reporting what it rejects. */
  analyze(body: WireRequest, context: IngressRequestContext): FidelityReport;
}

/** Encodes canonical results into the responses and streams a client expects in one dialect. */
export interface PublicEgressCodec<WireResponse, WireEvent> {
  /** Client dialect this codec writes. */
  readonly dialect: IngressRequestContext['dialect'];
  /** Encodes a complete invocation result as a client response body. */
  encodeResponse(value: ModelInvocationResult, context: IngressRequestContext): WireResponse;
  /** Encodes one stream event as zero or more client stream events. */
  encodeEvent(value: ModelStreamEvent, context: IngressRequestContext): readonly WireEvent[];
  /** Reports the fidelity issues found in the result, plus the degradations of its fidelity decision. The OpenAI Responses codec does this by attempting the encode and reporting what it rejects. */
  analyzeResponse(value: ModelInvocationResult, context: IngressRequestContext): FidelityReport;
}
