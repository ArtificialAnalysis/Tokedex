import { createFromWire } from '../../shared/wire.js';
import type { PromptCacheBreakpoint } from '@tokedex/core/ir';

export const fromWire = createFromWire('Anthropic wire value is not JSON');

// Members a decoder kept beside `type` and `ttl` go back out verbatim, never
// over the two canonical ones.
export function cacheControl(breakpoint: PromptCacheBreakpoint | undefined): { readonly cache_control?: Record<string, unknown> } {
  if (breakpoint === undefined) return {};
  return {
    cache_control: {
      ...breakpoint.extensions?.['anthropic.messages'],
      type: 'ephemeral',
      ...(breakpoint.ttl !== undefined ? { ttl: breakpoint.ttl } : {}),
    },
  };
}
