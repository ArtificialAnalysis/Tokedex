import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { CanonicalResponseRequest, ReasoningItem } from "@tokedex/core/ir";
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { LEGACY_CHAT_SHAPE, scopeChatRequest } from "./chat-scope.js";
import { OPENAI_CHAT_PROFILE } from './provider/profile.js';

const breakpoint = { type: "prompt_cache_breakpoint" } as const;
const multiRoute: CanonicalResponseRequest = {
  model: "m",
  input: [
    { type: "message", role: "system", content: [{ type: "input_text", text: "Be brief.", promptCacheBreakpoint: breakpoint }] },
    { type: "message", role: "user", content: "Hi" },
  ],
  tools: [{ type: "function", name: "lookup", parameters: { type: "object" }, promptCacheBreakpoint: breakpoint }],
  providerOptions: { openai: { safetyIdentifier: "u" }, google: { cachedContent: "c" }, anthropic: { betas: ["b"] }, other: { synthetic: { provider: {} }, google: { labels: {} } } },
  reasoning: { effort: "low", budgetTokens: 1024, display: "summarized", extensions: { "anthropic.messages": { x: 1 }, "google.gemini": { y: 2 } } },
};

describe("scopeChatRequest", () => {

  it("keeps Gemini's own options and reshapes reasoning the way its translator did", () => {
    const { request, issues } = scopeChatRequest({ ...multiRoute, parallelToolCalls: false }, GEMINI_PROFILE);
    assert.deepEqual(request.providerOptions, { google: { cachedContent: "c" }, other: { google: { labels: {} } } });
    assert.deepEqual(request.reasoning, { budgetTokens: 1024, extensions: { "google.gemini": { y: 2 } } });
    assert.equal(request.parallelToolCalls, undefined);
    assert.ok(issues.some((issue) => issue.code === LEGACY_CHAT_SHAPE && issue.path === "$.reasoning.effort"));
  });

  it("leaves Anthropic its breakpoints and its own reasoning", () => {
    const { request } = scopeChatRequest(multiRoute, ANTHROPIC_MESSAGES_PROFILE);
    assert.match(JSON.stringify(request.input), /promptCacheBreakpoint/u);
    assert.deepEqual(request.reasoning, { effort: "low", budgetTokens: 1024, display: "summarized", extensions: { "anthropic.messages": { x: 1 } } });
    assert.deepEqual(request.providerOptions, { anthropic: { betas: ["b"] } });
  });

  it("drops replayed reasoning only for a host that declares none", () => {
    const replayed: CanonicalResponseRequest = { model: "m", input: [
      { type: "message", role: "user", content: "Hi" },
      { type: "reasoning", id: "r", assistantMessageId: "a", content: [{ type: "reasoning_text", text: "hm" }], summary: [] },
    ] };
    const declaresNone = { ...OPENAI_CHAT_PROFILE, capabilities: { ...OPENAI_CHAT_PROFILE.capabilities, reasoning: "unsupported" as const } };
    assert.equal((scopeChatRequest(replayed, declaresNone).request.input as readonly unknown[]).length, 1);
    assert.equal(scopeChatRequest(replayed, { ...declaresNone, capabilities: { ...declaresNone.capabilities, reasoning: "lossless_transform" as const } }).request, replayed);
  });

  it("keeps signed or encrypted reasoning for admission to refuse, on a host that declares none", () => {
    const declaresNone = { ...OPENAI_CHAT_PROFILE, capabilities: { ...OPENAI_CHAT_PROFILE.capabilities, reasoning: "unsupported" as const } };
    const signed: readonly ReasoningItem[] = [
      { type: "reasoning", id: "r", assistantMessageId: "a", content: [{ type: "reasoning_text", text: "hm" }], summary: [], providerState: [{ type: "anthropic.thinking", signature: "sig" }] },
      { type: "reasoning", id: "r", assistantMessageId: "a", content: [], summary: [], encryptedContent: "opaque" },
    ];
    for (const item of signed) {
      const replayed: CanonicalResponseRequest = { model: "m", input: [{ type: "message", role: "user", content: "Hi" }, item] };
      assert.equal(scopeChatRequest(replayed, declaresNone, "best_effort").request, replayed);
    }
  });

});
