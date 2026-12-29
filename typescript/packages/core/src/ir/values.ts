import type { ReasoningEffort as NamedReasoningEffort } from '../types.js';

/** A JSON scalar: null, a boolean, a number or a string. */
export type JsonPrimitive = null | boolean | number | string;

/** Any JSON value: a primitive, an array of values, or an object of values. */
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** A JSON object with string keys and read-only JSON values. */
export type JsonObject = Readonly<Record<string, JsonValue>>;

declare const sensitiveReferenceBrand: unique symbol;

/** A transient handle whose cleartext is held by an invocation secret registry. */
export interface SensitiveReference {
  /** Marks this value as a reference to a secret rather than the secret itself. */
  readonly type: 'sensitive_reference';
  /** Opaque key that the invocation secret registry resolves to the cleartext. */
  readonly handle: string;
  /** Always `transient`: the reference resolves only through the invocation registry that issued it, and not after that registry is disposed. */
  readonly persistence: 'transient';
  /** Type-level brand that stops a plain object from being passed as a reference. */
  readonly [sensitiveReferenceBrand]: true;
}

/** Names a wire dialect. The listed values are the built-in dialects; any other string is accepted. */
export type Dialect =
  | 'openai.responses'
  | 'openai.chat_completions'
  | 'openai.completions'
  | 'anthropic.messages'
  | 'google.gemini'
  | (string & {});

/** Provider-specific wire fields kept beside the canonical ones, keyed by dialect name. */
export interface WireExtensions {
  /** The extension fields for one dialect. */
  readonly [dialect: string]: JsonObject;
}

/** Base for canonical values that can carry wire extensions. */
export interface CanonicalNode {
  /** Provider-specific wire fields that have no canonical field, keyed by dialect. */
  readonly extensions?: WireExtensions;
}

/** Reasoning effort as a named level or a number. */
export type ReasoningEffort = NamedReasoningEffort | number;
