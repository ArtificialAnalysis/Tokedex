import { createObservabilityRecorderFromEnv, type GatewayObservability } from './observability-recorder.js';
import { createManagedOpenTelemetryRecorder, type OpenTelemetryTraceIdSource } from './otel-sdk.js';
import type { OtelDrain } from './otel.js';
import { consoleOtelIngestHeadersFromEnv, consoleOtlpEndpointFromBase, normalizeOtlpTraceEndpoint, parseOtelHeaders } from './otel-config.js';
import { serverTextCaptureFromEnv } from './text-capture.js';

// The env-built observability plus its optional lifecycle handle. In SDK mode
// (`TOKEDEX_OTEL_MODE=sdk`) the managed recorder buffers spans in a
// BatchSpanProcessor whose `forceFlush`/`shutdown` MUST run on exit or buffered
// spans are lost. The previous return type (`GatewayObservability`) narrowed
// those methods away; keeping them reachable here lets the runtime wire them to
// graceful shutdown. Absent (undefined) for the plain HTTP-drain recorder.
export interface GatewayObservabilityFromEnv extends GatewayObservability {
  forceFlush?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface GatewayOtelSdkEnvConfig {
  readonly serviceName: string;
  readonly otlpUrl?: string;
  readonly otlpHeaders?: Readonly<Record<string, string>>;
  readonly traceIdSource: OpenTelemetryTraceIdSource;
  readonly serverTextCapture: boolean;
}

export function createGatewayObservabilityFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  // Extra drains (e.g. the embedded store's) to compose with the env drains.
  // Only wired in the default (plain HTTP-drain) mode; SDK mode uses the OTel
  // BatchSpanProcessor path, which the embedded store does not plug into.
  extraDrains: ReadonlyArray<OtelDrain> = []
): GatewayObservabilityFromEnv | undefined {
  if (!sdkModeEnabled(env)) return createObservabilityRecorderFromEnv(env, extraDrains);
  return createManagedOpenTelemetryRecorder(gatewayOtelSdkEnvConfigFromEnv(env));
}

export function gatewayOtelSdkEnvConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>
): GatewayOtelSdkEnvConfig {
  const configuredOtlpEndpoint =
    env['TOKEDEX_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] ??
    env['TOKEDEX_OTEL_EXPORTER_OTLP_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_ENDPOINT'];
  const consoleOtlpEndpoint = consoleOtlpEndpointFromBase(env['TOKEDEX_CONSOLE_OTLP_ENDPOINT'] ?? env['TOKEDEX_CONSOLE_URL']);
  const otlpEndpoint = configuredOtlpEndpoint ?? consoleOtlpEndpoint;
  const parsedHeaders = parseOtelHeaders(
    env['TOKEDEX_OTEL_EXPORTER_OTLP_HEADERS'] ?? env['OTEL_EXPORTER_OTLP_HEADERS']
  );
  const otlpHeaders =
    configuredOtlpEndpoint === undefined && consoleOtlpEndpoint !== undefined
      ? { ...parsedHeaders, ...consoleOtelIngestHeadersFromEnv(env) }
      : parsedHeaders;
  return {
    serviceName: env['TOKEDEX_OTEL_SERVICE_NAME'] ?? 'tokedex-gateway',
    ...(otlpEndpoint !== undefined && otlpEndpoint !== '' ? { otlpUrl: normalizeOtlpTraceEndpoint(otlpEndpoint) } : {}),
    ...(Object.keys(otlpHeaders).length > 0 ? { otlpHeaders } : {}),
    traceIdSource: traceIdSourceFromEnv(env),
    serverTextCapture: serverTextCaptureFromEnv(env),
  };
}

function sdkModeEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const mode = env['TOKEDEX_OTEL_MODE']?.trim().toLowerCase();
  return mode === 'sdk' || env['TOKEDEX_OTEL_SDK'] === '1';
}

function traceIdSourceFromEnv(env: Readonly<Record<string, string | undefined>>): OpenTelemetryTraceIdSource {
  return env['TOKEDEX_OTEL_TRACE_ID_SOURCE'] === 'otel-context' ? 'otel-context' : 'tokedex';
}
