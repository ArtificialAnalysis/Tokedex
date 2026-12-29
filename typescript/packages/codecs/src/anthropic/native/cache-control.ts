import type { PromptCacheBreakpoint, JsonObject } from '@tokedex/core/ir';
import { object, onlyKeys, bad, type NativeObject } from './wire-values.js';

export function cacheControl(value: unknown, path: string): PromptCacheBreakpoint | undefined {
  if (value === undefined || value === null) return undefined;
  const control = object(value, path);
  onlyKeys(control, path, ['type', 'ttl']);
  if (control.type !== 'ephemeral') bad(`${path}.type: expected "ephemeral"`);
  if (control.ttl !== undefined && typeof control.ttl !== 'string') bad(`${path}.ttl: expected a string`);
  return { type: 'prompt_cache_breakpoint', ...(control.ttl === undefined ? {} : { ttl: control.ttl }) };
}

// JSON schemas and tool arguments are application data, not Anthropic
// transport controls. A schema property named cache_control must remain
// valid while v1 rejects actual protocol cache-control carriers.
export function cacheControlPaths(value: unknown, path: string): string[] {
  if (Array.isArray(value)) return value.flatMap((entry, index) => cacheControlPaths(entry, `${path}[${index}]`));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) => {
    if (key === 'cache_control') return entry === null ? [] : [`${path}.cache_control`];
    return key === 'input_schema' || key === 'input' ? [] : cacheControlPaths(entry, `${path}.${key}`);
  });
}

// Named target admission examines only native cache carriers. JSON output
// schemas, tool arguments and metadata remain application data.
export function containsNativeCacheCarrier(raw: JsonObject): boolean {
  const block = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const entry = value as JsonObject;
    if (entry.cache_control != null) return true;
    return entry.type === 'tool_result' && Array.isArray(entry.content) && entry.content.some(block);
  };
  return (Array.isArray(raw.tools) && raw.tools.some(block))
    || (Array.isArray(raw.system) && raw.system.some(block))
    || (Array.isArray(raw.messages) && raw.messages.some((message) => {
      if (typeof message !== 'object' || message === null || Array.isArray(message)) return false;
      const content = (message as JsonObject).content;
      return Array.isArray(content) && content.some(block);
    }));
}

export function rejectV1CacheControls(raw: NativeObject): void {
  if (cacheControlPaths(raw, '$').length > 0) bad('Anthropic provider parameters are not installed on this gateway');
}
