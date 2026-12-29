import type { ZodTypeAny, z } from 'zod';

import { ConfigurationError, StructuredOutputError } from '../errors.js';
import type { ResponseFormat } from '../types.js';
import { zodToStrictJsonSchema } from './json-schema.js';

export { acceptsClosedSchema } from './json-schema.js';

type JsonSchemaResponseFormat = Exclude<ResponseFormat, 'text' | 'json'>;

/** A schema paired with the response format that asks the provider for it. */
export interface PreparedStructuredOutput<TSchema extends ZodTypeAny> {
  /** The schema, as passed in. */
  readonly schema: TSchema;
  /** Response format carrying the JSON Schema; its `strict` flag is set only when the schema could be made strict-compatible. */
  readonly responseFormat: JsonSchemaResponseFormat;
}

/** Options for `prepareStructuredOutput`. */
export interface PrepareStructuredOutputOptions {
  /** Which public API is preparing the schema; it shapes the error messages. */
  readonly entryPoint: 'structured' | 'run' | 'responses.parse';
  /** Provider-facing name for the schema. */
  readonly name?: string;
  /** Provider-facing description of the schema. */
  readonly description?: string;
}

/**
 * Convert a native TypeScript schema to the canonical strict JSON-Schema
 * request shape. Both one-turn structured() and multi-step run() use this
 * preparation so provider-facing schema behavior cannot drift.
 */
export function prepareStructuredOutput<TSchema extends ZodTypeAny>(
  schema: TSchema,
  options: PrepareStructuredOutputOptions
): PreparedStructuredOutput<TSchema> {
  const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(schema);
  if (!isObjectJsonSchema(jsonSchema)) {
    const observedType =
      'type' in jsonSchema && jsonSchema['type'] !== undefined ? String(jsonSchema['type']) : 'unknown';
    const prefix = options.entryPoint === 'run' ? 'run() outputSchema' : `${options.entryPoint}()`;
    const remediation =
      options.entryPoint === 'structured'
        ? 'Wrap your schema in z.object({ value: yourSchema }) or use chat() and parse manually.'
        : 'Use an object schema with a named field for the value.';
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: `${prefix} requires an object schema; got "${observedType}". ${remediation}`,
    });
  }

  if (options.entryPoint === 'responses.parse' && !strictCompatible) {
    throw new ConfigurationError({
      kind: 'Configuration', subkind: 'InvalidConfig',
      message: 'responses.parse requires a schema compatible with strict JSON Schema',
    });
  }

  return {
    schema,
    responseFormat: {
      jsonSchema,
      strict: strictCompatible,
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.description !== undefined ? { description: options.description } : {}),
    },
  };
}

/** Decode and validate completed JSON output with the requested schema. */
export function parseStructuredText<TSchema extends ZodTypeAny>(
  prepared: PreparedStructuredOutput<TSchema>,
  text: string,
  entryPoint: 'run' | 'responses.parse',
): z.infer<TSchema> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (cause) {
    throw new StructuredOutputError({
      kind: 'StructuredOutput',
      subkind: 'InvalidJson',
      message: `${entryPoint}: terminal output was not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    });
  }

  try {
    return prepared.schema.parse(decoded);
  } catch (cause) {
    throw new StructuredOutputError({
      kind: 'StructuredOutput',
      subkind: 'SchemaValidationFailed',
      message: `${entryPoint}: terminal output did not match outputSchema: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    });
  }
}

function isObjectJsonSchema(jsonSchema: Readonly<Record<string, unknown>>): boolean {
  return jsonSchema['type'] === 'object';
}
