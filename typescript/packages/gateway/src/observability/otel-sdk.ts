import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  context as otelContext,
  trace,
  type AttributeValue,
  type Attributes,
  type Context,
  type Span as ApiSpan,
  type Tracer,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes, type Resource } from '@opentelemetry/resources';
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  RandomIdGenerator,
  SimpleSpanProcessor,
  type BufferConfig,
  type IdGenerator,
  type SpanExporter,
  type SpanProcessor,
  type TracerConfig,
} from '@opentelemetry/sdk-trace-base';
import {
  createObservabilityRecorder,
  type GatewayObservability,
  type ObservabilityRecorderOptions,
} from './observability-recorder.js';
import type { OtelDrain, OtelExportPayload, OtelResourceAttributes } from './otel.js';

export type OpenTelemetryTraceIdSource = 'tokedex' | 'otel-context';

// Queues a specific (tokedex-derived) trace/span id for the NEXT span the SDK
// starts. The OTel `Tracer.startSpan` API mints span ids via the provider's
// IdGenerator and gives no way to set a span's own id directly; this is the
// supported seam to make the exported span carry the tokedex id.
export interface SpanIdForcer {
  force(traceId: string, spanId: string): void;
}

export interface OpenTelemetrySpanDrainOptions {
  readonly tracer: Tracer;
  readonly parentContext?: Context;
  readonly traceIdSource?: OpenTelemetryTraceIdSource;
  readonly resourceAttributes?: OtelResourceAttributes;
  // When provided (managed recorder only), the drain forces the SDK to stamp the
  // tokedex trace/span id onto the exported span in `tokedex` mode so its own
  // spanId matches the id tokedex reports elsewhere (attributes, HTTP drains).
  readonly forceIds?: SpanIdForcer;
}

// Forces the SDK to stamp queued ids onto the next started span, then falls back
// to the delegate's random ids. Span creation is synchronous, so setting the
// next ids immediately before `startSpan` and consuming them inside it cannot
// interleave with another span on the single-threaded event loop.
export class ForcingIdGenerator implements IdGenerator, SpanIdForcer {
  private nextTraceId: string | undefined;
  private nextSpanId: string | undefined;
  constructor(private readonly delegate: IdGenerator = new RandomIdGenerator()) {}
  force(traceId: string, spanId: string): void {
    this.nextTraceId = traceId;
    this.nextSpanId = spanId;
  }
  generateTraceId(): string {
    const id = this.nextTraceId;
    this.nextTraceId = undefined;
    return id ?? this.delegate.generateTraceId();
  }
  generateSpanId(): string {
    const id = this.nextSpanId;
    this.nextSpanId = undefined;
    return id ?? this.delegate.generateSpanId();
  }
}

export interface OpenTelemetryRecorderOptions extends Omit<ObservabilityRecorderOptions, 'otelDrains'> {
  readonly tracer: Tracer;
  readonly parentContext?: Context;
  readonly traceIdSource?: OpenTelemetryTraceIdSource;
  readonly forceIds?: SpanIdForcer;
  readonly otelDrains?: ReadonlyArray<OtelDrain>;
}

export interface ManagedOpenTelemetryRecorderOptions extends Omit<ObservabilityRecorderOptions, 'otelDrains'> {
  readonly otlpUrl?: string;
  readonly otlpHeaders?: Readonly<Record<string, string>>;
  readonly exporter?: SpanExporter;
  readonly spanProcessor?: 'batch' | 'simple';
  readonly batchConfig?: BufferConfig;
  readonly spanProcessors?: ReadonlyArray<SpanProcessor>;
  readonly tracerConfig?: Omit<TracerConfig, 'resource' | 'spanProcessors'>;
  readonly resource?: Resource;
  readonly resourceAttributes?: OtelResourceAttributes;
  readonly registerGlobal?: boolean;
  readonly traceIdSource?: OpenTelemetryTraceIdSource;
  readonly otelDrains?: ReadonlyArray<OtelDrain>;
}

export interface ManagedOpenTelemetryRecorder extends GatewayObservability {
  readonly tracer: Tracer;
  readonly tracerProvider: BasicTracerProvider;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

type OtlpSpan = OtelExportPayload['resourceSpans'][number]['scopeSpans'][number]['spans'][number];
type OtlpSpanEvent = OtlpSpan['events'][number];
type OtlpAttribute = OtlpSpan['attributes'][number];

export function createOpenTelemetrySpanDrain(options: OpenTelemetrySpanDrainOptions): OtelDrain {
  return {
    name: 'opentelemetry-sdk',
    ...(options.resourceAttributes !== undefined ? { resourceAttributes: options.resourceAttributes } : {}),
    export(payload) {
      const span = firstOtlpSpan(payload);
      if (span === undefined) return;
      exportSpanWithSdk(span, options);
    },
  };
}

export function createOpenTelemetryRecorder(options: OpenTelemetryRecorderOptions): GatewayObservability {
  const { tracer, parentContext, traceIdSource, forceIds, otelDrains, ...recorderOptions } = options;
  return createObservabilityRecorder({
    ...recorderOptions,
    otelDrains: [
      createOpenTelemetrySpanDrain({
        tracer,
        ...(parentContext !== undefined ? { parentContext } : {}),
        ...(traceIdSource !== undefined ? { traceIdSource } : {}),
        ...(forceIds !== undefined ? { forceIds } : {}),
      }),
      ...(otelDrains ?? []),
    ],
  });
}

export function createManagedOpenTelemetryRecorder(
  options: ManagedOpenTelemetryRecorderOptions = {}
): ManagedOpenTelemetryRecorder {
  const resource =
    options.resource ??
    resourceFromAttributes({
      'service.name': options.serviceName ?? 'tokedex-gateway',
      ...(options.resourceAttributes ?? {}),
    });
  const spanProcessors = options.spanProcessors ?? [
    managedSpanProcessor({
      ...(options.exporter !== undefined ? { exporter: options.exporter } : {}),
      ...(options.otlpUrl !== undefined ? { url: options.otlpUrl } : {}),
      ...(options.otlpHeaders !== undefined ? { headers: options.otlpHeaders } : {}),
      ...(options.spanProcessor !== undefined ? { spanProcessor: options.spanProcessor } : {}),
      ...(options.batchConfig !== undefined ? { batchConfig: options.batchConfig } : {}),
    }),
  ];
  // Own the SDK's id generation so a `tokedex`-mode span carries the
  // tokedex trace/span id as its OWN identity (see ForcingIdGenerator). Falls
  // back to any caller-supplied generator (or random) for non-forced spans.
  const idGenerator = new ForcingIdGenerator(options.tracerConfig?.idGenerator);
  const tracerProvider = new BasicTracerProvider({
    ...(options.tracerConfig ?? {}),
    idGenerator,
    resource,
    spanProcessors: [...spanProcessors],
  });
  if (options.registerGlobal === true) {
    trace.setGlobalTracerProvider(tracerProvider);
  }
  const tracer = tracerProvider.getTracer('@tokedex/gateway', '0.0.1');
  const recorder = createOpenTelemetryRecorder({
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.serviceName !== undefined ? { serviceName: options.serviceName } : {}),
    ...(options.traceIdSource !== undefined ? { traceIdSource: options.traceIdSource } : {}),
    ...(options.otelDrains !== undefined ? { otelDrains: options.otelDrains } : {}),
    ...(options.resourceAttributes !== undefined ? { otelResourceAttributes: options.resourceAttributes } : {}),
    ...(options.serverTextCapture !== undefined ? { serverTextCapture: options.serverTextCapture } : {}),
    tracer,
    forceIds: idGenerator,
  });
  return {
    ...recorder,
    tracer,
    tracerProvider,
    forceFlush: () => tracerProvider.forceFlush(),
    shutdown: () => tracerProvider.shutdown(),
  };
}

function managedSpanProcessor(options: {
  readonly exporter?: SpanExporter;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly spanProcessor?: 'batch' | 'simple';
  readonly batchConfig?: BufferConfig;
}): SpanProcessor {
  const exporter =
    options.exporter ??
    new OTLPTraceExporter({
      ...(options.url !== undefined ? { url: options.url } : {}),
      ...(options.headers !== undefined ? { headers: options.headers } : {}),
    });
  return options.spanProcessor === 'simple'
    ? new SimpleSpanProcessor(exporter)
    : new BatchSpanProcessor(exporter, options.batchConfig);
}

function exportSpanWithSdk(span: OtlpSpan, options: OpenTelemetrySpanDrainOptions): ApiSpan {
  // In `tokedex` mode the tokedex ids ARE the span's identity. Queue them so
  // the SDK stamps them onto the root span it is about to start (otherwise it
  // mints a fresh random spanId and the id no longer correlates).
  if (options.traceIdSource !== 'otel-context' && options.forceIds !== undefined) {
    options.forceIds.force(span.traceId, span.spanId);
  }
  const parentContext = parentContextFor(span, options);
  const sdkSpan = options.tracer.startSpan(
    span.name,
    {
      kind: span.kind === 2 ? SpanKind.SERVER : SpanKind.CLIENT,
      startTime: timeFromUnixNano(span.startTimeUnixNano),
      attributes: attributesFromOtlp(span.attributes),
    },
    parentContext
  );
  for (const event of span.events) {
    sdkSpan.addEvent(event.name, attributesFromOtlp(event.attributes), timeFromUnixNano(event.timeUnixNano));
  }
  sdkSpan.setStatus(
    span.status.code === 2
      ? {
          code: SpanStatusCode.ERROR,
          ...(span.status.message !== undefined ? { message: span.status.message } : {}),
        }
      : { code: SpanStatusCode.OK }
  );
  sdkSpan.end(timeFromUnixNano(span.endTimeUnixNano));
  return sdkSpan;
}

function parentContextFor(span: OtlpSpan, options: OpenTelemetrySpanDrainOptions): Context {
  const baseContext = options.parentContext ?? otelContext.active() ?? ROOT_CONTEXT;
  if (options.traceIdSource === 'otel-context') return baseContext;
  // `tokedex` mode. With a forcer the span is emitted as a ROOT span carrying
  // the tokedex trace/span id as its own identity — strip any ambient parent
  // so the SDK mints (i.e. uses the forced) trace id rather than inheriting one.
  if (options.forceIds !== undefined) {
    return trace.deleteSpan(baseContext);
  }
  // No forcer (external tracer we don't own): we can't set the span's own id, so
  // seed the tokedex trace id as a remote parent purely for trace-level
  // correlation. The tokedex span id is still carried on `tokedex.request.id`.
  return trace.setSpanContext(baseContext, {
    traceId: span.traceId,
    spanId: span.spanId,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
}

function firstOtlpSpan(payload: OtelExportPayload): OtlpSpan | undefined {
  return payload.resourceSpans[0]?.scopeSpans[0]?.spans[0];
}

function attributesFromOtlp(attributes: ReadonlyArray<OtlpAttribute>): Attributes {
  const output: Attributes = {};
  for (const attribute of attributes) {
    const value = attributeValueFromOtlp(attribute.value);
    if (value !== undefined) output[attribute.key] = value;
  }
  return output;
}

function attributeValueFromOtlp(value: OtlpAttribute['value']): AttributeValue | undefined {
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.arrayValue !== undefined) return arrayValueFromOtlp(value.arrayValue.values);
  return undefined;
}

function arrayValueFromOtlp(values: ReadonlyArray<OtlpAttribute['value']>): AttributeValue | undefined {
  const converted = values.map(attributeValueFromOtlp).filter((item): item is AttributeValue => item !== undefined);
  if (converted.length === 0) return undefined;
  if (converted.every((item): item is string => typeof item === 'string')) return converted;
  if (converted.every((item): item is number => typeof item === 'number')) return converted;
  if (converted.every((item): item is boolean => typeof item === 'boolean')) return converted;
  return converted.map((item) => String(item));
}

function timeFromUnixNano(value: string): Date {
  try {
    return new Date(Number(BigInt(value) / 1_000_000n));
  } catch {
    return new Date();
  }
}
