// Type-level enforcement tests for `defineProvider` + capability linkage.
//
// This file "passes" iff `tsc -b` accepts it. Each `@ts-expect-error`
// comment asserts that the next call SHOULD fail type-checking; if the
// linkage breaks, the directive becomes unused and `tsc` errors.
//
// No assertions are emitted at runtime — this file is type-system only.

import { defineProvider, type ChatDelta, type ChatRequest, type ChatResponse, type RequestContext } from '../index.js';

const mockChat = async (_req: ChatRequest, _ctx: RequestContext): Promise<ChatResponse> => {
  throw new Error('type-test only');
};

async function* mockStream(): AsyncIterable<ChatDelta> {
  yield { text: '' };
}

// ✅ Allowed — `toolCalling` is declarative (no method requirement).
defineProvider({
  name: 'ok-declarative-only',
  capabilities: ['toolCalling'] as const,
  chat: mockChat,
});

// ✅ Allowed — empty capability list is valid.
defineProvider({
  name: 'ok-empty',
  capabilities: [] as const,
  chat: mockChat,
});

// ❌ `streaming` declared but `stream()` missing.
// @ts-expect-error - stream() required when streaming capability declared
defineProvider({
  name: 'missing-stream',
  capabilities: ['streaming'] as const,
  chat: mockChat,
});

// ❌ `cacheControlHints` declared but `applyCacheBreakpoints()` missing.
// @ts-expect-error - applyCacheBreakpoints() required by cacheControlHints
defineProvider({
  name: 'missing-cache',
  capabilities: ['cacheControlHints'] as const,
  chat: mockChat,
});

// ❌ Multiple capabilities, second one's method is missing.
// @ts-expect-error - tokenEstimation requires estimateInputTokens()
defineProvider({
  name: 'missing-second-method',
  capabilities: ['toolCalling', 'tokenEstimation'] as const,
  chat: mockChat,
});

// ✅ All required methods present for declared caps.
defineProvider({
  name: 'ok-streaming',
  capabilities: ['streaming'] as const,
  chat: mockChat,
  stream: mockStream,
});

// ✅ Mixed declarative + method-requiring caps, all methods present.
defineProvider({
  name: 'ok-mixed',
  capabilities: ['streaming', 'vision', 'cacheControlHints'] as const,
  chat: mockChat,
  stream: mockStream,
  applyCacheBreakpoints: (req: ChatRequest) => req,
});

// ✅ `as const` not strictly required thanks to `<const Caps>`, but
//    still recommended at call sites for IDE-hover clarity. This call
//    omits it to lock in the inference behavior.
defineProvider({
  name: 'ok-no-as-const',
  capabilities: ['reasoningEffortMap'],
  chat: mockChat,
  mapReasoningEffort: (effort) => ({ effort }),
});

// ❌ Unknown capability — rejected by `keyof CapabilityRequirements`.
defineProvider({
  name: 'bad-capability',
  // @ts-expect-error - "nonexistent" is not a valid ProviderCapability
  capabilities: ['nonexistent'] as const,
  chat: mockChat,
});
