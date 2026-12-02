/** Public native dialect resources. Both execution modes consume the same operation. */
import { cancelledRequest, whileActive } from '@tokedex/core/internal/cancellation';
import type { JsonObject } from '@tokedex/core/ir';
import { parseStructuredText, prepareStructuredOutput } from '@tokedex/core/internal/structured-output';
import type { ZodTypeAny, z } from 'zod';
import type { DialectBinding } from '@tokedex/engine';
import type { RouterNativeCallOptions } from './router.js';
import { cancellableStream } from './cancellable-stream.js';
import { startCallTimeout } from './call-deadline.js';
import type { GeminiRequest, GeminiResponse, MessageCountTokensRequest, MessageRequest, MessageResponse, MessageStreamEvent, MessageTokenCount, ResponseObject, ResponseRequest, ResponseStreamEvent } from '@tokedex/codecs/public-wire';

export interface NativeOperation {
  readonly binding: DialectBinding;
  readonly body: unknown;
  /** Google names its public model in the request path. */
  readonly model?: string;
  readonly count?: boolean;
}

export interface NativeHost {
  respond(operation: NativeOperation, options?: RouterNativeCallOptions): Promise<unknown>;
  stream(operation: NativeOperation, options: RouterNativeCallOptions & { signal: AbortSignal }): AsyncIterable<unknown>;
}

export function nativePath(operation: NativeOperation, streaming: boolean): string {
  if (operation.model !== undefined) {
    const route = operation.binding.routes?.find((entry) => entry.kind === 'single-model-segment' && entry.stream === streaming);
    if (route?.kind !== 'single-model-segment') throw new TypeError('Invalid Gemini model path');
    return route.prefix + encodeURIComponent(operation.model) + route.suffix + (route.query === 'alt-sse' ? '?alt=sse' : '');
  }
  if (operation.binding.path === undefined) throw new TypeError('Native route requires a model');
  return operation.binding.path + (operation.count === true ? '/count_tokens' : '');
}

function streamNative<Event>(host: NativeHost, op: NativeOperation, call?: RouterNativeCallOptions): AsyncIterable<Event> {
  const options = startCallTimeout(call);
  return cancellableStream(options?.signal, async function* (signal) {
    for await (const event of host.stream(op, { ...options, signal })) yield event as Event;
  });
}

export class NativeResource<Input extends { readonly stream?: boolean }, Output, Event> {
  constructor(protected readonly host: NativeHost, protected readonly binding: DialectBinding) {}

  /** Create a native response, or a native event stream when `stream: true`. */
  create(input: Input & { readonly stream: true }, options?: RouterNativeCallOptions): Promise<AsyncIterable<Event>>;
  create(input: Input & { readonly stream?: false }, options?: RouterNativeCallOptions): Promise<Output>;
  create(input: Input, options?: RouterNativeCallOptions): Promise<Output | AsyncIterable<Event>>;
  async create(input: Input, call?: RouterNativeCallOptions): Promise<Output | AsyncIterable<Event>> {
    const options = startCallTimeout(call);
    if (input.stream === true) return this.stream(input, options);
    return await this.host.respond({ binding: this.binding, body: input }, options) as Output;
  }

  /** Stream decoded native event objects. */
  stream(input: Input, options?: RouterNativeCallOptions): AsyncIterable<Event> {
    return streamNative(this.host, { binding: this.binding, body: { ...input, stream: true } }, options);
  }
}

/** Native Responses fields plus the validated output, when the model supplied one. */
export interface ParsedResponse<T> extends ResponseObject {
  /** Validated assistant output, or null for a refusal, a tool-only response or an incomplete turn. */
  readonly outputParsed: T | null;
}

type ParseRequest<S extends ZodTypeAny> = Omit<ResponseRequest, 'stream' | 'text'> & {
  readonly textFormat: S;
  readonly stream?: false;
  readonly text?: Omit<NonNullable<ResponseRequest['text']>, 'format'> & { readonly format?: never } | null;
};

export class ResponsesResource extends NativeResource<ResponseRequest, ResponseObject, ResponseStreamEvent> {
  /** Request schema-constrained output over the Responses dialect and validate the completed text. */
  async parse<S extends ZodTypeAny>({ textFormat, ...input }: ParseRequest<S>, call?: RouterNativeCallOptions): Promise<ParsedResponse<z.infer<S>>> {
    // One timeout covers the schema work and the call it makes.
    const options = startCallTimeout(call);
    const signal = options?.signal;
    const active = <T>(work: () => Promise<T>) => signal
      ? whileActive(signal, work, () => cancelledRequest('tokedex', input.model, signal))
      : work();
    // Zod runs caller code synchronously. Let a deadline that elapsed during that
    // work fire before dispatching or returning a successfully parsed response.
    const schemaWork = <T>(work: () => T) => active(async () => {
      try { return work(); } finally {
        if (signal && !signal.aborted) await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    });
    const prepared = await schemaWork(() => {
      if (input.stream || input.text?.format !== undefined) throw new TypeError('responses.parse requires buffered output and controls text.format');
      return prepareStructuredOutput(textFormat, { entryPoint: 'responses.parse' });
    });
    const response = await active(() => this.create({
      ...input,
      text: { ...input.text, format: { type: 'json_schema', name: 'response', schema: prepared.responseFormat.jsonSchema as JsonObject, strict: true } },
    }, options));
    return schemaWork(() => {
      const content = response.output.flatMap(item =>
        item.type === 'message' && item.role === 'assistant' && item.status === 'completed' && item.phase !== 'commentary'
          ? item.content : []);
      const parts = content.filter(part => part.type === 'output_text');
      const outputParsed = response.status === 'completed' && parts.length > 0 && !content.some(part => part.type === 'refusal')
        ? parseStructuredText(prepared, parts.map(part => part.text).join(''), 'responses.parse') : null;
      return Object.defineProperty({ ...response, outputParsed }, 'outputParsed', { enumerable: false });
    });
  }
}

export class MessagesResource extends NativeResource<MessageRequest, MessageResponse, MessageStreamEvent> {
  /** Count input tokens and distinguish a local estimate from a provider count. */
  async countTokens(input: MessageCountTokensRequest, options?: RouterNativeCallOptions): Promise<MessageTokenCount> {
    return await this.host.respond({ binding: this.binding, body: input, count: true }, startCallTimeout(options)) as MessageTokenCount;
  }
}

/** Gemini GenerateContent with model and delivery mode bound to the route. */
export class GenerateContentResource {
  constructor(private readonly host: NativeHost, private readonly binding: DialectBinding) {}

  /** Generate a buffered native Gemini response. */
  async create({ model, ...body }: GeminiRequest & { readonly model: string }, options?: RouterNativeCallOptions): Promise<GeminiResponse> {
    return await this.host.respond({ binding: this.binding, body, model }, startCallTimeout(options)) as GeminiResponse;
  }

  /** Stream native Gemini response frames. */
  stream({ model, ...body }: GeminiRequest & { readonly model: string }, options?: RouterNativeCallOptions): AsyncIterable<GeminiResponse> {
    return streamNative(this.host, { binding: this.binding, body, model }, options);
  }
}
