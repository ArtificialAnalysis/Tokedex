// Public surface for first-use Tokedex applications.
//
// The composable packages remain the implementation boundary. This package is
// intentionally a facade: one install, one import, and an OO Router wrapper for
// the common call paths.

export { BatchClientError } from './batch.js';
export type {
  BatchCallOptions, BatchResultOptions, RouterBatches, RouterBatchOptions,
  HttpBatchJob, HttpBatchResult, HttpBatchSubmission
} from './batch.js';
export { Router, runTools, streamTools } from './router.js';
export type {
  RouterCallOptions, RouterChat,
  RouterChatCompletions, RouterContinuationOptions,
  RouterCredentials,
  RouterIdentitySource,
  RouterCustomModel, RouterProviderModel, RouterServerModel, RouterDiscovery, RouterLimits, RouterLimitsView, RouterGenerateContent, RouterModel, RouterModelDetail, RouterModelRetrieveOptions, RouterModels, RouterMessages,
  RouterNativeCallOptions, RouterOptions, RouterResponses, RouterRunOptions
} from './router.js';
export type { ParsedResponse } from './native.js';
export { GatewayHttpError } from './gateway.js';
export { ProviderNotServedError } from './provider-pin.js';
export type { Served } from './provider-pin.js';
export type { CompiledModelProvider as RouterModelProvider } from '@tokedex/engine';
export type { RouterGatewayOptions } from './gateway.js';
export type { ChatCompletion, GeminiRequest, GeminiResponse, ChatCompletionChunk, ChatCompletionRequest, MessageCountTokensRequest, MessageRequest, MessageResponse, MessageStreamEvent, MessageTokenCount, ResponseObject, ResponseRequest, ResponseStreamEvent } from './wire.js';
// Router refusals (an unknown model, a missing stored turn) are gateway errors, as on the hosts.
export { GatewayError } from '@tokedex/engine';

// Application helpers and errors; execution and provider-author APIs stay in core.
export type { InputModality } from '@tokedex/codecs/internal/input-admission';
export { AllRoutesFailedError, AuthenticationError, BadRequestError, ConfigurationError, ContextWindowExceededError, DocumentInputError, NetworkError, ProviderError, RateLimitError, RouterError, ServerError, StructuredOutputError, ToolExecutionError, tool } from '@tokedex/core';
export type { BinarySource, ChatCallOptions, ChatDelta, ChatRequest, ChatResponse, ContentPart, DocumentInputErrorData, LifecycleObserver, Message, NetworkErrorData, ProviderErrorData, RouterErrorData, RouterLifecycleEvent, RunEvent, RunOptions, RunResult, StreamCallOptions, ToolCall, ToolDef, ToolOptions } from '@tokedex/core';
export { FidelityError } from '@tokedex/core/ir';
export type {
  ContinuationLeaseStore, FidelityDecision, FidelityDegradation, FidelityPolicy, FidelityReasoningSettings
} from '@tokedex/core/ir';

export {
  EventBatchSchema, SCHEMA_VERSION, TelemetryEventSchema, flushTelemetry, tokedexTelemetry
} from '@tokedex/telemetry';
export type {
  BufferState,
  EventBatch, Telemetry, TelemetryConfig, TelemetryEvent, TokedexTelemetryOptions, WireError
} from '@tokedex/telemetry';
