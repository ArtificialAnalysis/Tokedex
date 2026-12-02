import * as z from 'zod';

// Wire schema for telemetry batches.
//
// Every event mirrors a core `Sink` event plus a `type` discriminator, so
// the SDK's sink events stay the single source of truth. Privacy: these
// are metadata only — message counts, model, provider, usage, durations,
// error kinds. There is no field for prompts, tool arguments, or response
// text, because the underlying sink events don't carry them.

export const SCHEMA_VERSION = 1;

const requestSummarySchema = z.object({
  messageCount: z.number().int().nonnegative(),
  hasTools: z.boolean(),
  hasImages: z.boolean(),
  hasReasoning: z.boolean(),
  toolCount: z.number().int().nonnegative().optional(),
});

const usageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  reasoningOutputTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  cacheCreationInputTokens: z.number().optional(),
  imageInputTokens: z.number().optional(),
  audioInputTokens: z.number().optional(),
});

const wireErrorSchema = z.object({
  kind: z.string(),
  subkind: z.string().optional(),
  statusCode: z.number().optional(),
  retryAfterMs: z.number().optional(),
});

const requestStartSchema = z.object({
  type: z.literal('request_start'),
  requestId: z.string(),
  provider: z.string(),
  model: z.string(),
  startedAt: z.string(),
  routeTags: z.array(z.string()).optional(),
  requestSummary: requestSummarySchema,
});

const responseSchema = z.object({
  type: z.literal('response'),
  requestId: z.string(),
  provider: z.string(),
  model: z.string(),
  durationMs: z.number(),
  finishReason: z.string(),
  usage: usageSchema.optional(),
});

const errorSchema = z.object({
  type: z.literal('error'),
  requestId: z.string(),
  provider: z.string(),
  model: z.string(),
  error: wireErrorSchema,
});

const retryAttemptSchema = z.object({
  type: z.literal('retry_attempt'),
  requestId: z.string(),
  provider: z.string(),
  model: z.string(),
  attempt: z.number().int(),
  backoffMs: z.number(),
  error: wireErrorSchema,
});

export const TelemetryEventSchema = z.discriminatedUnion('type', [
  requestStartSchema,
  responseSchema,
  errorSchema,
  retryAttemptSchema,
]);

export const EventBatchSchema = z.object({
  sdk: z.object({ name: z.string(), version: z.string() }),
  schemaVersion: z.number(),
  sentAt: z.string(),
  events: z.array(TelemetryEventSchema),
});

export type WireError = z.infer<typeof wireErrorSchema>;
export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;
export type EventBatch = z.infer<typeof EventBatchSchema>;
