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
    if (declaration['type'] === 'function') return carriesBreakpoint(declaration);
    if (depth >= 8) return false;
    if (declaration['type'] !== 'namespace' && declaration['type'] !== 'tool_search' && declaration['type'] !== 'deferred') return false;
    const config = declaration['config'];
    return config !== null && typeof config === 'object' && !Array.isArray(config)
      && toolsCarryBreakpoint((config as Record<string, unknown>)['tools'], depth + 1);
  });
}

function itemCarriesBreakpoint(item: InputItem, parts: boolean): boolean {
  if (item.type === 'function_call_output' && item.promptCacheBreakpoint !== undefined) return true;
  if (!parts) return false;
  if (item.type === 'message') return partsCarryBreakpoint(item.content);
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') return partsCarryBreakpoint(item.output);
  return false;
}

/**
 * Whether the request carries a breakpoint this target cannot. `parts: false`
 * is for a target that carries content-part breakpoints itself, so only the
 * tool-result and tool-definition breakpoints remain.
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

const APPLICATION_DATA_KEYS = new Set(['parameters', 'arguments']);

/** The request without its breakpoints or prompt-cache hint, leaving a caller's own schemas and arguments as they are. */
export function withoutCacheBreakpoints(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const stripItem = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(stripItem);
    if (typeof item !== 'object' || item === null) return item;
    const entries = Object.entries(item as Record<string, unknown>)
      .filter(([key]) => key !== 'promptCacheBreakpoint')
      .map(([key, value]) => [key, APPLICATION_DATA_KEYS.has(key) ? value : stripItem(value)] as const);
    return Object.fromEntries(entries);
  };
  const { promptCache: _promptCache, ...rest } = request;
  return stripItem(rest) as CanonicalResponseRequest;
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

export function foreignCacheBreakpointIssue(code: ProviderDegradationRule['code'], target: string): FidelityIssue {
  return {
    code,
    path: PATH,
    feature: 'prompt-cache breakpoint',
    fidelity: 'unsupported',
    reason: `${target} has no carrier for a caller-placed prompt-cache breakpoint.`,
  };
}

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
