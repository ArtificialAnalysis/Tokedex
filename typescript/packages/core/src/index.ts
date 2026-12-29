// Public surface for @tokedex/core.
//
// Default-internal, opt-in-public: only the user-facing API lives here.
// Provider-author utilities (capability types, accumulator, chunk extractor
// helpers) ship via `@tokedex/core/provider-utils`. Runner internals
// (hook chain executor, retry math, sink invocation helpers) are NOT
// exported.

// ── Router + call entrypoints ─────────────────────────────────────────
export { createRouter } from './router.js';
export type { TokedexRouter, Route, RouterConfig } from './router.js';

export { chat } from './chat.js';
export type { ChatCallOptions, ChatCallInput } from './chat.js';

export { stream } from './stream.js';
export type { StreamCallOptions, StreamCallInput } from './stream.js';

export { admitProviderRequest } from './responses/provider-admission.js';
export { respond } from './responses/respond.js';
export { responseContinuationTarget } from './responses/route-target.js';
export { streamResponse } from './responses/stream-response.js';
export { countInputTokens, estimateCanonicalInputTokens } from './responses/count-input-tokens.js';
export type {
  ResponseCallOptions,
  ResponseStreamOptions,
  ResponseContinuationOptions,
  ResponseContinuationSession,
  ResponseContinuationAttempt,
  ResponseDeploymentSelection,
  ResponseRouteSelectionPolicy,
  ResponseFidelityAdmission,
} from './responses/options.js';
export type { InputTokenCount, InputTokenCountOptions } from './responses/count-input-tokens.js';
export type { AdmissionProvider } from './responses/provider-admission.js';

export { chatLane } from './chat-lane.js';
export type { ChatLane } from './chat-lane.js';
export { structured } from './structured.js';
export type { StructuredOptions, StructuredResponse } from './structured.js';

export { run } from './run.js';
export type {
  ExecutedToolCall,
  RunOptions,
  RunRequestOptions,
  RunResult,
  RunStep,
  RunTerminationReason,
} from './run.js';

export { runStream } from './run-stream.js';
export type {
  RunCompletedEvent,
  RunCancelledEvent,
  RunEvent,
  RunFailedEvent,
  RunModelDeltaEvent,
  RunModelPhase,
  RunModelStartedEvent,
  RunStepCompletedEvent,
  RunStreamOptions,
  RunToolCompletedEvent,
  RunToolFailedEvent,
  RunToolStartedEvent,
} from './run-stream.js';

// ── Building blocks ───────────────────────────────────────────────────
export { tool } from './tools.js';
export type { ToolOptions } from './tools.js';

export { text, imageUrl, imageBase64, imageBytes } from './messages.js';

export { REASONING_EFFORTS } from './types.js';

// ── Canonical wire types ──────────────────────────────────────────────
export type {
  ChatRequest,
  ChatResponse,
  ChatDelta,
  ToolCallDelta,
  Message,
  SystemMessage,
  UserMessage,
  AssistantMessage,
  AssistantReplay,
  AssistantReplayItem,
  ToolMessage,
  MessageContent,
  ContentPart,
  VideoMetadata,
  BinarySource,
  ToolCall,
  ToolDef,
  ToolChoice,
  ReasoningConfig,
  ReasoningEffort,
  ResponseFormat,
  Usage,
  ResponseLogprobs,
  FinishReason,
} from './types.js';

export type { FidelityPolicy, FidelityDegradation, FidelityDecision } from './ir/fidelity-types.js';
export type { ProviderDegradationRule } from './ir/provider-contract.js';

// ── Codec + orchestration types (vendor-agnostic, TYPES ONLY) ─────────
// The seam between a wire dialect and the gateway's decode→run→encode
// policy. `@tokedex/codecs` implements `Codec`; the gateway-side composer
// consumes these. No executable orchestration in core; no HookCtx change.
export type { Codec, Decoded, EncodeMeta, RunPlan, ResolvePlan } from './codec.js';

// ── Provider author surface ───────────────────────────────────────────
// `ProviderCapability` / `MethodBearingCapability` / `CapabilityRequirements`
// live under `@tokedex/core/provider-utils` — they're capability registry
// internals provider authors interact with explicitly.
export { defineProvider, FidelityAdmissionVeto } from './provider.js';
export type {
  ProviderClient,
  BaseProviderClient,
  RequirementsFor,
  RequestContext,
  ChatRequestContext,
  CanonicalRequestContext,
  PromptCachePlacement,
} from './provider.js';

// ── Hooks: interface + per-hook types (implementation stays internal) ─
// Users compose hooks declaratively via `createRouter({ hooks: { ... } })`;
// the `runHookChain` executor is a runner-internal helper.
export type {
  Hooks,
  HookCtx,
  OnErrorDecision,
  MaybeAsync,
  PreSubmitHook,
  CompletionHook,
  ErrorHook,
  CacheLookupHook,
  RouteSelectHook,
  StreamStartHook,
  StreamTransformHook,
  ChunkHook,
  StreamEndHook,
  RetryAttemptHook,
  RetryAttemptEvent,
  StreamState,
  StreamStatePatch,
} from './internal/hooks.js';

// ── Sinks: Sink interface + LoggingSink ───────────────────────────────
// `safeSinkInvoke`, `summarizeRequest`, and `setSinkWarnLogger` (the
// suppressed-warning test seam) are runner internals.
export { LoggingSink } from './internal/sinks.js';
export type {
  Sink,
  RequestStartEvent,
  RequestSummary,
  ResponseEvent,
  ErrorEvent,
  RetryAttemptSinkEvent,
  StreamStartEvent,
  StreamChunkEvent,
  StreamEndEvent,
} from './internal/sinks.js';

// ── Retry: config-shape type only ─────────────────────────────────────
// `DEFAULT_RETRY_POLICY` / `isRetryable` / `backoffForAttempt` are
// runner internals. Users configure via `createRouter({ retries: {...} })`.
export type { RetryPolicy } from './internal/retry.js';

// ── Errors ────────────────────────────────────────────────────────────
export {
  RouterError,
  ProviderError,
  AuthenticationError,
  RateLimitError,
  ContextWindowExceededError,
  ServerError,
  BadRequestError,
  NetworkError,
  AllRoutesFailedError,
  ConfigurationError,
  ToolExecutionError,
  StructuredOutputError,
  DocumentInputError,
  documentInputPublicMessage,
  extractRouterErrorData,
  materializeRouterError,
  clientSafeErrorMessage,
  isCredentialFault,
  redactSecret,
  redactSecrets,
  redactSecretsInValue,
  redactSecretsInProviderError,
  redactSecretsInCanonicalResponse,
  redactSecretsInInvocation,
  redactSecretsInStreamEvent,
  upstreamErrorBody,
  UPSTREAM_ERROR_BODY_MAX_CHARS,
  UPSTREAM_ERROR_MESSAGE_MAX_CHARS,
} from './errors.js';
export type {
  RouterErrorData,
  ProviderErrorData,
  ProviderErrorSubkind,
  NetworkErrorData,
  NetworkErrorSubkind,
  ConfigurationErrorData,
  ConfigurationErrorSubkind,
  AllRoutesFailedErrorData,
  ToolExecutionErrorData,
  ToolExecutionErrorSubkind,
  StructuredOutputErrorData,
  StructuredOutputErrorSubkind,
  DocumentInputErrorData,
  DocumentInputErrorSubkind,
  DocumentInputReason,
  DocumentRequestLimit,
  AttemptData,
  ClientSafeErrorMessageOptions,
  UpstreamErrorBody,
} from './errors.js';
export { assertNever, UnreachableError } from './assert-never.js';

// ── Hook factories ────────────────────────────────────────────────────
export { emptyResponsePatch } from './factories/empty-response-patch.js';
export type { EmptyResponsePatchMode, EmptyResponsePatchOptions } from './factories/empty-response-patch.js';

// ── Observers: read-only lifecycle listeners ──────────────────────────
// Pure observation surface — sees the FULL post-hook value at each
// stage. Privacy-bounded counterpart is `Sink`.
export type {
  LifecycleStage,
  LifecycleEvent,
  CanonicalLifecycleEvent,
  RouterLifecycleEvent,
  LifecycleEventBase,
  LifecycleObserver,
} from './observers.js';

export { consoleObserver } from './factories/console-observer.js';
export type { ConsoleObserverOptions } from './factories/console-observer.js';
