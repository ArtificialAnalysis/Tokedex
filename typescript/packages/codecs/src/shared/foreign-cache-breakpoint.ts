import type { CanonicalResponseRequest, FidelityIssue, InputContentPart, InputItem, ProviderDegradationRule } from '@tokedex/core/ir';

// Prompt-cache breakpoints addressed to a target without them. A breakpoint
// only asks the provider to cache the prefix it ends; the answer is the same
// without it. So a target with no carrier drops every breakpoint: best-effort
// routing reports the drop, and strict routing refuses the target.

const FEATURE = 'prompt_cache.breakpoint';
// The compiled lane reports its breakpoint drop at this path too.
const PATH = '$.promptCacheBreakpoint';

function carriesBreakpoint(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { readonly promptCacheBreakpoint?: unknown }).promptCacheBreakpoint !== undefined;
}

function partsCarryBreakpoint(parts: unknown): boolean {
  return Array.isArray(parts) && parts.some(carriesBreakpoint);
}

function toolsCarryBreakpoint(tools: unknown, depth = 0): boolean {
  if (!Array.isArray(tools)) return false;
  return tools.some((tool: unknown) => {
    if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return false;
    const declaration = tool as Record<string, unknown>;
    if (declaration['type'] === 'function' || declaration['type'] === 'custom') return carriesBreakpoint(declaration);
    if (depth >= 8) return false;
    if (declaration['type'] !== 'namespace' && declaration['type'] !== 'tool_search' && declaration['type'] !== 'deferred') return false;
    const config = declaration['config'];
    return config !== null && typeof config === 'object' && !Array.isArray(config)
      && toolsCarryBreakpoint((config as Record<string, unknown>)['tools'], depth + 1);
  });
}

function itemCarriesBreakpoint(item: InputItem, parts: boolean): boolean {
  // A tool call or its result carries one itself, and an assistant's text one no
  // target but Messages has a place for.
  if (carriesBreakpoint(item)) return true;
  if (item.type === 'message' && item.role === 'assistant') return partsCarryBreakpoint(item.content);
  if (!parts) return false;
  if (item.type === 'message') return partsCarryBreakpoint(item.content);
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') return partsCarryBreakpoint(item.output);
  return false;
}

/**
 * Whether the request carries a breakpoint this target cannot. `parts: false`
 * is for a target that carries the breakpoints on input parts itself, so only
 * those on an assistant's turn, a tool result and a tool definition remain.
 */
export function hasForeignCacheBreakpoints(request: CanonicalResponseRequest, options: { readonly parts?: boolean } = {}): boolean {
  const parts = options.parts ?? true;
  const items = [
    ...(Array.isArray(request.instructions) ? request.instructions as readonly InputItem[] : []),
    ...(Array.isArray(request.input) ? request.input as readonly InputItem[] : []),
  ];
  return items.some((item) => itemCarriesBreakpoint(item, parts))
    || toolsCarryBreakpoint(request.tools)
    || items.some((item) => (item.type === 'additional_tools' || item.type === 'tool_search_output') && toolsCarryBreakpoint(item.tools));
}

// The lists a breakpoint can be in. Anything else may be the caller's own data, a schema with a property of that name included.
const MARKED_LISTS = ['content', 'output', 'tools'] as const;

function stripBreakpoints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripBreakpoints);
  if (typeof value !== 'object' || value === null) return value;
  const { promptCacheBreakpoint: _mark, ...rest } = value as Record<string, unknown>;
  for (const key of MARKED_LISTS) if (Array.isArray(rest[key])) rest[key] = stripBreakpoints(rest[key]);
  // A namespace keeps its tools in its configuration.
  const config = rest['config'];
  if (typeof config === 'object' && config !== null && Array.isArray((config as Record<string, unknown>)['tools'])) {
    rest['config'] = { ...config, tools: stripBreakpoints((config as Record<string, unknown>)['tools']) };
  }
  return rest;
}

/** The request without its breakpoints or prompt-cache hint, leaving a caller's own schemas and arguments as they are. */
export function withoutCacheBreakpoints(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const { promptCache: _promptCache, ...rest } = request;
  return {
    ...rest,
    ...(Array.isArray(rest.instructions) ? { instructions: stripBreakpoints(rest.instructions) as typeof rest.instructions } : {}),
    ...(Array.isArray(rest.input) ? { input: stripBreakpoints(rest.input) as typeof rest.input } : {}),
    ...(Array.isArray(rest.tools) ? { tools: stripBreakpoints(rest.tools) as typeof rest.tools } : {}),
  };
}

/**
 * Text that is an array only so a breakpoint could ride one of its parts, back
 * as the string it would otherwise have been, for a target that drops the
 * breakpoint and only accepts that content as a string.
 */
export function withoutBreakpointParts(content: string | readonly InputContentPart[]): string | readonly InputContentPart[] {
  if (typeof content === 'string' || !content.some(carriesBreakpoint)) return content;
  if (!content.every((part) => part.type === 'input_text')) return content;
  return content.map((part) => (part.type === 'input_text' ? part.text : '')).join('');
}

/** The item with text that was split only to hold a breakpoint in one piece again. */
function inOnePiece(item: InputItem): InputItem {
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') return { ...item, output: withoutBreakpointParts(item.output) };
  if (item.type !== 'message' || item.role === 'user' || typeof item.content === 'string') return item;
  if (item.role !== 'assistant') return { ...item, content: withoutBreakpointParts(item.content) };
  const text = item.content.flatMap((part) => part.type === 'output_text' ? [part.text] : []).join('');
  return { ...item, content: [...(text === '' ? [] : [{ type: 'output_text' as const, text, annotations: [] }]), ...item.content.filter((part) => part.type !== 'output_text')] };
}

/** The items as they would be had the caller placed no breakpoint. The same array when none has one. */
export function itemsWithoutCacheBreakpoints(items: readonly InputItem[]): readonly InputItem[] {
  if (!items.some((item) => itemCarriesBreakpoint(item, true))) return items;
  return items.map((item) => itemCarriesBreakpoint(item, true) ? stripBreakpoints(inOnePiece(item)) as InputItem : item);
}

export function foreignCacheBreakpointIssue(code: ProviderDegradationRule['code'], target: string): FidelityIssue {
  return {
    code,
    path: PATH,
    feature: 'prompt-cache breakpoint',
    fidelity: 'unsupported',
    reason: `${target} has no carrier for a caller-placed prompt-cache breakpoint.`,
  };
}

/** The one feature a dropped breakpoint raises. */
export const CACHE_BREAKPOINT_FEATURE = FEATURE;

export function foreignCacheBreakpointFeature(present: boolean): readonly string[] {
  return present ? [FEATURE] : [];
}

export function foreignCacheBreakpointDegradation(code: ProviderDegradationRule['code'], target: string): ProviderDegradationRule {
  return {
    code,
    when: { all: [FEATURE] },
    path: PATH,
    feature: 'prompt-cache breakpoint',
    action: 'omit',
    semantic: 'advisory',
    source: FEATURE,
    target: 'provider_default',
    reason: `${target} has no carrier for a caller-placed prompt-cache breakpoint, so every breakpoint is dropped and the provider caches as it would without one.`,
  };
}
