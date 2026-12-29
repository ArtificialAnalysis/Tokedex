import {
  type ToolDefinition,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  FidelityError,
  canonicalJson,
} from '@tokedex/core/ir';
import { hasNativeRequestEnvelope } from '../native/request-state.js';
import { anthropicSearchOptions, MESSAGES_SEARCH_TOOL } from '../web-search.js';
import { cacheControl } from './wire-values.js';

// Anthropic has no custom tool, so one is sent as a function tool taking a
// single string. Its calls come back as `tool_use` blocks under the same name,
// which the decoders turn back into custom tool calls; the names are what tie
// the two together, so a request may not declare one name twice.
export const CUSTOM_TOOL_INPUT = 'input';

/** The custom tool names a request declares, for the decoders. */
export function anthropicCustomToolNames(request: CanonicalResponseRequest): ReadonlySet<string> {
  return new Set((request.tools ?? []).flatMap((tool) => tool.type === 'custom' ? [tool.name] : []));
}

/** A declared custom tool's call: the string its single input carries. */
export function customToolInput(input: unknown, name: string): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new TypeError(`Anthropic custom tool ${name} call input is not an object`);
  const keys = Object.keys(input);
  const value = (input as Record<string, unknown>)[CUSTOM_TOOL_INPUT];
  if (keys.length !== 1 || typeof value !== 'string') throw new TypeError(`Anthropic custom tool ${name} call input is not a single string`);
  return value;
}

// The engine has already admitted the target and disclosed any change to
// search access. Raw native requests keep their original response blocks.
export function translatesAnthropicWebSearch(request: CanonicalResponseRequest, policy: FidelityPolicy): boolean {
  if (policy !== 'best_effort' || hasNativeRequestEnvelope(request)) return false;
  const searches = request.tools?.filter((tool) => tool.type === 'web_search' || tool.type === 'web_search_preview');
  return searches?.length === 1 && searches[0]?.type === 'web_search' && anthropicSearchOptions(searches[0]) !== undefined;
}

export function encodeTool(tool: ToolDefinition, index: number): unknown {
  if (tool.type === 'function') {
    return { name: tool.name, ...(tool.description != null ? { description: tool.description } : {}), input_schema: tool.parameters, ...(tool.strict != null ? { strict: tool.strict } : {}), ...cacheControl(tool.promptCacheBreakpoint) };
  }
  if (tool.type === 'custom') {
    return {
      name: tool.name,
      ...(tool.description != null ? { description: tool.description } : {}),
      input_schema: {
        type: 'object',
        properties: {
          [CUSTOM_TOOL_INPUT]: {
            type: 'string',
            ...(tool.format != null ? { description: `Input constrained by the caller's custom format: ${JSON.stringify(canonicalJson(tool.format))}` } : {}),
          },
        },
        required: [CUSTOM_TOOL_INPUT],
        additionalProperties: false,
      },
      ...cacheControl(tool.promptCacheBreakpoint),
    };
  }
  if (tool.type === 'web_search' || tool.type === 'web_search_preview') {
    // The check of every request field refuses these two by name.
    const { filters: _filters, searchContextSize: _searchContextSize, ...search } = tool;
    const options = anthropicSearchOptions(search);
    if (options === undefined) throw new FidelityError([{ path: `$.tools[${index}]`, feature: 'unsupported web search controls', fidelity: 'unsupported' }]);
    return { type: MESSAGES_SEARCH_TOOL, name: 'web_search', ...options };
  }
  throw new FidelityError([{ path: `$.tools[${index}]`, feature: tool.type, fidelity: 'unsupported' }]);
}
