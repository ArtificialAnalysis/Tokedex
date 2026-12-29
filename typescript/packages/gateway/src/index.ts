// Public surface for `@tokedex/gateway`.
//
// Embeddable compiled HTTP serving and authentication helpers. The Node CLI and
// standalone server composition stay outside this portable entrypoint.

export type { SourceRecord, AuditSink } from './observability/request-context.js';

export { createCompiledGatewayApp } from './compiled/app.js';
export { CompiledGatewayRuntime } from './compiled/app/runtime.js';
export type { CompiledGatewayApp } from './compiled/app.js';
export type { CompiledGatewayDeps } from './compiled/app/gateway-inputs.js';
export type { CompiledGatewayAuthConfiguration, CompiledGatewaySnapshotInput } from './compiled/app/snapshot.js';
export { compiledOpenAiChatBinding, compiledResponsesBinding, compiledAnthropicMessagesBinding, compiledGoogleGenerateContentBinding } from './compiled/standard-bindings.js';
export type { DialectErrorEncoding, GatewayDialectBinding } from './compiled/standard-bindings.js';

// The `previous_response_id` / `store: true` state port is owned by the
// engine; the in-memory implementation is the single-process default.
export { createInMemoryResponseContinuationStore } from '@tokedex/engine';
export type { ResponseContinuationStore, StoredResponseContinuation } from '@tokedex/engine';

export type { GatewayConfig, ServerConfig, VirtualKey, GatewayProviderKind } from './config/types.js';

// `server.masterKeyVerifier` is now a REQUIRED field that cannot be
// typed by hand — it is a keyed digest under the install's verifier root. Without
// this export the only way to obtain one would be to run the interactive init
// wizard, which leaves every non-wizard deployment (an embedder building a
// `GatewayConfig` literal, a declarative `--config` file, a container image)
// unable to configure a master key at all. A required field with no reachable
// constructor is not a hardened default, it is a broken one.
//
// PASS THE ENV YOUR GATEWAY WILL AUTHENTICATE UNDER — usually `process.env`, and
// always the same map you hand `createCompiledGatewayApp`/`startStandaloneServer`. The
// verifier is a keyed digest under the verifier root that env resolves, so one
// computed under a different env is unverifiable by the gateway that stores it.
// It is a required parameter for that reason: there is no env this
// library can guess on an embedder's behalf.
export { computeMasterKeyVerifier } from './auth/master-key.js';

// Verifier-only virtual keys, for the same reason. A virtual key is now REQUIRED to be
// `keyId` + `verifier`, and a gateway configuration literal has no other way to
// obtain one: the gateway itself no longer mints virtual keys, so an embedder or a
// declarative deployment would be unable to configure a virtual key at all.
//
// `mintVirtualKey` returns the token and the storable entry SEPARATELY — that
// separation is the show-once contract expressed in types, and it is why this is
// safe to export: a caller has to destructure and deliberately choose to surface
// the token. `computeVerifier` is the lower-level form, for a caller that
// already holds a token.
//
// Both take the env to mint under, for the reason above: a verifier minted under
// one verifier root cannot be checked under another, so pass the same env the
// gateway authenticating these keys is built with.
export { mintVirtualKey } from './auth/virtual-key-verifier.js';
export { computeVerifier } from './auth/credential-verifier.js';
export type { MintedVirtualKey } from './auth/virtual-key-verifier.js';

export { GatewayError } from '@tokedex/engine';
export type { GatewayErrorKind } from '@tokedex/engine';

export type { GatewayLogger, RequestLogEntry, RequestLogError } from './logging/index.js';

export {
  createObservabilityRecorder,
  createObservabilityRecorderFromEnv,
  fingerprintSecret,
} from './observability/observability-recorder.js';
export type {
  OtelBatchRequestOutcome,
} from './observability/otel.js';
export type {
  GatewayObservability,
  ObservabilityRecorderOptions,
  ObservabilityRequestContext,
} from './observability/observability-recorder.js';
export { createGatewayObservabilityFromEnv } from './observability/env.js';
export {
  createArizeOtelDrain,
  createBraintrustOtelDrain,
  createDatadogOtelDrain,
  createGalileoOtelDrain,
  createHoneycombOtelDrain,
  createLangfuseOtelDrain,
  createLangSmithOtelDrain,
  createNewRelicOtelDrain,
  createOtelBroadcastHeaders,
  createOtelTraceMetadata,
  createOtelHttpDrain,
  createSignozOtelDrain,
  createWeaveOtelDrain,
  otelPayloadForCall,
} from './observability/otel.js';
export type {
  ArizeOtelDrainOptions,
  BraintrustOtelDrainOptions,
  DatadogOtelDrainOptions,
  GalileoOtelDrainOptions,
  HoneycombOtelDrainOptions,
  LangfuseOtelDrainOptions,
  LangSmithOtelDrainOptions,
  NewRelicOtelDrainOptions,
  OtelBroadcastOptions,
  OtelTraceMetadataOptions,
  OtelCallExport,
  OtelDrain,
  OtelExportPayload,
  OtelHttpDrainOptions,
  OtelPayloadOptions,
  OtelResourceAttributes,
  SignozOtelDrainOptions,
  SignozRegion,
  WeaveOtelDrainOptions,
} from './observability/otel.js';
export {
  createManagedOpenTelemetryRecorder,
  createOpenTelemetryRecorder,
  createOpenTelemetrySpanDrain,
} from './observability/otel-sdk.js';
export type {
  ManagedOpenTelemetryRecorder,
  ManagedOpenTelemetryRecorderOptions,
  OpenTelemetryRecorderOptions,
  OpenTelemetrySpanDrainOptions,
  OpenTelemetryTraceIdSource,
} from './observability/otel-sdk.js';
