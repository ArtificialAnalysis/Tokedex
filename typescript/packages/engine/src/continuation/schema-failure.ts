import { isSchemaFailure } from '@tokedex/codecs/anthropic';
import type { CanonicalResponse, CanonicalResponseRequest, ModelStreamEvent } from '@tokedex/core/ir';
import { MAX_BUFFERED_STREAM_BYTES } from './response-store-limits.js';
import { GatewayError } from '../contracts/errors.js';
import { toolDeclarations } from '../contracts/tool-families.js';

const MESSAGES = 'anthropic.messages';

export function callerRuns(item: { readonly type: string }): boolean {
  return item.type === 'function_call' || item.type === 'custom_tool_call';
}

export function failedItsSchema(response: CanonicalResponse): boolean {
  return isSchemaFailure(response.termination?.nativeReason);
}

/**
 * Whether a completed call could reach the caller before a schema failure
 * discards its turn. Responses and Google send a call as final and cannot take
 * it back; Chat makes its calls final only at the end. Pass the wire of the
 * member serving this attempt: other wires never end this way, and their
 * callers start tools as soon as a call arrives.
 */
export function holdsCompletedCalls(clientDialectId: string, request: CanonicalResponseRequest, servingDialectId: string | undefined): boolean {
  return servingDialectId === MESSAGES
    && (clientDialectId === 'openai.responses' || clientDialectId === 'google.generate-content')
    && (request.text?.format?.type === 'json_schema' || toolDeclarations(request).some(({ tool }) => tool.type === 'function' && tool.strict === true));
}

/** One attempt's public frames from its first completed call on, kept until the turn's ending is known. */
export class CompletedCallHold {
  #frames: unknown[] | undefined;
  #bytes = 0;

  /** The frames the caller gets now. */
  next(event: ModelStreamEvent, frames: readonly unknown[], holds: boolean): readonly unknown[] {
    const type = event.event.type;
    if (this.#frames === undefined) {
      if (!holds || (type !== 'response.function_call_arguments.done' && type !== 'response.custom_tool_call_input.done')) return frames;
      this.#frames = [];
    }
    if (type === 'error' || type === 'response.failed') {
      this.#frames = undefined;
      return frames;
    }
    if (type === 'response.completed' || type === 'response.incomplete') {
      const released = [...this.#frames, ...frames];
      this.#frames = undefined;
      return released;
    }
    this.#bytes += new TextEncoder().encode(JSON.stringify(event)).byteLength;
    if (this.#bytes > MAX_BUFFERED_STREAM_BYTES) throw new GatewayError('ProviderInvalidResponse', 'held stream exceeds its bounded event capacity');
    this.#frames.push(...frames);
    return [];
  }
}
