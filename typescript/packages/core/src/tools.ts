import type { ZodTypeAny, z } from 'zod';
import type { MaybeAsync } from './internal/hooks.js';
import { zodToStrictJsonSchema } from './internal/json-schema.js';
import type { PromptCacheBreakpoint } from './ir/content.js';

// `tool()` factory + canonical ToolDef shape. Replaces the placeholder
// `ToolDef` in types.ts (which had `parameters: unknown`) with a
// strongly-typed Zod-shaped variant. Translators consume the cached
// `jsonSchema` directly — they don't re-derive at request time.
//
// `execute` is optional:
//   • Present  → `run` calls it; result becomes a tool message
//   • Absent   → user is expected to run the tool themselves; missing
//                execute under `run` throws ToolExecutionError
//                with subkind "NoExecuteCallback"

/** A tool the model may call, with its argument schema and optional implementation. */
export interface ToolDef<TArgs = unknown, TResult = unknown> {
  /** Name the model uses to call the tool. */
  readonly name: string;
  /** What the tool does, shown to the model. */
  readonly description: string;
  /** Zod schema for the tool's arguments. */
  readonly parameters: ZodTypeAny;
  // Cached at construction so translators don't re-pay the conversion
  // cost per request. Stable across the ToolDef's lifetime.
  /** Wire-provided tools may preserve an omitted or explicit-null schema. */
  readonly jsonSchema?: object | null;
  /** Whether the schema can be sent in a provider's strict mode. */
  readonly strictCompatible?: boolean;
  /** Marks the end of a cacheable prompt prefix at this tool. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
  /**
   * Method-form (not arrow-typed field) so it's bivariant — lets the
   * user mix `ToolDef<unknown>` (the loop's array element type) with
   * concrete-typed tools like `ToolDef<{ city: string }>` in the same
   * `tools: ReadonlyArray<ToolDef>` slot. The runtime body still
   * receives `unknown` and dispatches; user code at the `tool()` call
   * site keeps full TArgs inference for the execute callback.
   */
  execute?(args: TArgs): MaybeAsync<TResult>;
}

/** Options for `tool()`. */
export interface ToolOptions<TSchema extends ZodTypeAny> {
  /** Name the model uses to call the tool. */
  readonly name: string;
  /** What the tool does, shown to the model. */
  readonly description: string;
  /** Zod schema for the tool's arguments. */
  readonly parameters: TSchema;
  /** Runs the tool with validated arguments. When absent, `run` fails with a `NoExecuteCallback` error if the model calls it. */
  readonly execute?: (args: z.infer<TSchema>) => MaybeAsync<unknown>;
}

/** Defines a tool and converts its schema to JSON Schema once, up front. */
export function tool<TSchema extends ZodTypeAny>(opts: ToolOptions<TSchema>): ToolDef<z.infer<TSchema>> {
  const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(opts.parameters);
  return {
    name: opts.name,
    description: opts.description,
    parameters: opts.parameters,
    jsonSchema,
    strictCompatible,
    ...(opts.execute !== undefined ? { execute: opts.execute } : {}),
  };
}
