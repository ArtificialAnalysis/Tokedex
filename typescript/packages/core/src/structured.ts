import type { ZodTypeAny, z } from 'zod';
import type { TokedexRouter } from './router.js';
import { chatLane, type ChatLane } from './chat-lane.js';
import type { ChatCallOptions } from './chat.js';
import type { ChatRequest, ChatResponse, Message } from './types.js';
import { ConfigurationError } from './errors.js';
import { prepareStructuredOutput } from './internal/structured-output.js';

// Typed structured-output via Zod. v0.1 is non-streaming (streaming
// structured-JSON lands when there's a real use case — OpenAI supports
// incremental schema deltas but it's complex).

/** Options for `structured()`. */
export interface StructuredOptions<TSchema extends ZodTypeAny> {
  /** Zod schema the reply must match. */
  readonly schema: TSchema;
  /**
   * `messages` is optional: supply it here for the multi-message form
   * OR use the prompt-string overload (`structured(router, "prompt", opts)`)
   * and omit it. Exactly one of the two must be provided at the call site;
   * the runtime check below throws ConfigurationError on misuse.
   */
  readonly messages?: ReadonlyArray<Message>;
  /**
   * Forwarded into `responseFormat.name` so the model
   * sees a hint about what shape it's filling.
   */
  readonly schemaName?: string;
  /** Forwarded into `responseFormat.description`; see `schemaName`. */
  readonly description?: string;
  /**
   * Per-call ChatRequest passthrough, as are the fields below it.
   * `responseFormat` is owned by `structured()` and ignored if supplied.
   * `model` is intentionally absent: route.model is authoritative — to
   * call a different model, build a different router.
   */
  readonly temperature?: number;
  /** Upper bound on tokens the model may generate. */
  readonly maxOutputTokens?: number;
  /** Provider-specific request fields, keyed by provider namespace. */
  readonly providerOptions?: ChatRequest['providerOptions'];
  /** Extra provider-specific wire fields, keyed by namespace. */
  readonly extra?: ChatRequest['extra'];
  /** Free-form labels carried with the request. */
  readonly tags?: ReadonlyArray<string>;
}

/** The result of `structured()`. */
export interface StructuredResponse<T> {
  /** The reply parsed and validated against the schema. */
  readonly parsed: T;
  /** The full chat response the value was parsed from. */
  readonly raw: ChatResponse;
}

/**
 * Prompt-string form: structured(router, "prompt", { schema }). Overloads
 * mirror chat()'s ergonomics: a bare prompt-string shortcut alongside the
 * full multi-message form. The third argument's slot shifts between forms.
 */
export function structured<TSchema extends ZodTypeAny>(
  router: TokedexRouter | ChatLane,
  prompt: string,
  opts: StructuredOptions<TSchema>,
  callOptions?: ChatCallOptions
): Promise<StructuredResponse<z.infer<TSchema>>>;
/** Options-only form: structured(router, { schema, messages }). */
export function structured<TSchema extends ZodTypeAny>(
  router: TokedexRouter | ChatLane,
  opts: StructuredOptions<TSchema>,
  callOptions?: ChatCallOptions
): Promise<StructuredResponse<z.infer<TSchema>>>;
export async function structured<TSchema extends ZodTypeAny>(
  router: TokedexRouter | ChatLane,
  arg2: string | StructuredOptions<TSchema>,
  arg3?: StructuredOptions<TSchema> | ChatCallOptions,
  arg4?: ChatCallOptions
): Promise<StructuredResponse<z.infer<TSchema>>> {
  const { opts, callOptions } = normalizeStructuredArgs(arg2, arg3, arg4);
  const prepared = prepareStructuredOutput(opts.schema, {
    entryPoint: 'structured',
    ...(opts.schemaName !== undefined ? { name: opts.schemaName } : {}),
    ...(opts.description !== undefined ? { description: opts.description } : {}),
  });

  const lane = chatLane(router);
  const model = lane.model;
  if (model === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'structured: router has no routes',
    });
  }

  const request: ChatRequest = {
    model,
    messages: opts.messages,
    responseFormat: prepared.responseFormat,
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    ...(opts.maxOutputTokens !== undefined ? { maxOutputTokens: opts.maxOutputTokens } : {}),
    ...(opts.providerOptions !== undefined ? { providerOptions: opts.providerOptions } : {}),
    ...(opts.extra !== undefined ? { extra: opts.extra } : {}),
    ...(opts.tags !== undefined ? { tags: opts.tags } : {}),
  };

  const raw = await lane.chat(request, callOptions);

  // `.parse()` not `.safeParse()` per v0.1 spec — let Zod throw with
  // full diagnostic detail. The user wraps in try/catch if they want
  // to handle parse failures. JSON-repair / model-retry on failure
  // is explicitly out of scope.
  const parsed: z.infer<TSchema> = opts.schema.parse(JSON.parse(raw.text));
  return { parsed, raw };
}

// Internal shape: messages is required after normalization.
interface NormalizedStructuredOptions<TSchema extends ZodTypeAny> extends Omit<StructuredOptions<TSchema>, 'messages'> {
  readonly messages: ReadonlyArray<Message>;
}

// Normalizes the overloaded args into a `{ opts, callOptions }` pair
// with `opts.messages` always populated. Discriminates the union arg
// via `'schema' in` checks (no `as` casts). Runtime checks fire for:
//   • prompt-string form missing options-with-schema as arg 3
//   • prompt-string form + opts.messages both supplied (conflict)
//   • options-object form passing options-with-schema in callOptions slot
//   • options-object form missing messages
function normalizeStructuredArgs<TSchema extends ZodTypeAny>(
  arg2: string | StructuredOptions<TSchema>,
  arg3: StructuredOptions<TSchema> | ChatCallOptions | undefined,
  arg4: ChatCallOptions | undefined
): { opts: NormalizedStructuredOptions<TSchema>; callOptions: ChatCallOptions } {
  if (typeof arg2 === 'string') {
    if (arg3 === undefined || !('schema' in arg3)) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message:
          'structured: prompt-string form requires options-with-schema as the third argument — got `structured(router, "prompt")` with no options',
      });
    }
    // arg3 narrowed to StructuredOptions<TSchema>
    if (arg3.messages !== undefined) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message:
          'structured: cannot supply both a prompt-string (2nd arg) and `messages` in options — pick one. The prompt-string is sugar for `messages: [{ role: "user", content: prompt }]`',
      });
    }
    return {
      opts: { ...arg3, messages: [{ role: 'user', content: arg2 }] },
      callOptions: arg4 ?? {},
    };
  }
  // Options-object form.
  // Slot-confusion detection: assumes `schema` is never a valid ChatCallOptions
  // key. If ChatCallOptions ever gains a `schema` field, replace this check.
  if (arg3 !== undefined && 'schema' in arg3) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message:
        'structured: options-object form takes callOptions as the third argument — pass the options-with-schema as the second argument',
    });
  }
  const messages = arg2.messages;
  if (messages === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'structured: options-object form requires `messages` — or use the prompt-string overload',
    });
  }
  return { opts: { ...arg2, messages }, callOptions: arg3 ?? {} };
}
