import { canonicalJson, canonicalStringify, FidelityError, type CanonicalResponse, type JsonObject, type JsonValue, type ModelInvocationResult } from '@tokedex/core/ir';
import { createFromWire } from '../shared/wire.js';
import { compiledAnthropicNativeResponseBlocks } from './native/encode-response.js';
import { validateAnthropicFallbackMessage, validateAnthropicFallbackStreamEvent } from './fallback-validation.js';
import { publicStreamRecord, encodePublicStreamRecord, type PublicStreamRecord } from '../shared/public-wire.js';

type NativeFrame = { readonly type: string; readonly value: JsonObject };
const BLOCK_FIELDS: Readonly<Record<string, readonly string[]>> = {
  text: ['type', 'text', 'citations'], thinking: ['type', 'thinking', 'signature'],
  redacted_thinking: ['type', 'data'], tool_use: ['type', 'id', 'name', 'input', 'caller', 'toolset_name'],
  fallback: ['type', 'from', 'to', 'trigger'],
};
const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens_details', 'iterations', 'fallback_credit', 'cache_creation', 'inference_geo', 'server_tool_use', 'service_tier', 'speed'] as const;
const fromWire = createFromWire('Anthropic native details are not JSON');
const STOP_FIELDS = ['stop_reason', 'stop_sequence', 'stop_details', 'container'] as const;
function object(value: unknown): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('native projection requires an object');
  return value as JsonObject;
}
function select(value: JsonObject, fields: readonly string[]): JsonObject {
  return canonicalJson(Object.fromEntries(fields.filter((key) => Object.hasOwn(value, key) && value[key] !== undefined).map((key) => [key, value[key]]))) as JsonObject;
}
function unsupported(path: string): never {
  throw new FidelityError([{ path, feature: 'checked native fallback projection', fidelity: 'unsupported' }], 'response');
}
function block(value: unknown, issues: Set<string>): JsonObject {
  const raw = object(value);
  const fields = typeof raw.type === 'string' ? BLOCK_FIELDS[raw.type] : undefined;
  if (fields === undefined || Object.keys(raw).some((key) => !fields.includes(key))) issues.add('$.content');
  if (raw.type === 'tool_use') {
    if (raw.caller !== undefined) {
      const caller = object(raw.caller);
      if (typeof caller.type !== 'string') throw new TypeError('native tool caller is invalid');
      if (caller.type !== 'direct' || Object.keys(caller).some((key) => key !== 'type')) issues.add('$.content.caller');
    }
    if (raw.toolset_name !== undefined && raw.toolset_name !== null) {
      if (typeof raw.toolset_name !== 'string') throw new TypeError('native toolset is invalid');
      issues.add('$.content.toolset_name');
    }
  }
  return select(raw, fields ?? ['type']);
}
function comparableBlocks(blocks: readonly JsonObject[]): readonly JsonObject[] {
  return blocks.map((entry) => Object.fromEntries(Object.entries(entry).filter(([key, value]) => !(entry.type === 'text' && key === 'citations' && (value === null || Array.isArray(value) && value.length === 0)) && !(entry.type === 'tool_use' && (key === 'caller' || key === 'toolset_name')))) as JsonObject);
}
function same(left: unknown, right: unknown): boolean { return canonicalStringify(left) === canonicalStringify(right); }

/** Detached typed native observations, bounded and owned by one admitted attempt. */
export class CheckedAnthropicNativeProjection {
  readonly #issues = new Set<string>();
  readonly #frames: NativeFrame[] = [];
  readonly #content: Record<string, JsonValue>[] = [];
  #buffered: JsonObject | undefined;
  #bytes = 0;
  #terminal: JsonObject | undefined;
  #toolJson = new Map<number, string>();
  constructor(readonly maximumBytes: number) {}

  #known(value: JsonObject, fields: readonly string[], path: string): JsonObject {
    if (Object.keys(value).some((key) => !fields.includes(key))) this.#issues.add(path);
    return select(value, fields);
  }
  #usage(value: unknown): JsonObject {
    const raw = object(value);
    const count = (value: unknown) => { if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new TypeError('native billing count is invalid'); };
    for (const [field, counts] of [['cache_creation', ['ephemeral_1h_input_tokens', 'ephemeral_5m_input_tokens']], ['server_tool_use', ['web_fetch_requests', 'web_search_requests']]] as const) {
      if (raw[field] !== undefined && raw[field] !== null) {
        const record = object(raw[field]);
        this.#known(record, counts, '$.usage');
        for (const key of counts) count(record[key]);
      }
    }
    if (raw.inference_geo !== undefined && raw.inference_geo !== null && typeof raw.inference_geo !== 'string') throw new TypeError('native inference location is invalid');
    for (const [field, choices] of [['service_tier', ['standard', 'priority', 'batch']], ['speed', ['standard', 'fast']]] as const) {
      const value = raw[field];
      if (value !== undefined && value !== null && (typeof value !== 'string' || !(choices as readonly string[]).includes(value))) throw new TypeError('native billing enum is invalid');
    }
    if (raw.output_tokens_details !== undefined && raw.output_tokens_details !== null) this.#known(object(raw.output_tokens_details), ['thinking_tokens'], '$.usage.output_tokens_details');
    return this.#known(raw, USAGE_FIELDS, '$.usage');
  }
  #metadata(raw: JsonObject, fields: readonly string[]): JsonObject {
    const result = select(raw, fields);
    for (const field of fields) if (raw[field] !== undefined && raw[field] !== null) {
      if (field === 'context_management') {
        const value = object(raw[field]);
        if (!Array.isArray(value.applied_edits)) throw new TypeError('native context edits are invalid');
        if (Object.keys(value).some((key) => key !== 'applied_edits') || value.applied_edits.length > 0) this.#issues.add('$.context_management');
      } else this.#issues.add(`$.${field}`);
    }
    return result;
  }
  #message(value: unknown): JsonObject {
    const raw = object(value);
    const fields = ['id', 'type', 'role', 'model', ...STOP_FIELDS, 'content', 'usage', 'context_management', 'diagnostics', 'input_transformations'];
    this.#known(raw, fields, '$');
    return { ...select(raw, ['id', 'type', 'role', 'model', ...STOP_FIELDS]), ...this.#metadata(raw, ['container', 'context_management', 'diagnostics', 'input_transformations']), content: (raw.content as unknown[]).map((entry) => block(entry, this.#issues)), usage: this.#usage(raw.usage) };
  }
  assertSupported(): void { const path = this.#issues.values().next().value; if (path !== undefined) unsupported(path); }

  snapshot(raw: unknown, stream: boolean): JsonObject | undefined {
    if (!stream) { validateAnthropicFallbackMessage(raw); return this.#message(raw); }
    const value = object(raw);
    validateAnthropicFallbackStreamEvent(typeof value.type === 'string' ? value.type : undefined, raw);
    if (value.type === 'message_start') { this.#known(value, ['type', 'message'], '$.stream'); return { type: 'message_start', message: this.#message(value.message) }; }
    if (value.type === 'content_block_start') {
      this.#known(value, ['type', 'index', 'content_block'], '$.stream');
      return { type: 'content_block_start', index: value.index!, content_block: block(value.content_block, this.#issues) };
    }
    if (value.type === 'content_block_delta') {
      this.#known(value, ['type', 'index', 'delta'], '$.stream');
      const delta = object(value.delta);
      return { type: 'content_block_delta', index: value.index!, delta: this.#known(delta, ['type', 'text', 'thinking', 'signature', 'partial_json', 'citation'], '$.stream.delta') };
    }
    if (value.type === 'content_block_stop') return this.#known(value, ['type', 'index'], '$.stream');
    if (value.type === 'message_delta') {
      this.#known(value, ['type', 'delta', 'usage', 'context_management'], '$.stream');
      const delta = object(value.delta);
      this.#known(delta, STOP_FIELDS, '$.stream.delta');
      return { type: 'message_delta', delta: { ...select(delta, STOP_FIELDS), ...this.#metadata(delta, ['container']) }, usage: this.#usage(value.usage), ...this.#metadata(value, ['context_management']) };
    }
    if (value.type === 'message_stop') return this.#known(value, ['type'], '$.stream');
    // Pings have no semantic output; provider errors retain the ordinary typed error path.
    return undefined;
  }
  capture(snapshot: JsonObject, stream: boolean): void {
    this.#bytes += new TextEncoder().encode(JSON.stringify(snapshot)).byteLength + 16;
    if (this.#bytes > this.maximumBytes) {
      this.#issues.add('$.stream');
      this.#frames.length = 0; this.#content.length = 0; this.#buffered = undefined; this.#terminal = undefined; this.#toolJson.clear();
      return;
    }
    if (!stream) { this.#buffered = structuredClone(snapshot); return; }
    const value = structuredClone(snapshot);
    this.#frames.push({ type: value.type as string, value });
    if (value.type === 'content_block_start') {
      const index = value.index as number;
      this.#content[index] = structuredClone(object(value.content_block));
      if (this.#content[index].type === 'tool_use') this.#toolJson.set(index, '');
    } else if (value.type === 'content_block_delta') {
      const index = value.index as number;
      const target = this.#content[index];
      const delta = object(value.delta);
      if (target === undefined) throw new TypeError('native delta before block');
      if (delta.type === 'text_delta' && target.type === 'text') target.text = String(target.text) + String(delta.text);
      else if (delta.type === 'thinking_delta' && target.type === 'thinking') target.thinking = String(target.thinking) + String(delta.thinking);
      else if (delta.type === 'signature_delta' && target.type === 'thinking') target.signature = String(target.signature ?? '') + String(delta.signature);
      else if (delta.type === 'input_json_delta' && target.type === 'tool_use') this.#toolJson.set(index, (this.#toolJson.get(index) ?? '') + String(delta.partial_json));
      else if (delta.type === 'citations_delta' && target.type === 'text') target.citations = [...(Array.isArray(target.citations) ? target.citations : []), delta.citation!];
      else throw new TypeError('native delta and block disagree');
    } else if (value.type === 'content_block_stop') {
      const index = value.index as number;
      const input = this.#toolJson.get(index);
      if (input !== undefined) { this.#content[index]!.input = canonicalJson(input === '' ? {} : JSON.parse(input)); this.#toolJson.delete(index); }
    } else if (value.type === 'message_delta') this.#terminal = object(value.delta);
  }
  validateResponse(response: CanonicalResponse, created = false): void {
    if (created) return;
    if (this.#issues.size > 0) return; // The trusted session owns unsupported-output vetoes.
    // Tool input is parsed at its block's stop, so what is left here is an interrupted call the decoder leaves out.
    const observed = this.#buffered?.content ?? this.#content.filter((_block, index) => !this.#toolJson.has(index));
    if (!same(comparableBlocks(observed as readonly JsonObject[]), compiledAnthropicNativeResponseBlocks(response.output))) throw new TypeError('decoded native content differs from observed content');
    const terminal = this.#buffered ?? this.#terminal;
    if (terminal === undefined) throw new TypeError('native projection has no terminal');
    const details = response.termination?.details;
    if (!same(details ?? null, fromWire(terminal.stop_details ?? null))) throw new TypeError('decoded native refusal details differ');
  }
  encodeObject(result: ModelInvocationResult, servingModel: string): JsonObject {
    this.assertSupported();
    if (result.responses.length !== 1 || this.#buffered === undefined) unsupported('$.responses');
    const response = result.responses[0]!;
    this.validateResponse(response);
    const wire = { ...structuredClone(this.#buffered), id: response.id, model: servingModel };
    validateAnthropicFallbackMessage(wire);
    return wire;
  }
  encode(result: ModelInvocationResult, servingModel: string): string {
    return JSON.stringify(this.encodeObject(result, servingModel));
  }
  drainEvents(responseId?: string): readonly PublicStreamRecord[] {
    this.assertSupported();
    return this.#frames.splice(0).map(({ type, value }) => {
      const fields = type === 'message_start' && responseId !== undefined ? { ...value, message: { ...object(value.message), id: responseId } } : value;
      // Stateless ingress validation is also the native egress grammar check.
      validateAnthropicFallbackStreamEvent(type, fields);
      return publicStreamRecord(fields, type);
    });
  }
  drain(responseId?: string): readonly string[] {
    return this.drainEvents(responseId).map(encodePublicStreamRecord);
  }
  blocks(): readonly JsonObject[] { return structuredClone(this.#buffered?.content as readonly JsonObject[] | undefined ?? this.#content); }
  clear(): void { this.#frames.length = 0; this.#content.length = 0; this.#buffered = undefined; this.#terminal = undefined; this.#toolJson.clear(); this.#issues.clear(); this.#bytes = 0; }
}
