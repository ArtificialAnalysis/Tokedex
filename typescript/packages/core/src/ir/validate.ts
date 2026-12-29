import type { ZodType } from 'zod';
import { CanonicalValidationError } from './errors.js';
import { appendPath, requestBoundsErrorOf } from './request-bounds.js';
import {
  CanonicalResponseRequestSchema,
  CanonicalResponseSchema,
  CanonicalStreamEventSchema,
  CanonicalInputSchema,
  InputItemSchema,
  ModelInvocationResultSchema,
  ModelStreamEventSchema,
  OutputItemSchema,
} from './schemas.js';
import type { CanonicalResponse, ModelInvocationResult } from './response.js';
import type { CanonicalResponseRequest, CanonicalInput } from './request.js';
import type { CanonicalInvocationRequest } from './ingress.js';
import type { CanonicalStreamEvent, ModelStreamEvent } from './stream-events.js';
import type { InputItem, OutputItem } from './items.js';

function assertSchema<T>(schema: ZodType<T>, value: unknown, path: string): asserts value is T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return;
  const first = parsed.error.issues[0];
  if (first === undefined) throw new CanonicalValidationError(path, 'is not valid canonical data');
  throw requestBoundsErrorOf(first, path) ?? new CanonicalValidationError(appendPath(path, first.path), first.message);
}

/** Throws CanonicalValidationError unless the value is a valid input item; `path` prefixes the reported path. */
export function assertInputItem(item: unknown, path = '$'): asserts item is InputItem {
  assertSchema(InputItemSchema, item, path);
}

/** Throws CanonicalValidationError unless the value is valid canonical input; `path` prefixes the reported path. */
export function assertCanonicalInput(input: unknown, path = '$'): asserts input is CanonicalInput {
  assertSchema(CanonicalInputSchema, input, path);
}

/** Throws CanonicalValidationError unless the value is a valid output item; `path` prefixes the reported path. */
export function assertOutputItem(item: unknown, path = '$'): asserts item is OutputItem {
  assertSchema(OutputItemSchema, item, path);
}

/** Throws unless the value is a valid canonical response request; a bounds breach raises RequestBoundsError. */
export function assertCanonicalResponseRequest(request: unknown): asserts request is CanonicalResponseRequest {
  assertSchema(CanonicalResponseRequestSchema, request, '$');
}

/** Throws unless the value is an invocation request with a valid request and an ingress dialect that allows its controls. */
export function assertCanonicalInvocationRequest(value: unknown): asserts value is CanonicalInvocationRequest {
  if (typeof value !== 'object' || value === null) throw new CanonicalValidationError('$', 'must be an invocation request');
  const invocation = value as Partial<CanonicalInvocationRequest>;
  assertCanonicalResponseRequest(invocation.request);
  if (invocation.ingress === undefined) throw new CanonicalValidationError('$.ingress', 'is required');
  if (invocation.ingress.dialect !== 'openai.completions' &&
      (invocation.request.bestOf != null || invocation.request.echo != null || invocation.request.suffix != null)) {
    throw new CanonicalValidationError('$.request', 'legacy Completion controls require openai.completions ingress');
  }
}

/** Throws CanonicalValidationError unless the value is a valid canonical response. */
export function assertCanonicalResponse(response: unknown): asserts response is CanonicalResponse {
  assertSchema(CanonicalResponseSchema, response, '$');
}

/** Throws CanonicalValidationError unless the value is a valid canonical stream event. */
export function assertCanonicalStreamEvent(event: unknown): asserts event is CanonicalStreamEvent {
  assertSchema(CanonicalStreamEventSchema, event, '$');
}

/** Throws CanonicalValidationError unless the value is a valid model invocation result. */
export function assertModelInvocationResult(result: unknown): asserts result is ModelInvocationResult {
  assertSchema(ModelInvocationResultSchema, result, '$');
}

/** Throws CanonicalValidationError unless the value is a valid model stream event. */
export function assertModelStreamEvent(event: unknown): asserts event is ModelStreamEvent {
  assertSchema(ModelStreamEventSchema, event, '$');
}
