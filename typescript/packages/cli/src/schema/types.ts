export type ValueType =
  | { kind: 'boolean' | 'string' | 'url' | 'path' | 'integer' | 'json' | 'datetime' | 'field-list' | 'usd' | 'signed-usd' }
  | { kind: 'enum'; values: readonly string[] };

export interface InputSpec {
  name: string;
  description: string;
  type: ValueType;
  required: boolean;
  repeatable: boolean;
  default: string | number | boolean | null;
}

export interface OptionSpec extends InputSpec {
  aliases: readonly string[];
  environment?: string;
}

export type ConstraintSpec =
  | { kind: 'exactlyOne' | 'atMostOne'; options: readonly string[] }
  | { kind: 'requires'; option: string; required: string }
  | { kind: 'requiredUnless'; option: string; unlessAny: readonly string[] }
  | { kind: 'requiredWhen'; option: string; value: string; required: string };

export interface OutputField {
  name: string;
  type: string;
  description: string;
  sensitive: false;
}

export type HttpDependencies =
  | { kind: 'fixed'; routes: readonly string[] }
  | { kind: 'dynamic' | 'none' };

export interface CommandNode {
  name: string;
  summary: string;
  description: string;
  arguments: readonly InputSpec[];
  options: readonly OptionSpec[];
  constraints: readonly ConstraintSpec[];
  environment: readonly { name: string; description: string }[];
  examples: readonly { command: string; description: string }[];
  related: readonly string[];
  operation: null | {
    id: string;
    effect: 'read' | 'write' | 'http-method';
    target: 'framework' | 'http' | 'profile';
    // session-only: the gateway serves the route only to interactive sessions, so this bearer-only CLI always
    // refuses it with zero effects (no request, credential, profile or file read), --dry-run included.
    availability: 'implemented' | 'not-implemented' | 'session-only';
    http: HttpDependencies;
  };
  // ndjson: one complete envelope per line as records arrive; --jq is refused.
  output: { version: 1; fields: readonly OutputField[]; format?: 'ndjson' };
  children: readonly CommandNode[];
  // Kept and dispatchable, but absent from help, schema output, completion, the reference and suggestions.
  hidden?: true;
}
