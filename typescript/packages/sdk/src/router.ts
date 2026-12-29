// The SDK's Router serves the compiled catalogue in process: a third host
// beside the self-host gateway and the managed Worker, calling the same
// `serveCompiled` session. Models come from the reviewed catalogue, or from
// custom models or a caller-selected upstream model served by a reviewed
// provider. Routing within a model is the catalogue's.

import { toolReport } from './schema-failure.js';
import { createReplayableChatSdkStreamProjector, decodeChatSdkRequest, encodeReplayableChatSdkResponse } from '@tokedex/codecs/openai-chat';
import type {
  ChatCallOptions,
  ChatDelta,
  ChatLane,
  ChatRequest,
  ChatResponse,
  LifecycleObserver,
  RouterLifecycleEvent,
  RunEvent,
  RunOptions,
  RunResult,
  StreamCallOptions,
} from '@tokedex/core';
import { ConfigurationError, run, runStream } from '@tokedex/core';
import {
  createInMemoryContinuationLeaseStore,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type ContinuationLeaseStore,
  type FidelityDecision,
  type FidelityPolicy,
} from '@tokedex/core/ir';
import { AMBIENT_AWS_CREDENTIAL_NAMES, authorizationReady, companionReferences, createRequestAuthorizerRegistry, createWorkloadIdentityMinter, publicAwsRegion, publicDocumentFetch, workloadIdentityPrincipalSet, type WorkloadIdentityMinter } from '@tokedex/core/provider-utils';
import {
  OPERATOR_INPUTS,
  OPERATOR_MESSAGES_API_VERSION,
  OPERATOR_TENANT_ID,
  ProviderHostedError,
  assertProviderHostedModelId,
  compileOperatorAuthority,
  createOperatorAdapterRegistry,
  createOperatorProjectionRegistry,
  installedProviderHostedTemplate, apiSelectionReason, withoutMessagesLimit,
  isOperatorProtocol,
  operatorCredentialPorts,
  providerHostedClientDialects,
  providerHostedProtocols,
  providerHostedShadow,
  providerHostedTemplate,
  type OperatorInput,
  type OperatorModel,
  type OperatorProtocol,
  type ProviderHostedProtocol,
  type ProviderHostedTemplate,
} from '@tokedex/custom-models';
import {
  BACKGROUND_EXECUTION_REFUSAL,
  CompiledBindingError,
  DEFAULT_CONTINUATION_TTL_MS,
  DialectRoutePlan,
  DialectRouteTable,
  GatewayError,
  anthropicMessagesDialectBinding,
  admitDefaultCompiledRouterMetadata,
  assertSingleCandidateRequest,
  compiledDiscoveryRows,
  compiledModelDetail,
  compiledModelRouting,
  createEngine,
  createHealthTracker,
  createInMemoryResponseContinuationStore,
  decodeCompiledRequest,
  googleGenerateContentDialectBinding,
  openAiChatDialectBinding,
  openAiResponsesDialectBinding,
  routeTarget,
  serveCompiled,
  withRequestedFidelity,
  CompiledProviderNotServedError,
  disclosureIndex,
  orderByProviders,
  refuseUnknownProviders,
  requestProviderLayer,
  FIDELITY_POLICY_HEADER,
  PROVIDER_ORDER_HEADER,
  PROVIDER_PIN_HEADER,
  strictFidelityPolicyFromHeader,
  type CompiledEngine,
  type CompiledModelProvider,
  type CompiledProjectedStreamEvent,
  type CompiledServingRefusal,
  type CompiledServingSession,
  type CompiledSlotResolver,
  type DialectBinding,
  type DisclosureIndex,
  type HealthTracker,
  type PublicToolReplayStore,
  type ReservableResponseContinuationStore,
  type TrustedStreamProjection,
  type CompiledAuthenticationResolver,
} from '@tokedex/engine';
import { parseUsdPerMTok, validateCompiledProviderConfiguration, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
  validateCompiledAuthority,
} from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import {
  getInstalledComposition,
  getInstalledRouterPlan,
  createTrustedGatewayModelGroupStrategyRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
  resolveAuthProfile,
  trustedBindingCredentials,
  assertCloudCredentialBinding,
  workloadIdentityOf,
} from '@tokedex/provider-runtime-assets/trusted-composition';
import type { ZodTypeAny, z } from 'zod';
import { GenerateContentResource, MessagesResource, NativeResource, ResponsesResource, nativePath, type NativeOperation } from './native.js';
import { callProviderPin, callerPinError, servedFromReceipt, type Served } from './provider-pin.js';
import { callProviderOrder, routerProviderOrder } from './provider-order.js';
import { callRemainingMs, checkedTimeoutMs, keptCallDeadline, startCallTimeout } from './call-deadline.js';
import { publicStreamValue } from '@tokedex/codecs/internal/public-wire';
import { GatewayHost, type RouterGatewayOptions } from './gateway.js';
import { embeddedBatches, type RouterBatches, type RouterBatchOptions } from './batch.js';
import type { CompiledBatchCapability } from '@tokedex/engine';
import { cancellableStream } from './cancellable-stream.js';
import type {
  ChatCompletion, ChatCompletionChunk, ChatCompletionRequest,
} from './wire.js';

/** Provider credentials by the names the catalogue gives them, such as `OPENAI_API_KEY`. */
export type RouterCredentials = Readonly<Record<string, string | undefined>> | ((name: string) => string | undefined);

/**
 * A model served beside the catalogue: on your own server (`baseUrl`), or on
 * a catalogue provider that serves a model the catalogue does not list
 * (`provider`). Construction never probes it.
 */
export type RouterCustomModel = RouterServerModel | RouterProviderModel;

/**
 * A model a catalogue provider serves that the catalogue does not list. Its
 * address, protocol (where the provider has one) and key are the provider's,
 * read by the names the catalogue gives them, as for any catalogue model.
 * It takes text and tools, and the inputs it lists; it claims no reasoning or
 * structured-output controls.
 */
export interface RouterProviderModel {
  /** The id calls address it by. The `aa/` prefix is reserved. */
  readonly model: string;
  /** The catalogue provider that serves it, such as the id `models.list()` reports for a provider. */
  readonly provider: string;
  /** The provider's own id for the model. */
  readonly upstreamModel: string;
  /** Override the provider API. Defaults to Messages, then Responses, then Chat Completions. */
  readonly protocol?: ProviderHostedProtocol;
  /** On a Messages provider, the most a call may ask for and the default when it sets none. */
  readonly messages?: { readonly maxOutputTokens: number };
  /** Inputs beyond text it accepts. */
  readonly inputs?: readonly OperatorInput[];
  /** Optional USD per million tokens for the default provider order. */
  readonly price?: { readonly free: true } | { readonly input: string; readonly output: string };
  /** Whether `models.list()` lists it. Defaults to true. */
  readonly listed?: boolean;
  /** Never set: the provider's own address serves it. */
  readonly baseUrl?: never;
  /** Never set: the provider's key, by the name the catalogue gives it, authenticates it. */
  readonly apiKey?: never;
}

/** A native text-and-tools endpoint on your own server. */
export type RouterServerModel = {
  /** Never set: a server model names its server, not a provider. */
  readonly provider?: never;
  /** Never set: a server model takes text and function tools only. */
  readonly inputs?: never;
  /** The default provider order applies only to provider-hosted models. */
  readonly price?: never;
  /** The id calls address it by. The `aa/` prefix is reserved. */
  readonly model: string;
  /** The server's origin, for example `http://localhost:11434`. */
  readonly baseUrl: string;
  /** The model id sent upstream. Defaults to `model`. */
  readonly upstreamModel?: string;
  /** Protocol-default authentication: bearer, or x-api-key for Messages. Omit for no auth. */
  readonly apiKey?: string | (() => string);
  /** Whether `models.list()` lists it. Defaults to true. */
  readonly listed?: boolean;
} & ({
  /** The native Messages protocol this endpoint accepts. */
  readonly protocol: 'anthropic.messages';
  /** Explicit Messages wire facts; never inferred from the upstream model name. */
  readonly messages: { readonly apiVersion: string; readonly maxOutputTokens: number };
} | {
  /** The native OpenAI protocol this endpoint accepts. */
  readonly protocol: Exclude<OperatorProtocol, 'anthropic.messages'>;
  /** Messages configuration belongs only to a Messages endpoint. */
  readonly messages?: never;
});

/** Shared continuation state for a {@link Router}. Without it, a Router keeps bounded stored turns in process. */
export interface RouterContinuationOptions {
  /**
   * Distributed deployments supply shared state, this and `leaseStore`
   * together; a standalone Router keeps both in process.
   */
  readonly store?: ReservableResponseContinuationStore;
  /**
   * The provider affinity leases a stored turn's tool calls resume from.
   * Shared with `store`, so a turn served by one Router continues on another.
   */
  readonly leaseStore?: ContinuationLeaseStore;
  /** Shared tool replay custody, used with shared response and lease stores. Defaults to the response store when supported, otherwise bounded local storage. */
  readonly toolStore?: PublicToolReplayStore;
  /** Whose stored turns this Router reads and writes. Required with a shared store. */
  readonly ownerKey?: string;
  /** How long a stored turn stays resumable. */
  readonly ttlMs?: number;
}

/** Construction options for a {@link Router}. */
export interface RouterOptions {
  /** Defaults to the process environment. */
  readonly credentials?: RouterCredentials;
  /** Default provider pin for calls. A call's own `providers` list replaces it. */
  readonly providers?: readonly string[];
  /** OpenAI-compatible servers to serve beside the catalogue. */
  readonly customModels?: readonly RouterCustomModel[];
  /** Embedded Batch receipt identity and account settings. */
  readonly batch?: RouterBatchOptions;
  /** Shared stores, an owner and retention for stored turns. */
  readonly continuation?: RouterContinuationOptions;
  /** Hears every lifecycle event of every call: route selection, attempts, usage and failures. */
  readonly observer?: LifecycleObserver<RouterLifecycleEvent>;
  /** Every provider, custom-model and credential-exchange request goes through it. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  /**
   * Sends the requests for attachment URLs the Router reads itself, for a model
   * that can't read them by URL. The URL is whatever the request names, so the
   * default connects only to public addresses over Node's own network modules.
   * A replacement must do the same, and is called once per redirect hop: it must
   * not follow redirects. URL scheme, redirect, size and time limits still apply.
   */
  readonly documentFetch?: typeof fetch;
  /** A sealed compiled authority to serve in place of the bundled catalogue. */
  readonly authority?: unknown;
  /** The clock for retention, routing health and credential refresh. Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * The providers to try first for each model, most preferred first, keyed by
   * the exact model id a call names, such as
   * `{ 'invented/model': ['fireworks', 'deepinfra'] }`. A call's own
   * `providerOrder` replaces it. See {@link RouterCallOptions.providerOrder}.
   */
  readonly providerOrder?: Readonly<Record<string, readonly string[]>>;
  /**
   * Identity tokens for workload identity federation, by source name. Each
   * source is bound to the one credential binding whose principal may name
   * it, such as `OPENAI_WORKLOAD_IDENTITY`, and `read` returns the current
   * identity token (a projected Kubernetes token, a CI OIDC token). A
   * principal set in that binding is then exchanged for a short-lived provider
   * token. Each exchanged token is read again only after it has rotated.
   */
  readonly identitySources?: Readonly<Record<string, RouterIdentitySource>>;
}

/** One identity token source for {@link RouterOptions.identitySources}. */
export interface RouterIdentitySource {
  /** The credential binding whose principal may name this source. */
  readonly binding: string;
  /** Returns the source's current identity token. */
  readonly read: () => string | Promise<string>;
}

/** Options for one {@link Router} call. */
export interface RouterCallOptions {
  /**
   * Cancels the call wherever it is. A signal from `AbortSignal.timeout(ms)`
   * ends it as a timeout, which an embedded Router reports as a
   * `NetworkError` of subkind `Timeout`. A signal cannot say when it will
   * fire, though, so an embedded Router has no deadline from it to plan
   * retries against: a follow-up turn may start waiting out a provider's
   * `Retry-After` that outlasts the signal, and time out where it would have
   * moved on to the next provider. Set the call's timeout with
   * {@link RouterCallOptions.timeoutMs}, and pass a signal beside it to cancel
   * the call early.
   */
  readonly signal?: AbortSignal;
  /**
   * The call's timeout in milliseconds, a whole number from 0 to 2147483647.
   * It covers preparation, retries, moving to another provider and streamed
   * reads, and ends the call as an `AbortSignal.timeout(ms)` signal would: an
   * embedded Router rejects with a `NetworkError` of subkind `Timeout`. An
   * embedded Router also plans against it: a follow-up turn moves to the next
   * provider rather than wait for a retry it has no time left for. Through a
   * gateway it is a timeout on this client only: no header tells the gateway,
   * which plans its own retries.
   */
  readonly timeoutMs?: number;
  /**
   * The fidelity policy to admit this call under. A Responses request may
   * also name one in its own `fidelity`; when either asks for `strict`, the
   * call is admitted strictly. With neither, the call uses best effort.
   */
  readonly fidelity?: FidelityPolicy;
  /**
   * Hears the fidelity decision each candidate is admitted under, before it
   * is dispatched: its policy, and every degradation a best-effort admission
   * accepted. When a ModelGroup tries several candidates, the last decision
   * is the serving one's.
   */
  readonly onFidelityDecision?: (decision: FidelityDecision) => void;
  /**
   * The providers allowed to serve this call, such as `['fireworks']`. Only
   * they are tried, in the order the model's routing gives them; when none of
   * them can serve, the call raises {@link ProviderNotServedError} rather than
   * going elsewhere. Through a gateway it is the `x-tokedex-provider` header;
   * with that header also set, the call allows only the providers both name.
   * For a model absent from the embedded catalogue, the list also supplies
   * the providers to try with the exact upstream model ID.
   */
  readonly providers?: readonly string[];
  /**
   * The providers to try first, most preferred first, such as
   * `['fireworks', 'deepinfra']`. The model's other providers follow in its
   * own order. It is a preference: a named provider that cannot serve the
   * call is passed over, never an error, and only the first few providers are
   * tried at all. An id that is no provider here is refused. Through a gateway
   * it is the `x-tokedex-provider-order` header; with that header also set,
   * both must name the same order. It replaces the Router's `providerOrder`
   * for the model.
   */
  readonly providerOrder?: readonly string[];
  /** Hears which provider served the call, once, before its result or first stream event. */
  readonly onServed?: (served: Served) => void;
}
/** Per-call controls for a native gateway-dialect resource. */
export interface RouterNativeCallOptions extends RouterCallOptions {
  /**
   * In embedded mode, receives the final report when a buffered reply lost
   * something or the provider's answer was unusual. It can hold only a note, so
   * check `degradations` before you treat it as a loss. Admission stays separate.
   * For a stream, read the report on the terminal event or thrown error. Only a
   * Gemini stream has no field for it, so its report comes here too.
   */
  readonly onResponseProjectionReport?: (decision: FidelityDecision) => void;
  /** Public dialect headers, such as anthropic-version and anthropic-beta; never provider credentials. */
  readonly headers?: Readonly<Record<string, string>>;
}
/** Model, tool registry and step controls for {@link runTools} and {@link streamTools}. */
export type RouterRunOptions<TSchema extends ZodTypeAny = never> = RunOptions<TSchema> & HelperAddress;

interface HelperAddress {
  /** The public model to call. */
  readonly model: string;
  /** Select a native dialect explicitly, including for an unlisted model. */
  readonly clientDialectId?: OperatorProtocol | 'google.generate-content';
  /** The providers allowed to serve every model call of the run, as {@link RouterCallOptions.providers}. */
  readonly providers?: readonly string[];
  /** The providers every model call of the run tries first, as {@link RouterCallOptions.providerOrder}. */
  readonly providerOrder?: readonly string[];
  /** Hears which provider served each model call of the run. */
  readonly onServed?: (served: Served) => void;
  /**
   * The run's timeout in milliseconds, as {@link RouterCallOptions.timeoutMs}:
   * one timeout covers every model call and tool of the run, and running out
   * ends the run with a `NetworkError` of subkind `Timeout`. An embedded Router
   * plans each model call against the time the run has left: a follow-up turn
   * never waits for a retry the run has no time for, and moves to the next
   * provider instead, or ends with its provider's failure when the turn must
   * stay with that provider. A {@link streamTools} run starts the timeout at
   * the first read. The call options' `signal` still cancels the run early.
   */
  readonly timeoutMs?: number;
}

/** What a tool run's lane adds to each model call it makes. */
type LaneRouting = Pick<RouterCallOptions, 'providers' | 'providerOrder' | 'onServed'>;

/** Native Chat Completions resource namespace. */
export interface RouterChat {
  /** Native OpenAI Chat Completions requests and responses. */
  readonly completions: RouterChatCompletions;
}

/** One discovery row per public model and admitted client dialect. */
export interface RouterModel {
  /** Public model ID. */
  readonly id: string;
  /** OpenAI-compatible object discriminator. */
  readonly object: 'model';
  /** Native request dialect accepted at this address. */
  readonly client_dialect_id: string;
  /** Catalogue creation timestamp, when present. */
  readonly created?: number;
  /** The model catalogue owner. */
  readonly owned_by?: string;
  /** Operator-defined model provenance. */
  readonly trust?: 'unreviewed';
  /** Current availability when reported by the gateway. */
  readonly available?: boolean;
  /** Reviewed maximum context length. */
  readonly context_window?: number;
  /** Maximum input length exposed by the serving router. */
  readonly max_input_tokens?: number;
  /** Reviewed native Batch operations and readiness under this credential. */
  readonly native_batch?: readonly (Omit<CompiledBatchCapability, 'unavailableReason'> & {
    readonly unavailableReason?: CompiledBatchCapability['unavailableReason'] | 'managed-key-unavailable' | 'endpoint-not-granted';
  })[];
  /**
   * The providers this Router can route the model to on this API now: the values
   * the `providers` call option can name and be served. Absent for a custom model.
   */
  readonly provider_ids?: readonly string[];
}

/** One model's discovery row with its providers and how it picks among them, as `GET /v1/models/{id}` returns it. */
export interface RouterModelDetail extends RouterModel {
  /** How the model picks a provider; absent for a router, whose members route themselves. */
  readonly routing?: { readonly strategy: string; readonly set_by: 'catalogue' | 'operator'; readonly order?: readonly string[] };
  /** Each provider this Router can route the model to, across its APIs, with its catalogue facts. */
  readonly providers?: readonly CompiledModelProvider[];
}

/** Options for reading one model's details. */
export interface RouterModelRetrieveOptions {
  /** Cancels the lookup. */
  readonly signal?: AbortSignal;
  /** Read the row for this client API, as listed in `client_dialect_id`. */
  readonly clientDialectId?: string;
}

/** Per-dialect model discovery. */
export interface RouterModels {
  /** Read both the OpenAI-compatible data and the reviewed Codex model profiles. */
  discover(options?: { readonly signal?: AbortSignal }): Promise<RouterDiscovery>;
  /** List the public discovery rows visible to this Router. */
  list(options?: { readonly signal?: AbortSignal }): Promise<readonly RouterModel[]>;
  /** One model's row with the providers behind it and how it picks among them. An unknown model is a NotFound refusal. */
  retrieve(model: string, options?: RouterModelRetrieveOptions): Promise<RouterModelDetail>;
}

/** The full GET /v1/models response for the calling principal. */
export interface RouterDiscovery {
  /** OpenAI-compatible list discriminator. */
  readonly object: 'list';
  /** One row per public model and admitted dialect, including custom models. */
  readonly data: readonly RouterModel[];
  /** Client profiles for reviewed models on the same credential. */
  readonly models: readonly {
    readonly slug: string; readonly display_name: string; readonly description: string;
    readonly supported_in_api: boolean; readonly visibility: string; readonly client_dialect_id: string;
    readonly available: boolean; readonly native_batch: NonNullable<RouterModel['native_batch']>;
    readonly context_window?: number; readonly max_context_window?: number; readonly auto_compact_token_limit?: number;
  }[];
}

/** The inference key's own view of configured limits and current usage. */
export interface RouterLimitsView {
  /** Gateway limits discriminator. */
  readonly object: 'limits';
  /** ID of the calling inference key. */
  readonly key_id: string;
  /** Budgets reaching this key. Amounts are present only when disclosed. */
  readonly budgets: readonly {
    readonly scope: string; readonly model?: string; readonly window: string; readonly applies_via: string;
    readonly resets_at: string | null; readonly exhausted: boolean;
    readonly limit_usd?: string; readonly spent_usd?: string; readonly remaining_usd?: string;
  }[];
  /** Current token bucket state for each applicable scope. */
  readonly rate_limits: readonly {
    readonly scope: string; readonly requests_per_minute: number; readonly remaining: number; readonly reset_ms: number;
  }[];
}

/** Gateway-enforced inference-key budgets and rate limits. */
export interface RouterLimits {
  /** Read the calling key's current limits. Unmanaged and embedded routers report Not Found. */
  retrieve(options?: { readonly signal?: AbortSignal }): Promise<RouterLimitsView>;
}

/** Native Gemini GenerateContent calls. */
export type RouterGenerateContent = GenerateContentResource;

/** Native OpenAI Responses requests and events. */
export type RouterResponses = ResponsesResource;
/** Native Anthropic Messages requests and events. */
export type RouterMessages = MessagesResource;
/** Native OpenAI Chat Completions requests and chunks. */
export type RouterChatCompletions = NativeResource<ChatCompletionRequest, ChatCompletion, ChatCompletionChunk>;

const CHAT = openAiChatDialectBinding();
const CUSTOM_BINDINGS = [
  openAiResponsesDialectBinding(),
  CHAT,
  anthropicMessagesDialectBinding(),
  googleGenerateContentDialectBinding(),
];
const PASSTHROUGH_BINDINGS = CUSTOM_BINDINGS.filter((binding) => isOperatorProtocol(binding.clientDialectId));
const BINDINGS = new DialectRouteTable(CUSTOM_BINDINGS);
// Tool orchestration prefers Chat and may use another installed
// dialect. Native resources bind exactly to the dialect the caller selected.
// Each dialect may install several exact projection variants.
const bindingsFor = (...dialects: readonly string[]) => dialects.flatMap((dialect) => BINDINGS.bindings().filter((binding) => binding.clientDialectId === dialect));
const CHAT_FIRST = bindingsFor('openai.chat-completions', 'openai.responses', 'anthropic.messages', 'google.generate-content');
// The most document bytes one call may fetch from URLs it names.
const DOCUMENT_BYTES = 16 * 1024 * 1024;

// Loaded on a Router's first attachment URL: it needs Node's network modules,
// and most Routers never read one.
const publicAddressFetch: typeof fetch = async (input, init) => {
  const { sendToPublicAddress } = await import('./document-transport.js');
  return await sendToPublicAddress(String(input), init ?? {});
};
// A stored turn's write lease, and so the longest one call may run.
const RESERVATION_TTL_MS = 5 * 60_000;
const PASSTHROUGH_MESSAGES_OUTPUT_DEFAULT = 4096;
const ROUTER_PREFIX = 'aa/';

interface ServingHost {
  readonly engine: CompiledEngine;
  readonly plan: DialectRoutePlan;
  readonly tenantId: string;
  /** Names a served deployment's provider and upstream model for routing receipts. */
  readonly disclosure?: DisclosureIndex;
}

interface SdkCustomModel extends OperatorModel {
  readonly baseUrl: string;
  readonly apiKey?: string | (() => string);
}

const toolHosts = new WeakMap<Router, Pick<SdkHost, 'lane'>>();

/** Serve a catalogue in process, or connect all resources to a deployed Tokedex gateway with its URL and API key. */
export class Router {
  /** Native Chat Completions calls. */
  readonly chat: RouterChat;
  /** Native OpenAI Responses calls. */
  readonly responses: RouterResponses;
  /** Native Anthropic Messages calls. */
  readonly messages: RouterMessages;
  /** Native Gemini generation and streaming. */
  readonly generateContent: RouterGenerateContent;
  /** Native Batch job lifecycle. */
  readonly batches: RouterBatches;
  /** Public model discovery for this Router. */
  readonly models: RouterModels;
  /** Inference-key budget and rate-limit discovery. */
  readonly limits: RouterLimits;

  constructor(options: RouterOptions | (RouterGatewayOptions & {
    readonly [K in Exclude<keyof RouterOptions, keyof RouterGatewayOptions>]?: never;
  }) = {}) {
    if (!('baseUrl' in options) && ('apiKey' in options || 'headers' in options || 'onResponseHeaders' in options)) {
      throw new TypeError('Gateway mode requires baseUrl and apiKey');
    }
    if ('baseUrl' in options && Object.keys(options).some((key) => !['baseUrl', 'apiKey', 'fetch', 'headers', 'onResponseHeaders', 'providerOrder'].includes(key))) {
      throw new TypeError('Embedded Router options cannot be combined with a gateway');
    }
    const host = 'baseUrl' in options ? new GatewayHost(options) : new SdkHost(options);
    this.chat = Object.freeze({ completions: new NativeResource<ChatCompletionRequest, ChatCompletion, ChatCompletionChunk>(host, openAiChatDialectBinding()) });
    this.responses = new ResponsesResource(host, openAiResponsesDialectBinding());
    this.messages = new MessagesResource(host, anthropicMessagesDialectBinding());
    this.generateContent = new GenerateContentResource(host, googleGenerateContentDialectBinding());
    this.batches = host.batches;
    this.models = {
      discover: async (call) => host.discover(call?.signal),
      list: async (call) => (await host.discover(call?.signal)).data,
      retrieve: async (model, call) => host.retrieve(model, call),
    };
    this.limits = { retrieve: async (call) => host.limits(call?.signal) };
    toolHosts.set(this, host);
  }
}

class SdkHost {
  readonly batches: RouterBatches;
  readonly #catalogue: ReturnType<typeof catalogueHost>;
  readonly #custom: ServingHost | undefined;
  readonly #withoutLimit?: ServingHost;
  readonly #apiSelections = new Map<string, string>();
  readonly #customIds: ReadonlySet<string>;
  readonly #hostedProviders: ReadonlyMap<string, readonly string[]>;
  readonly #customRoutingProviders: ReadonlySet<string>;
  readonly #catalogueIds: ReadonlySet<string>;
  readonly #providers: readonly string[] | undefined;
  readonly #passthroughHost: (models: readonly SdkCustomModel[]) => ServingHost;
  readonly #store: ReservableResponseContinuationStore;
  readonly #toolStore: PublicToolReplayStore;
  readonly #ownerKey: string;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #observer: LifecycleObserver<RouterLifecycleEvent> | undefined;
  readonly #providerOrder: ReadonlyMap<string, readonly string[]>;

  constructor(options: RouterOptions) {
    this.#providers = callProviderPin(options.providers, undefined);
    this.#providerOrder = routerProviderOrder(options.providerOrder);
    const continuation = options.continuation ?? {};
    if ((continuation.store !== undefined || continuation.toolStore !== undefined) && continuation.ownerKey === undefined) {
      throw configurationError('Router continuation ownerKey is required when a shared store is supplied');
    }
    if (continuation.ownerKey !== undefined && continuation.ownerKey.trim() === '') {
      throw configurationError('Router continuation ownerKey must be a non-empty string');
    }
    if ((continuation.store === undefined) !== (continuation.leaseStore === undefined)) {
      throw configurationError('Router continuation store and leaseStore are shared together, or neither is');
    }
    if (continuation.toolStore !== undefined && continuation.leaseStore === undefined) {
      throw configurationError('Router continuation toolStore requires shared store and leaseStore');
    }
    this.#now = options.now ?? Date.now;
    this.#ttlMs = continuation.ttlMs ?? DEFAULT_CONTINUATION_TTL_MS;
    this.#store = continuation.store ?? createInMemoryResponseContinuationStore({ now: this.#now });
    const combined = this.#store as Partial<PublicToolReplayStore>;
    this.#toolStore = continuation.toolStore ?? (
      typeof combined.getPublicToolTurn === 'function' && typeof combined.reservePublicToolTurn === 'function'
        ? combined as PublicToolReplayStore : createInMemoryResponseContinuationStore({ now: this.#now })
    );
    this.#ownerKey = continuation.ownerKey ?? `sdk_${crypto.randomUUID()}`;
    this.#observer = options.observer;
    const credential = credentialLookup(options.credentials);
    const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    const leases = continuation.leaseStore ?? createInMemoryContinuationLeaseStore({ now: this.#now });
    // One tracker per Router, as the gateway keeps one per process and the
    // Worker one per isolate: provider key cooling reads the failures this
    // Router's calls have met. It replicates nothing, so it holds no timer
    // and ends with the Router.
    const health = createHealthTracker({ now: this.#now });
    const batch = options.batch ?? {};
    const sources = options.identitySources;
    const workloadIdentity = sources === undefined ? undefined : createWorkloadIdentityMinter({ fetch: fetchImpl, now: this.#now, sources: {
      bound: (name, binding) => Object.hasOwn(sources, name) && sources[name]!.binding === binding,
      read: async (name) => {
        if (!Object.hasOwn(sources, name)) throw new CompiledBindingError(`identity source ${name} is not declared`);
        return sources[name]!.read();
      },
    } });
    const authentication = reviewedAuthentication(credential, fetchImpl, this.#now, workloadIdentity);
    const catalogue = catalogueHost(options.authority, credential, fetchImpl, options.documentFetch ?? publicAddressFetch, leases, this.#now, health, batch, authentication);
    this.#catalogue = catalogue;
    const installed = getInstalledRouterPlan();
    this.#catalogueIds = new Set([
      ...installed.input.deploymentGroups, ...(installed.input.modelGroups ?? []), ...installed.installedRouters,
      ...catalogue.authority.deploymentGroups, ...(catalogue.authority.modelGroups ?? []),
    ].map(({ publicModelId }) => publicModelId));
    const activeAuthority = options.authority === undefined ? undefined : catalogue.authority;
    this.#passthroughHost = (models) => customHost(models, fetchImpl, this.#now, health, credential, authentication, leases, { activeAuthority });
    this.batches = embeddedBatches(this.#catalogue.engine, this.#catalogue.tenantId, batch, this.#now, this.#providerOrder, this.#providers);
    const custom = (options.customModels ?? []).map((model, index) => customModel(model, index, this.#catalogue));
    this.#customIds = new Set(custom.map((model) => model.declaration.publicModelId));
    const hostedProviders = new Map<string, string[]>();
    for (const { declaration: { publicModelId, provider } } of custom) {
      if (provider === undefined) continue;
      const members = hostedProviders.get(publicModelId) ?? [];
      members.push(provider);
      hostedProviders.set(publicModelId, members);
    }
    this.#hostedProviders = hostedProviders;
    this.#customRoutingProviders = new Set(custom.length === this.#customIds.size ? []
      : getInstalledRuntime().compiled.deployments.map(({ providerId }) => providerId));
    const alternate = custom.map((entry) => {
      const template = withoutMessagesLimit(entry.declaration);
      if (template === undefined) return entry;
      this.#apiSelections.set(JSON.stringify([entry.declaration.publicModelId, entry.declaration.provider]), apiSelectionReason(template.protocol));
      return { ...entry, declaration: { ...entry.declaration, protocol: template.protocol }, baseUrl: template.deployment.providerApiOrigin };
    });
    if (this.#apiSelections.size > 0) this.#withoutLimit = customHost(alternate, fetchImpl, this.#now, health, credential, authentication, leases);
    this.#custom = custom.length === 0 ? undefined : customHost(custom, fetchImpl, this.#now, health, credential, authentication, leases);
  }

  discover(signal?: AbortSignal): RouterDiscovery {
    signal?.throwIfAborted();
    const entries = [...this.#catalogue.plan.discovery(), ...this.#catalogue.plan.modelGroupDiscovery()];
    const listing = compiledDiscoveryRows(entries, (entry) => entry.nativeBatch ?? []);
    const plan = this.#custom?.plan;
    const custom = (plan === undefined ? [] : [...plan.discovery(), ...plan.modelGroupDiscovery()]).map((entry) => ({
      id: entry.publicModelId, object: 'model' as const, client_dialect_id: entry.clientDialectId, trust: 'unreviewed' as const,
    }));
    return { ...listing, data: [...listing.data, ...custom] };
  }

  limits(signal?: AbortSignal): never {
    signal?.throwIfAborted();
    throw new GatewayError('NotFound', 'Inference-key limits require a gateway with user management enabled');
  }

  /** Defaults to the Chat row, else the Responses row, else the first. */
  retrieve(model: string, options?: RouterModelRetrieveOptions): RouterModelDetail {
    options?.signal?.throwIfAborted();
    const dialect = options?.clientDialectId;
    const entries = [...this.#catalogue.plan.discovery(), ...this.#catalogue.plan.modelGroupDiscovery()].filter((entry) => entry.publicModelId === model);
    const inDialect = (id: string) => entries.find((row) => row.clientDialectId === id);
    const entry = dialect === undefined ? inDialect('openai.chat-completions') ?? inDialect('openai.responses') ?? entries[0] : inDialect(dialect);
    if (entry === undefined) {
      const custom = this.discover().data.find((row) => row.id === model && (dialect === undefined || row.client_dialect_id === dialect));
      if (custom !== undefined) return custom;
      throw new GatewayError('ModelNotFound', 'The requested model is unavailable.');
    }
    const row = compiledDiscoveryRows([entry], (found) => found.nativeBatch ?? []).data[0]!;
    if ('modelGroupId' in entry) return row;
    const routingStrategyId = entry.routingStrategyId;
    const profiles = this.#catalogue.engine.deploymentProfiles();
    return {
      ...row,
      // An embedded Router has no operator, so the catalogue set every Group's routing.
      ...compiledModelDetail(model, profiles, routingStrategyId === undefined ? undefined : compiledModelRouting(routingStrategyId, entry.deploymentIds, profiles, 'catalogue')),
    };
  }

  async respond(op: NativeOperation, options?: RouterNativeCallOptions): Promise<unknown> {
    const session = await this.openNative(op, false, options);
    const signal = options?.signal ?? new AbortController().signal;
    try {
      if (op.count) {
        const count = await session.countTokens(signal);
        return { input_tokens: count.inputTokens, estimated: count.estimated, ...(count.fidelity === undefined ? {} : { fidelity: count.fidelity }) };
      }
      let projection: FidelityDecision | undefined;
      const { body } = await session.respond(signal, {
        onResponseProjectionReport: (report) => { projection = report; },
      });
      if (projection !== undefined) options?.onResponseProjectionReport?.(projection);
      return body;
    } catch (error) {
      throw callerPinError(error);
    } finally {
      await session.close();
    }
  }

  async *stream(op: NativeOperation, options: RouterNativeCallOptions & { signal: AbortSignal }): AsyncIterable<unknown> {
    const session = await this.openNative(op, true, options);
    let responseProjectionReport: FidelityDecision | undefined;
    try {
      for await (const packet of session.stream(options.signal, {
        onResponseProjectionReport: (report) => { responseProjectionReport = report; },
      })) {
        for (const record of packet.publicEvents) {
          const value = publicStreamValue(record);
          if (value !== undefined) yield value;
        }
      }
      // Every other API's stream carries the report itself.
      if (responseProjectionReport !== undefined && op.binding.clientDialectId === 'google.generate-content') options.onResponseProjectionReport?.(responseProjectionReport);
    } catch (error) {
      if (responseProjectionReport !== undefined && error instanceof Error) {
        Object.assign(error, { responseProjectionReport });
      }
      throw callerPinError(error);
    } finally {
      await session.close();
    }
  }

  private async openNative(op: NativeOperation, stream: boolean, options?: RouterNativeCallOptions): Promise<CompiledServingSession> {
    const host = op.model !== undefined && this.#customIds.has(op.model) ? this.#custom! : this.#catalogue;
    const ingress = op.model === undefined ? undefined : host.plan.matchRoute('POST', new URL(nativePath(op, stream), 'https://router.invalid'))?.ingress;
    if (op.model !== undefined && !ingress) throw new GatewayError('NotFound', 'Invalid Gemini model path');
    const headers = new Headers(options?.headers);
    const policy = requestedFidelity(strictFidelityPolicyFromHeader(headers.get(FIDELITY_POLICY_HEADER)), options?.fidelity);
    const providers = callProviderPin(options?.providers === undefined ? this.#providers : options.providers, headers.get(PROVIDER_PIN_HEADER));
    const providerOrder = callProviderOrder(options?.providerOrder, headers.get(PROVIDER_ORDER_HEADER));
    const scope = decodeCompiledRequest(op.binding, admitDefaultCompiledRouterMetadata(op.body), ingress, headers);
    try {
      return await this.open(scope.request, {
        ...options,
        ...(policy === undefined ? {} : { fidelity: policy }),
        ...(providers === undefined ? {} : { providers }),
        ...(providerOrder === undefined ? {} : { providerOrder }),
      }, op.binding, scope, ingress, op.count);
    } catch (error) {
      const failure = scope.sanitizeError(callerPinError(error));
      scope.dispose();
      throw failure;
    }
  }

  /**
   * Opens one served turn on the first dialect the model is installed for.
   * Sensitive wire fields stay in the private invocation scope.
   */
  async open(
    request: CanonicalResponseRequest,
    options: LaneCallOptions | undefined,
    mode: readonly DialectBinding[] | DialectBinding,
    scope?: ReturnType<typeof decodeCompiledRequest>,
    ingress?: Parameters<typeof decodeCompiledRequest>[2],
    count = false,
  ): Promise<CompiledServingSession> {
    if (!('clientDialectId' in mode)) assertSingleCandidateRequest(request);
    assertModel(request.model);
    // The in-process Router has no way to poll or cancel a queued response,
    // so, like the gateways, it refuses one before routing, whether the
    // request asks canonically or through the Responses extension the
    // encoder merges onto its body.
    if (request.background === true || request.extensions?.['openai.responses']?.['background'] === true) {
      throw new GatewayError('BadRequest', BACKGROUND_EXECUTION_REFUSAL);
    }
    const customHost = this.#customIds.has(request.model);
    const providers = options?.providers === undefined ? this.#providers : options.providers;
    const hosted = this.#hostedProviders.get(request.model);
    // Single declarations retain their original pin refusal; the grouped route checks pins per API.
    if (customHost && providers !== undefined && (hosted === undefined || (hosted.length === 1 && !providers.includes(hosted[0]!)))) {
      throw callerPinError(new CompiledProviderNotServedError(providers, hosted ?? [], 'not-serving'));
    }
    const callOrder = callProviderOrder(options?.providerOrder, undefined) ?? this.#providerOrder.get(request.model);
    const order = 'clientDialectId' in mode ? [mode] : mode;
    const alternate = !count && request.maxOutputTokens == null ? this.#withoutLimit : undefined;
    let host = customHost ? alternate ?? this.#custom! : this.#catalogue;
    let routedProviders = providers;
    let routedOrder = customHost ? undefined : callOrder;
    const clientApi = order[0]?.clientDialectId;
    const isUnlisted = !request.model.startsWith(ROUTER_PREFIX) && !customHost && !this.#catalogueIds.has(request.model);
    if (isUnlisted && providers !== undefined && isOperatorProtocol(clientApi)) {
      const route = passthroughModels(request.model, providers, callOrder, clientApi, this.#catalogue.authority);
      host = this.#passthroughHost(route.models);
      routedProviders = route.providers;
      routedOrder = route.order;
    }
    // The call's timeoutMs, which an in-place retry never waits past.
    const remainingMs = callRemainingMs(options);
    const disclosure = customHost && hosted === undefined ? undefined : host.disclosure;
    const onServed = options?.onServed;
    for (const binding of order) {
      const address = { tenantId: host.tenantId, clientDialectId: binding.clientDialectId, publicModelId: request.model };
      const target = routeTarget(host.plan, address, ingress);
      if (target === undefined) continue;
      let providerOrder = routedOrder;
      let pin = routedProviders;
      if (customHost && target.kind === 'model-group') {
        // Validate against the reviewed catalogue, then pass only providers on this API to the custom Engine.
        refuseUnknownProviders(callOrder, this.#customRoutingProviders, PROVIDER_ORDER_HEADER);
        refuseUnknownProviders(providers, this.#customRoutingProviders, PROVIDER_PIN_HEADER);
        const members = [...new Set(target.candidates.flatMap(({ providerIds }) => providerIds ?? []))];
        const preference = callOrder?.filter((id) => members.includes(id));
        if (preference?.length) providerOrder = preference;
        pin = providers?.filter((id) => members.includes(id));
        if (providers !== undefined && pin?.length === 0) {
          throw callerPinError(new CompiledProviderNotServedError(providers, members, 'not-serving'));
        }
      }
      const paired = customHost && request.previousResponseId ? (alternate ? this.#custom : this.#withoutLimit) : undefined;
      return await serveCompiled({
        pairedTarget: paired && routeTarget(paired.plan, address, ingress),
        ...(scope === undefined ? {} : { dispose: scope.dispose, sanitizeError: scope.sanitizeError, redact: scope.redact }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        engine: host.engine,
        plan: host.plan,
        binding,
        address,
        target,
        request: withRequestedFidelity(request, requestedFidelity(request.fidelity, options?.fidelity)),
        ownerKey: this.#ownerKey,
        exposureScope: { kind: 'unrestricted' },
        ...(pin === undefined ? {} : { providerConfinement: [requestProviderLayer(pin)] }),
        ...(providerOrder === undefined ? {} : { providerOrder }),
        ...(remainingMs === undefined ? {} : { remainingMs }),
        ...(!('clientDialectId' in mode) ? {} : { toolCustody: { ownerKey: this.#ownerKey, store: this.#toolStore, now: this.#now, ttlMs: this.#ttlMs } }),
        continuation: { store: this.#store, now: this.#now, ttlMs: this.#ttlMs, reservationTtlMs: Math.min(this.#ttlMs, RESERVATION_TTL_MS) },
        context: {
          ...(this.#observer === undefined ? {} : { observer: this.#observer }),
          ...(scope === undefined ? {} : { secrets: scope.secrets }),
          ...(options?.admitFidelity === undefined ? {} : { admitFidelity: options.admitFidelity }),
          ...(options?.onFidelityDecision === undefined ? {} : { onFidelityDecision: options.onFidelityDecision }),
          ...(onServed === undefined || disclosure === undefined ? {} : {
            onServingReceipt: (receipt) => {
              const served = servedFromReceipt(disclosure, receipt);
              if (served !== undefined) {
                const apiSelection = host === alternate ? this.#apiSelections.get(JSON.stringify([request.model, served.provider])) : undefined;
                onServed(apiSelection === undefined ? served : { ...served, apiSelection });
              }
            },
          }),
        },
        refusal,
      });
    }
    throw new GatewayError('NotFound', `model ${request.model} is not served by this Router`);
  }

  /** The private Chat lane used by tool orchestration. */
  lane(model: string, clientDialectId?: HelperAddress['clientDialectId'], routing: LaneRouting = {}): ChatLane {
    const chat = new HelperChatLane(this, clientDialectId === undefined ? CHAT_FIRST : bindingsFor(clientDialectId));
    return {
      provider: 'tokedex',
      model,
      chat: (request, options) => chat.create({ ...request, model }, { ...callOptions(options), ...routing }),
      stream: (request, options) => chat.streamWithResponse({ ...request, model }, { ...callOptions(options), ...routing }),
    };
  }
}

/** A refused provider pin as the SDK names it, the same in both modes. */
// A policy written into the request and one passed for the call are both the
// caller's; either asking for strict means the caller accepts no loss.
function requestedFidelity(request: FidelityPolicy | undefined, call: FidelityPolicy | undefined): FidelityPolicy | undefined {
  return request === 'strict' || call === 'strict' ? 'strict' : call ?? request;
}

/**
 * A Chat call made during a tool run. Its policy and its awaited
 * admission come from the helper's core call options; the engine applies the
 * admission to each candidate's complete decision before dispatch.
 */
type LaneCallOptions = RouterCallOptions & Pick<ChatCallOptions, 'admitFidelity'>;

// The engine resolves omission as best effort. Each model call uses the run's remaining deadline.
function callOptions(options: ChatCallOptions | StreamCallOptions | undefined): LaneCallOptions {
  return {
    ...keptCallDeadline(options),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    ...(options?.fidelity === undefined ? {} : { fidelity: options.fidelity }),
    ...(options?.admitFidelity === undefined ? {} : { admitFidelity: options.admitFidelity }),
  };
}

// Tool runs consume the core helper's deltas. This private projection commits
// only the values the helper actually sees; public resources use wire events.
const chatProjection = (): TrustedStreamProjection => createReplayableChatSdkStreamProjector();
/** The served packets, each carrying what `projection` showed the caller. */
async function* servedPackets(
  session: CompiledServingSession,
  signal: AbortSignal | undefined,
  projection: () => TrustedStreamProjection,
): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
  try {
    yield* session.stream(signal ?? new AbortController().signal, { hostStreamProjection: projection });
  } finally {
    await session.close();
  }
}

class HelperChatLane {
  constructor(private readonly router: SdkHost, private readonly bindings: readonly DialectBinding[]) {}

  async create(input: ChatRequest, options?: LaneCallOptions): Promise<ChatResponse> {
    try {
      const session = await this.router.open(decodeChatSdkRequest(input), options, this.bindings);
      // The native result keeps each part's replay state, so the caller can send it back next turn.
      const { nativeResult } = await session.respond(options?.signal ?? new AbortController().signal);
      const fidelity = toolReport(nativeResult.responses[0]!, session.fidelityDecision());
      return encodeReplayableChatSdkResponse({ ...nativeResult, ...(fidelity === undefined ? {} : { fidelity }) });
    } catch (error) {
      throw callerPinError(error);
    }
  }

  /** The stream, returning the response its deltas add up to. */
  async *streamWithResponse(input: ChatRequest, options?: LaneCallOptions): AsyncGenerator<ChatDelta, ChatResponse, void> {
    let terminal: CanonicalResponse | undefined;
    let sawCall = false;
    let session: CompiledServingSession;
    try {
      session = await this.router.open(decodeChatSdkRequest({ ...input, stream: true }), options, this.bindings);
    } catch (error) {
      throw callerPinError(error);
    }
    try {
      for await (const packet of servedPackets(session, options?.signal, chatProjection)) {
        const lifecycle = packet.event.event;
        sawCall ||= lifecycle.type === 'response.output_item.added' && (lifecycle.item.type === 'function_call' || lifecycle.item.type === 'custom_tool_call');
        if (packet.committed && (lifecycle.type === 'response.completed' || lifecycle.type === 'response.incomplete')) terminal = lifecycle.response;
        yield* packet.publicEvents as readonly ChatDelta[];
      }
    } catch (error) {
      throw callerPinError(error);
    }
    if (terminal === undefined) throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'run stream ended without a terminal response' });
    const fidelity = toolReport(terminal, session.fidelityDecision(), sawCall);
    return encodeReplayableChatSdkResponse({ responses: [terminal], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }], ...(fidelity === undefined ? {} : { fidelity }) });
  }
}

/** Execute local tool callbacks in a bounded loop, optionally validating a typed final output. */
export function runTools<TSchema extends ZodTypeAny>(router: Router, prompt: string, opts: RouterRunOptions<TSchema> & { readonly outputSchema: TSchema }, callOptions?: ChatCallOptions): Promise<RunResult<z.infer<TSchema>>>;
export function runTools<TSchema extends ZodTypeAny>(router: Router, opts: RouterRunOptions<TSchema> & { readonly outputSchema: TSchema }, callOptions?: ChatCallOptions): Promise<RunResult<z.infer<TSchema>>>;
export function runTools(router: Router, prompt: string, opts: RouterRunOptions, callOptions?: ChatCallOptions): Promise<RunResult>;
export function runTools(router: Router, opts: RouterRunOptions, callOptions?: ChatCallOptions): Promise<RunResult>;
export function runTools(
  router: Router,
  arg1: string | RouterRunOptions<ZodTypeAny>,
  arg2?: RouterRunOptions<ZodTypeAny> | ChatCallOptions,
  arg3?: ChatCallOptions,
): Promise<RunResult | RunResult<unknown>> {
  if (typeof arg1 === 'string') {
    const { model, clientDialectId, routing, timeoutMs, options } = splitOptionsModel(arg2 as RouterRunOptions);
    return run(toolHosts.get(router)!.lane(model, clientDialectId, routing), arg1, options as RunOptions, runCall(arg3, timeoutMs));
  }
  const { model, clientDialectId, routing, timeoutMs, options } = splitOptionsModel(arg1);
  return run(toolHosts.get(router)!.lane(model, clientDialectId, routing), options as RunOptions, runCall(arg2 as ChatCallOptions | undefined, timeoutMs));
}

/** Stream the progress, tool invocations and terminal result of a bounded tool loop. */
export function streamTools<TSchema extends ZodTypeAny>(router: Router, prompt: string, opts: RouterRunOptions<TSchema> & { readonly outputSchema: TSchema }, callOptions?: StreamCallOptions): AsyncIterable<RunEvent<z.infer<TSchema>>>;
export function streamTools<TSchema extends ZodTypeAny>(router: Router, opts: RouterRunOptions<TSchema> & { readonly outputSchema: TSchema }, callOptions?: StreamCallOptions): AsyncIterable<RunEvent<z.infer<TSchema>>>;
export function streamTools(router: Router, prompt: string, opts: RouterRunOptions, callOptions?: StreamCallOptions): AsyncIterable<RunEvent>;
export function streamTools(router: Router, opts: RouterRunOptions, callOptions?: StreamCallOptions): AsyncIterable<RunEvent>;
export function streamTools(
  router: Router,
  arg1: string | RouterRunOptions<ZodTypeAny>,
  arg2?: RouterRunOptions<ZodTypeAny> | StreamCallOptions,
  arg3?: StreamCallOptions,
): AsyncIterable<RunEvent | RunEvent<unknown>> {
  const invoke = runStream as unknown as CoreRunStreamImplementation;
  // The run's timeout starts at the first read, as Python's and Rust's do.
  if (typeof arg1 === 'string') {
    const { model, clientDialectId, routing, timeoutMs, options } = splitOptionsModel(arg2 as RouterRunOptions<ZodTypeAny>);
    const lane = toolHosts.get(router)!.lane(model, clientDialectId, routing);
    return cancellableStream(arg3?.signal, async function* (signal) {
      yield* invoke(lane, arg1, options, runCall({ ...arg3, signal }, timeoutMs));
    });
  }
  const { model, clientDialectId, routing, timeoutMs, options } = splitOptionsModel(arg1);
  const lane = toolHosts.get(router)!.lane(model, clientDialectId, routing);
  const call = arg2 as StreamCallOptions | undefined;
  return cancellableStream(call?.signal, async function* (signal) {
    yield* invoke(lane, options, runCall({ ...call, signal }, timeoutMs));
  });
}

/**
 * A run's call options with its `timeoutMs` started: the signal ends the whole
 * run when it runs out, and every model call of the run reads the one deadline.
 */
function runCall(call: ChatCallOptions | undefined, timeoutMs: number | undefined): ChatCallOptions | undefined {
  return timeoutMs === undefined ? call : startCallTimeout<ChatCallOptions & { readonly timeoutMs?: number }>({ ...call, timeoutMs });
}

type CoreRunStreamImplementation = (
  lane: ChatLane,
  arg2: string | RunOptions<ZodTypeAny>,
  arg3?: RunOptions<ZodTypeAny> | StreamCallOptions,
  arg4?: StreamCallOptions,
) => AsyncIterable<RunEvent | RunEvent<unknown>>;

// The SDK's error for each refusal of the serving session.
function refusal(reason: CompiledServingRefusal): Error {
  switch (reason.kind) {
    case 'continuation-not-authorized':
      return new GatewayError('BadRequest', 'this model does not support Responses continuation');
    case 'previous-response-unsupported':
      return new GatewayError('BadRequest', 'previousResponseId is not supported for this model');
    case 'previous-response-not-found':
      return new GatewayError('PreviousResponseNotFound', 'previousResponseId is missing, expired, or belongs to another owner or model');
    case 'unreplayable-input':
      return new GatewayError('BadRequest', 'previousResponseId requires text or item-array input');
    case 'storage-not-installed':
      return new GatewayError('BadRequest', 'response storage is not supported for this model');
    case 'continuation-unavailable':
      return new GatewayError('ServiceUnavailable', reason.stage === 'deadline' ? 'the call outlived its stored-turn reservation' : 'response continuation storage is unavailable');
    case 'missing-serving-handle':
      return new GatewayError('ProviderInvalidResponse', 'the provider returned no response handle to continue from');
  }
}

function credentialLookup(credentials: RouterCredentials | undefined): (name: string) => string | undefined {
  if (typeof credentials === 'function') return credentials;
  const source = credentials ?? (globalThis as { readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> } }).process?.env ?? {};
  return (name) => source[name];
}

function present(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function catalogueHost(
  input: unknown,
  credential: (name: string) => string | undefined,
  fetchImpl: typeof fetch,
  documentFetch: typeof fetch,
  leases: ContinuationLeaseStore,
  now: () => number,
  health: HealthTracker,
  batch: RouterBatchOptions,
  authentication: CompiledAuthenticationResolver,
): ServingHost & { readonly authority: CompiledProviderConfiguration } {
  const installedPlan = input === undefined ? getInstalledRouterPlan() : undefined;
  const authority = installedPlan?.input ?? validateCompiledAuthority(input);
  if (installedPlan === undefined && [...authority.deploymentGroups, ...(authority.modelGroups ?? [])]
    .some(({ publicModelId }) => publicModelId.startsWith(ROUTER_PREFIX))) {
    throw configurationError('Explicit authority cannot serve a reserved router address');
  }
  const engine = createEngine({
    mode: 'compiled',
    compiled: {
      input: authority,
      composition: installedPlan?.createComposition() ?? getInstalledComposition(),
      ports: {
        nativeBatch: { ...(batch.fireworksAccountId === undefined ? {} : { fireworksAccountId: batch.fireworksAccountId }), ...(batch.xiaomiBatchOrigin === undefined ? {} : { xiaomiBatchOrigin: batch.xiaomiBatchOrigin }) },
        slotResolver: slotResolver(authority, credential),
        authentication,
        continuationStore: leases,
        fetchImpl,
        documentFetch: publicDocumentFetch({ transport: (url, init) => documentFetch(url, init), maxBytes: DOCUMENT_BYTES }),
        documentLimits: { maxTotalDocumentBytes: DOCUMENT_BYTES },
        health,
        now,
      },
    },
  });
  return { engine, plan: new DialectRoutePlan(engine, BINDINGS), tenantId: engine.configurationIdentity().tenantId, disclosure: disclosureIndex(authority), authority };
}

function reviewedAuthentication(credential: (name: string) => string | undefined, fetchImpl: typeof fetch, now: () => number, workloadIdentity: WorkloadIdentityMinter | undefined): CompiledAuthenticationResolver {
  const reference = (deployment: { readonly credentialResolverRef: { readonly kind: string; readonly reference: string } }): string => {
    if (deployment.credentialResolverRef.kind !== 'environment') throw new CompiledBindingError('the SDK supports only environment credential references');
    return deployment.credentialResolverRef.reference;
  };
  const authorizers = createRequestAuthorizerRegistry({ kinds: ['static-header', 'oauth2-jwt-bearer', 'aws-sigv4', 'snowflake-keypair-jwt'], fetch: fetchImpl, now,
    ...(workloadIdentity === undefined ? {} : { workloadIdentity }) });
  const installed = (operation: Parameters<typeof resolveAuthProfile>[0], reference: string, credentialSet: () => boolean, deployment: Parameters<typeof workloadIdentityOf>[0]) => {
    try {
      const profile = resolveAuthProfile(operation);
      assertCloudCredentialBinding(deployment, profile, reference);
      // A signing profile never reads an ambient AWS name. It is ready with its credential and required
      // companions, or with its Bedrock API key alone.
      return authorizers.supports(profile) && !(profile.type === 'aws-sigv4' && AMBIENT_AWS_CREDENTIAL_NAMES.includes(reference))
        // An uninstalled profile reads no credential, and a principal that is set is decided before the key is looked up:
        // the key beside it is never read, so a key store that fails cannot take the principal offline.
        && ((identity) => authorizationReady(profile, identity?.principalSet === true ? false : credentialSet(), (name) => present(credential(name)) !== undefined, identity))(identityOf(deployment));
    } catch { return false; }
  };
  const identityOf = (deployment: Parameters<typeof workloadIdentityOf>[0]) => {
    const identity = workloadIdentityOf(deployment);
    return identity === undefined ? undefined : { principalSet: workloadIdentityPrincipalSet(credential(identity.reference)), admits: () => {
      if (identity.exchange === 'aws-web-identity' && !publicAwsRegion(credential('AWS_BEDROCK_REGION') ?? '')) return false;
      const principal = present(credential(identity.reference));
      return principal !== undefined && authorizers.admitsWorkloadIdentity(identity, principal);
    } };
  };
  return {
    resolve: ({ tenantId, deployment }, operation) => {
      const name = reference(deployment);
      const profile = resolveAuthProfile(operation);
      assertCloudCredentialBinding(deployment, profile, name);
      const identity = workloadIdentityOf(deployment);
      const signed = companionReferences(profile);
      const required = signed.required;
      const optional = identity === undefined ? signed.optional : [...signed.optional, identity.reference];
      return authorizers.authorizer(profile, { tenantId, providerTenantId: deployment.providerTenantId, reference: name }, { candidateId: name, read: () => {
        const value = present(credential(name));
        if (value === undefined) throw new CompiledBindingError(`credential ${name} is not set`);
        return value;
      }, readIfSet: () => present(credential(name)), readCompanion: (companion) => {
        // Only the names this operation's reviewed profile declares.
        if (!required.includes(companion) && !optional.includes(companion)) throw new CompiledBindingError(`credential ${companion} is not a companion of ${name}`);
        return present(credential(companion));
      } }, identity);
    },
    isReady: ({ deployment }) => {
      const credentialSet = () => deployment.credentialResolverRef.kind === 'environment' && present(credential(deployment.credentialResolverRef.reference)) !== undefined;
      return deployment.operations.length === 0 ? credentialSet()
        : deployment.credentialResolverRef.kind === 'environment'
          && deployment.operations.every((operation) => installed(operation, deployment.credentialResolverRef.reference, credentialSet, deployment));
    },
  };
}

// A deployment's slots (a region, an endpoint) are read by the names its
// authority gives them, never a credential's.
function slotResolver(authority: ReturnType<typeof validateCompiledAuthority>, credential: (name: string) => string | undefined): CompiledSlotResolver {
  const credentials = new Set([
    ...authority.deployments.map((deployment) => deployment.credentialResolverRef.reference),
    ...authority.deployments.flatMap((deployment) => deployment.operations.flatMap((operation) => {
      try {
        const { required, optional } = companionReferences(resolveAuthProfile(operation));
        return [...required, ...optional];
      } catch { return []; }
    })),
    ...trustedBindingCredentials().map((binding) => binding.credential),
  ]);
  return {
    resolve: ({ deployment }, slot) => {
      if (credentials.has(slot.reference) || slot.reference.startsWith('TOKEDEX_')) return undefined;
      if (!Object.values(deployment.slotResolverRefs ?? {}).some((ref) => ref.reference === slot.reference)) return undefined;
      return credential(slot.reference);
    },
  };
}

function customModel(model: RouterCustomModel, index: number, catalogue: ServingHost): SdkCustomModel {
  assertModel(model.model);
  if (model.model.startsWith(ROUTER_PREFIX) || catalogue.plan.admittedGroups.some((group) => group.publicModelId === model.model)
    || catalogue.plan.admittedModelGroups.some((modelGroup) => modelGroup.publicModelId === model.model)) {
    throw configurationError(`Router custom model ${model.model} collides with the catalogue`);
  }
  if (model.provider !== undefined) return providerModel(model);
  if (model.price !== undefined) throw configurationError('Router custom model prices require a provider');
  let origin: URL;
  try {
    origin = new URL(model.baseUrl);
  } catch {
    throw configurationError(`Router custom model ${model.model} has an invalid baseUrl`);
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') throw configurationError(`Router custom model ${model.model} baseUrl must be http or https`);
  // The client adds the `/v1` prefix, so a server named by its `/v1` URL is the same server.
  origin.pathname = origin.pathname.replace(/\/+$/u, '').replace(/\/v1$/u, '');
  return {
    declaration: {
      publicModelId: model.model,
      upstreamModelId: model.upstreamModel ?? model.model,
      protocol: model.protocol,
      ...(model.messages === undefined ? {} : { messages: model.messages }),
      listed: model.listed ?? true,
      // A name only this Router answers, from the declaration's own key.
      ...(model.apiKey === undefined ? {} : { credential: { environment: `AA_OPERATOR_KEY_SDK_${index}` } }),
    },
    baseUrl: origin.href.replace(/\/+$/u, ''),
    ...(model.apiKey === undefined ? {} : { apiKey: model.apiKey }),
  };
}

function providerModel(model: RouterProviderModel): SdkCustomModel {
  if ((model as { readonly baseUrl?: unknown }).baseUrl !== undefined || (model as { readonly apiKey?: unknown }).apiKey !== undefined) {
    throw configurationError(`Router custom model ${model.model} takes its address and key from provider ${model.provider}; omit baseUrl and apiKey`);
  }
  if (typeof model.upstreamModel !== 'string' || model.upstreamModel.trim() === '') throw configurationError(`Router custom model ${model.model} needs the provider's upstreamModel`);
  if (model.inputs !== undefined && (!Array.isArray(model.inputs) || model.inputs.some((input) => !OPERATOR_INPUTS.includes(input)))) {
    throw configurationError(`Router custom model ${model.model} inputs must be from ${OPERATOR_INPUTS.join(', ')}`);
  }
  let template;
  try {
    template = installedProviderHostedTemplate(model.provider, model.protocol);
    assertProviderHostedModelId(template, model.upstreamModel);
  } catch (error) {
    if (error instanceof ProviderHostedError) throw configurationError(`Router custom model ${model.model}: ${error.message}`);
    throw error;
  }
  const messages = template.protocol === 'anthropic.messages';
  if (messages ? model.protocol !== undefined && model.messages === undefined : model.messages !== undefined) {
    throw configurationError(messages ? `Router custom model ${model.model} on a Messages provider needs messages.maxOutputTokens` : `Router custom model ${model.model} sets messages only on a Messages provider`);
  }
  const hosted = hostedModel(model, template);
  return model.protocol === undefined ? { ...hosted, declaration: { ...hosted.declaration, implicitProtocol: true } } : hosted;
}

/** Resolve an unlisted upstream model against the provider pin, preferred order and client API. */
export function passthroughModels(model: string, providers: readonly string[], order: readonly string[] | undefined,
  clientApi: OperatorProtocol, authority: CompiledProviderConfiguration): {
    readonly models: readonly SdkCustomModel[];
    readonly providers: readonly string[];
    readonly order: readonly string[];
  } {
  if (model.trim() !== model || /[\p{Cc}\p{Cs}]/u.test(model) || model.length > 512) {
    throw new GatewayError('BadRequest', 'Use an upstream model ID of at most 512 characters without control characters or surrounding whitespace');
  }
  const deployments = authority.deployments;
  const installed = getInstalledRuntime().compiled.deployments;
  const known = new Set(deployments.map(({ providerId }) => providerId));
  refuseUnknownProviders(order, known, PROVIDER_ORDER_HEADER);
  refuseUnknownProviders(providers, known, PROVIDER_PIN_HEADER);
  const candidates: SdkCustomModel[] = [];
  const reasons: string[] = [];
  const available = new Set<string>();
  // The sealed authority must stay the same when a later call changes its pin
  // or preference. Confinement and order apply to the call's eligible subset.
  for (const provider of [...known].sort()) {
    const shadowed = providerHostedShadow(deployments, provider, model) ?? providerHostedShadow(installed, provider, model);
    if (shadowed !== undefined) {
      if (providers.includes(provider)) reasons.push(`${provider} already serves this model as catalogue model ${shadowed}`);
      continue;
    }
    const protocols = providerHostedProtocols(deployments, provider, 'passthrough')
      .filter((protocol) => providerHostedClientDialects(protocol).includes(clientApi));
    const protocol = protocols.includes(clientApi) ? clientApi : protocols.length === 1 ? protocols[0] : undefined;
    if (protocol === undefined) {
      if (providers.includes(provider)) reasons.push(protocols.length === 0 ? `${provider} has no eligible upstream API for ${clientApi}`
        : `${provider} can translate through several upstream APIs (${protocols.join(', ')}); call one of those APIs directly on the Router`);
      continue;
    }
    const template = providerHostedTemplate(deployments, provider, protocol, 'passthrough');
    assertProviderHostedModelId(template, model);
    available.add(provider);
    candidates.push({
      ...hostedModel({ model, provider, upstreamModel: model, listed: false }, template),
      ...(protocol === 'anthropic.messages' ? { messagesOutputDefault: PASSTHROUGH_MESSAGES_OUTPUT_DEFAULT } : {}),
    });
  }
  const eligible = providers.filter((provider) => available.has(provider));
  if (eligible.length === 0) throw new GatewayError('NotFound', reasons.join('. '));
  return { models: candidates, providers: eligible, order: orderByProviders(eligible, order, (provider) => provider) };
}

function hostedModel(model: Omit<RouterProviderModel, 'protocol'>, template: ProviderHostedTemplate): SdkCustomModel {
  const price = customProviderPrice(model.price);
  return {
    declaration: {
      publicModelId: model.model,
      upstreamModelId: model.upstreamModel,
      protocol: template.protocol,
      provider: model.provider,
      credential: { provider: model.provider },
      ...(model.inputs === undefined ? {} : { inputs: [...model.inputs] }),
      ...(model.messages === undefined ? {} : { messages: { apiVersion: OPERATOR_MESSAGES_API_VERSION, maxOutputTokens: model.messages.maxOutputTokens } }),
      listed: model.listed ?? true,
      ...(price === undefined ? {} : { price }),
    },
    baseUrl: template.deployment.providerApiOrigin,
  };
}

function customProviderPrice(value: unknown): RouterProviderModel['price'] {
  if (value === undefined) return undefined;
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value);
    if (keys.length === 1 && 'free' in value && value.free === true) return { free: true };
    if (keys.length === 2 && 'input' in value && 'output' in value && typeof value.input === 'string' && typeof value.output === 'string') {
      const input = parseUsdPerMTok(value.input);
      const output = parseUsdPerMTok(value.output);
      if (input !== undefined && output !== undefined && input + output !== 0n) return { input: value.input, output: value.output };
    }
  }
  throw configurationError('Router custom model price requires explicit free or decimal input and output rates in USD per million tokens');
}

function customHost(models: readonly SdkCustomModel[], fetchImpl: typeof fetch, now: () => number, health: HealthTracker,
  credential: (name: string) => string | undefined, authentication: CompiledAuthenticationResolver,
  leases: ContinuationLeaseStore, passthrough?: { readonly activeAuthority: CompiledProviderConfiguration | undefined }): ServingHost {
  const bindings = passthrough === undefined ? CUSTOM_BINDINGS : PASSTHROUGH_BINDINGS;
  const reviewedAuthority = passthrough?.activeAuthority;
  let authority;
  try {
    authority = compileOperatorAuthority(models, {
      reviewedAdapterRegistry: getAdapterRegistrySnapshot(),
      projectionContractRegistry: getProjectionContractRegistrySnapshot(),
      routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(),
      behaviorContractRegistry: getBehaviorContractRegistrySnapshot(),
    }, bindings, passthrough === undefined ? { groupHostedProviders: true, preserveHostedSingletonIds: true }
      : { passthrough: reviewedAuthority === undefined ? {} : { reviewedAuthority } });
  } catch (error) {
    if (passthrough === undefined && error instanceof Error) throw configurationError(error.message);
    throw error;
  }
  const keys = new Map<string, string | (() => string)>();
  for (const model of models) if (model.apiKey !== undefined && model.declaration.credential !== undefined && 'environment' in model.declaration.credential) keys.set(model.declaration.credential.environment, model.apiKey);
  const key = (name: string): string | undefined => {
    const value = keys.get(name);
    return typeof value === 'function' ? value() : value;
  };
  const hostedPorts = customProviderPorts(authority, credential, authentication, reviewedAuthority);
  const engine = createEngine({
    mode: 'compiled',
    compiled: {
      input: authority.compiled,
      composition: {
        adapters: createOperatorAdapterRegistry(authority, { baseUrl: (deployment) => deployment.model.baseUrl, fetch: () => fetchImpl }),
        projections: createOperatorProjectionRegistry(getProjectionContractRegistrySnapshot(), bindings, authority),
        routingStrategies: createTrustedGatewayRoutingStrategyRegistry(getRoutingStrategyRegistrySnapshot()),
        ...(authority.compiled.modelGroups === undefined ? {} : {
          modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(getInstalledRuntime().registries.modelGroupStrategy),
        }),
        behaviors: authority.capabilityAuthority,
        validator: { validate: validateCompiledProviderConfiguration },
      },
      ports: {
        ...operatorCredentialPorts(authority, {
          resolve: (reference) => () => {
            const value = 'environment' in reference ? present(key(reference.environment)) : undefined;
            if (value === undefined) throw new CompiledBindingError('the custom model key is empty');
            return value;
          },
          isReady: (reference) => 'environment' in reference && keys.has(reference.environment),
        }, hostedPorts?.authentication),
        ...(hostedPorts === undefined ? {} : { slotResolver: hostedPorts.slotResolver }),
        continuationStore: leases,
        health,
        now,
      },
    },
  });
  return { engine, plan: new DialectRoutePlan(engine, bindings), tenantId: OPERATOR_TENANT_ID, disclosure: disclosureIndex(authority.compiled) };
}

/** A provider-hosted model uses the reviewed slot and authentication resolvers. */
function customProviderPorts(authority: ReturnType<typeof compileOperatorAuthority<SdkCustomModel>>, credential: (name: string) => string | undefined,
  authentication: CompiledAuthenticationResolver, reviewedAuthority?: CompiledProviderConfiguration): { readonly authentication: CompiledAuthenticationResolver; readonly slotResolver: CompiledSlotResolver } | undefined {
  if (![...authority.deployments.values()].some((entry) => entry.template !== undefined)) return undefined;
  const reviewed = reviewedAuthority ?? getInstalledRuntime().compiled;
  const slots = slotResolver(reviewed, credential);
  const templateFor = (deploymentId: string) => authority.deployments.get(deploymentId)?.template;
  return {
    authentication: {
      resolve: ({ deployment }) => {
        const template = templateFor(deployment.deploymentId);
        if (template === undefined) throw new CompiledBindingError('the custom model is not provider-hosted');
        return authentication.resolve({ tenantId: reviewed.tenantId, deployment: template.deployment }, template.operation);
      },
      isReady: ({ deployment }) => {
        const template = templateFor(deployment.deploymentId);
        return template !== undefined && authentication.isReady({ tenantId: reviewed.tenantId, deployment: template.deployment });
      },
    },
    slotResolver: {
      resolve: ({ deployment }, reference) => {
        const template = templateFor(deployment.deploymentId);
        return template === undefined ? undefined : slots.resolve({ tenantId: reviewed.tenantId, deployment: template.deployment }, reference);
      },
    },
  };
}

function configurationError(message: string): ConfigurationError {
  return new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message });
}

function splitOptionsModel<T extends HelperAddress>(options: T) {
  if (options === undefined || options === null) throw configurationError('Router call options must name a model');
  const { model, clientDialectId, providers, providerOrder, onServed, timeoutMs, ...rest } = options;
  assertModel(model);
  if (clientDialectId !== undefined && !CHAT_FIRST.some((binding) => binding.clientDialectId === clientDialectId)) {
    throw configurationError('Unknown helper clientDialectId');
  }
  const routing: LaneRouting = {
    ...(providers === undefined ? {} : { providers: callProviderPin(providers, undefined)! }),
    ...(providerOrder === undefined ? {} : { providerOrder: callProviderOrder(providerOrder, undefined)! }),
    ...(onServed === undefined ? {} : { onServed }),
  };
  // Refused when the run is called, though a streamed run starts it later.
  return { model, clientDialectId, routing, timeoutMs: timeoutMs === undefined ? undefined : checkedTimeoutMs(timeoutMs), options: rest };
}

function assertModel(model: unknown): asserts model is string {
  if (typeof model !== 'string' || model.trim() === '') {
    throw configurationError('Router call model must be a non-empty string');
  }
}
