import { FidelityError, type CanonicalResponseRequest, type FidelityPolicy, type InputContentPart, type InputItem } from '@tokedex/core/ir';
import { withoutCacheBreakpoints } from '../../shared/foreign-cache-breakpoint.js';
import { MAX_NESTED_TOOL_DEPTH } from './request-tools.js';
import { type CompiledResponsesCacheBreakpointPolicy, responsesImageFile } from './request-content.js';

const CACHE_EXTENSION_KEYS = new Set([
  'prompt_cache_breakpoint',
  'prompt_cache_key',
  'prompt_cache_retention',
  'prompt_cache_options',
]);

function cacheFidelityError(path: string, feature: string): FidelityError {
  return new FidelityError([{ path, feature, fidelity: 'unsupported' }], 'request');
}

function assertNoCacheExtension(value: unknown, path: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const carrier = value as Record<string, unknown>;
  const key = [...CACHE_EXTENSION_KEYS].find((candidate) => Object.hasOwn(carrier, candidate));
  if (key !== undefined) throw cacheFidelityError(`${path}.${key}`, 'raw Responses cache extension');
}

function assertNoCacheToolExtensions(tools: unknown, path: string, depth = 0): void {
  if (!Array.isArray(tools)) return;
  if (depth >= MAX_NESTED_TOOL_DEPTH) {
    throw cacheFidelityError(path, 'nested Responses tool declaration exceeds the codec depth limit');
  }
  tools.forEach((tool, index) => {
    if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return;
    const record = tool as Record<string, unknown>;
    const extensions = record['extensions'];
    if (extensions !== null && typeof extensions === 'object' && !Array.isArray(extensions)) {
      assertNoCacheExtension((extensions as Record<string, unknown>)['openai.responses'], `${path}[${index}].extensions.openai.responses`);
    }
    if (record['type'] !== 'namespace') return;
    const config = record['config'];
    if (config === null || typeof config !== 'object' || Array.isArray(config)) return;
    assertNoCacheToolExtensions((config as Record<string, unknown>)['tools'], `${path}[${index}].config.tools`, depth + 1);
  });
}

/**
 * Check the complete canonical request immediately before a compiled native
 * Responses invocation. It is deliberately strict about location, count, and
 * raw extension controls so defaults cannot inject a cache policy after the
 * Engine admits the public request.
 */
export function assertCompiledResponsesCacheBreakpoints(
  request: CanonicalResponseRequest,
  policy: CompiledResponsesCacheBreakpointPolicy,
): void {
  assertNoCacheExtension(request.extensions?.['openai.responses'], '$.extensions.openai.responses');
  assertNoCacheToolExtensions(request.tools, '$.tools');
  let count = 0;
  const assertPart = (
    part: unknown,
    path: string,
    placement: CompiledResponsesCacheBreakpointPolicy['placements'][number] | 'unsupported',
  ): void => {
    if (part === null || typeof part !== 'object' || Array.isArray(part)) return;
    const record = part as {
      readonly type?: unknown;
      readonly promptCacheBreakpoint?: unknown;
      readonly extensions?: { readonly ['openai.responses']?: unknown };
    };
    assertNoCacheExtension(record.extensions?.['openai.responses'], `${path}.extensions.openai.responses`);
    const breakpoint = record.promptCacheBreakpoint;
    if (breakpoint === undefined) return;
    if (breakpoint === null || typeof breakpoint !== 'object' || Array.isArray(breakpoint)) {
      throw cacheFidelityError(`${path}.promptCacheBreakpoint`, 'malformed Responses cache breakpoint');
    }
    const marker = breakpoint as Record<string, unknown>;
    const unexpected = Object.keys(marker).find((key) => key !== 'type' && key !== 'ttl');
    if (marker['type'] !== 'prompt_cache_breakpoint' || unexpected !== undefined) {
      throw cacheFidelityError(`${path}.promptCacheBreakpoint`, 'malformed Responses cache breakpoint');
    }
    if ((record.type !== 'input_text' && record.type !== 'input_image')
      || placement === 'unsupported' || !policy.placements.includes(placement)
      || (record.type === 'input_image') !== (placement === 'message.input_image')) {
      throw cacheFidelityError(`${path}.promptCacheBreakpoint`, 'unadmitted Responses cache breakpoint placement');
    }
    if (marker['ttl'] !== undefined) {
      throw cacheFidelityError(`${path}.promptCacheBreakpoint.ttl`, 'per-part Responses cache TTL');
    }
    count += 1;
  };
  for (const field of ['instructions', 'input'] as const) {
    const items = request[field];
    if (!Array.isArray(items)) continue;
    (items as readonly InputItem[]).forEach((item, itemIndex) => {
      const path = `$.${field}[${itemIndex}]`;
      assertNoCacheExtension(item.extensions?.['openai.responses'], `${path}.extensions.openai.responses`);
      if (item.type === 'additional_tools') assertNoCacheToolExtensions(item.tools, `${path}.tools`);
      if (item.type === 'message' && Array.isArray(item.content)) {
        (item.content as readonly unknown[]).forEach((raw: unknown, partIndex: number) => {
          // An image file is placed as the input_image it is sent as.
          const file = raw as Partial<Extract<InputContentPart, { type: 'input_file' }>> | null;
          const part = file?.type === 'input_file' && typeof file.source === 'object' && file.source !== null
            ? responsesImageFile(file as Extract<InputContentPart, { type: 'input_file' }>) ?? raw : raw;
          const placement = item.role === 'assistant' ? 'unsupported'
            : part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'input_image'
              ? 'message.input_image' : 'message.input_text';
          assertPart(part, `${path}.content[${partIndex}]`, placement);
        });
      } else if (item.type === 'function_call_output' && Array.isArray(item.output)) {
        (item.output as readonly unknown[]).forEach((part: unknown, partIndex: number) => assertPart(part, `${path}.output[${partIndex}]`, 'function_call_output.input_text'));
      } else if (item.type === 'custom_tool_call_output' && Array.isArray(item.output)) {
        (item.output as readonly unknown[]).forEach((part: unknown, partIndex: number) => assertPart(part, `${path}.output[${partIndex}]`, 'unsupported'));
      }
    });
  }
  if (count > policy.maxBreakpoints) throw cacheFidelityError('$.input', 'too many Responses cache breakpoints');
  const promptCache = request.promptCache;
  // Cache controls reach the upstream whether or not any breakpoint marks the
  // input, so they face the same admission in both cases.
  const declaresControls = promptCache !== undefined && promptCache !== null
    && (promptCache.mode != null || promptCache.ttl != null);
  if (count === 0 && !declaresControls) return;
  if (
    promptCache === undefined
    || promptCache === null
    || promptCache.mode !== policy.mode
    || promptCache.ttl !== policy.ttl
  ) {
    throw cacheFidelityError('$.promptCache', 'unadmitted Responses cache controls');
  }
}

/** An answer's text has no typed mark, so a caller's mark on one arrives as a raw field of its part. */
function withoutRawMarks(request: CanonicalResponseRequest): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) return request;
  const input = (request.input as readonly InputItem[]).map((item): InputItem => {
    if (item.type !== 'message' || item.role !== 'assistant' || typeof item.content === 'string') return item;
    return { ...item, content: item.content.map((part) => {
      const raw = part.extensions?.['openai.responses'];
      if (raw === undefined || !Object.hasOwn(raw, 'prompt_cache_breakpoint')) return part;
      const { prompt_cache_breakpoint: _mark, ...rest } = raw;
      return { ...part, extensions: { ...part.extensions, 'openai.responses': rest } };
    }) };
  });
  return { ...request, input };
}

/**
 * The request as a compiled Responses route takes its cache controls. A mark
 * only asks for caching, so best effort sends a request whose marks this route
 * refuses without any of them; `unmarked` is then true for the report.
 */
export function compiledCacheControls(request: CanonicalResponseRequest, policy: CompiledResponsesCacheBreakpointPolicy, fidelity: FidelityPolicy): { readonly request: CanonicalResponseRequest; readonly unmarked: boolean } {
  try {
    assertCompiledResponsesCacheBreakpoints(request, policy);
    return { request, unmarked: false };
  } catch (error) {
    if (fidelity !== 'best_effort' || !(error instanceof FidelityError)) throw error;
  }
  const { mode: _mode, ttl: _ttl, ...promptCache } = request.promptCache ?? {};
  const unmarked = { ...withoutRawMarks(withoutCacheBreakpoints(request)), ...(request.promptCache == null ? {} : { promptCache }) };
  // Whatever is still refused was no mark.
  assertCompiledResponsesCacheBreakpoints(unmarked, policy);
  return { request: unmarked, unmarked: true };
}
