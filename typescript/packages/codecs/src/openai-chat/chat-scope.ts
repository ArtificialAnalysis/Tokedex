import type {
  CanonicalResponseRequest,
  FidelityIssue,
  FidelityPolicy,
  InputContentPart,
  InputItem,
  JsonObject,
  ProviderOptions,
  ProviderProfile,
  ReasoningConfig,
  ToolDefinition,
} from "@tokedex/core/ir";
import { isAnthropicCitation } from "../shared/anthropic-document.js";
import { withoutBreakpointParts } from "../shared/foreign-cache-breakpoint.js";

// A provider-neutral request is often written for several routes. What it
// addresses to another provider or dialect is routing, not a loss for this
// one, so it is dropped before admission, under any fidelity policy, and the
// drop is reported. What it addresses to this target and the target cannot
// carry is left for admission to refuse.

/** Reported for every part of a request dropped as addressed to another target. */
export const ADDRESSED_ELSEWHERE = "request.addressed_elsewhere";
/** Reported for a request reshaped the way the provider's legacy translator did. */
export const LEGACY_CHAT_SHAPE = "request.legacy_chat_shape";

export interface ScopedRequest {
  readonly request: CanonicalResponseRequest;
  readonly issues: readonly FidelityIssue[];
}

type Family = "openai" | "google" | "anthropic" | "other";

function familyOf(profile: ProviderProfile): Family {
  if (profile.dialect.startsWith("openai.")) return "openai";
  if (profile.dialect === "google.gemini") return "google";
  if (profile.dialect === "anthropic.messages") return "anthropic";
  return "other";
}

function dropped(path: string, feature: string, reason: string, code = ADDRESSED_ELSEWHERE): FidelityIssue {
  return { code, path, feature, fidelity: "native", reason };
}

// A target reads its own typed slot and its own residual namespaces; an
// OpenAI-compatible host also reads `openai`, the namespace its encoder owns.
function scopedProviderOptions(options: ProviderOptions, family: Family, profile: ProviderProfile, issues: FidelityIssue[]): ProviderOptions | undefined {
  const typed = { openai: options.openai, anthropic: options.anthropic, google: options.google };
  const own = family === "openai" ? new Set(["openai", profile.provider]) : new Set([family]);
  const kept: Record<string, unknown> = {};
  for (const [slot, value] of Object.entries(typed)) {
    if (value === undefined) continue;
    if (own.has(slot)) kept[slot] = value;
    else issues.push(dropped(`$.providerOptions.${slot}`, `${slot} options`, `addressed to ${slot}, not ${profile.provider}`));
  }
  const other: Record<string, JsonObject> = {};
  for (const [namespace, value] of Object.entries(options.other ?? {})) {
    if (own.has(namespace)) other[namespace] = value;
    else issues.push(dropped(`$.providerOptions.${namespace}`, `${namespace} options`, `addressed to ${namespace}, not ${profile.provider}`));
  }
  if (Object.keys(other).length > 0) kept["other"] = other;
  if (options.extensions !== undefined) kept["extensions"] = options.extensions;
  return Object.keys(kept).length > 0 ? kept as ProviderOptions : undefined;
}

function withoutBreakpoint<T extends object>(value: T): T {
  if (!("promptCacheBreakpoint" in value)) return value;
  const { promptCacheBreakpoint: _breakpoint, ...rest } = value as T & { promptCacheBreakpoint?: unknown };
  return rest as T;
}

function partsWithoutBreakpoints<T>(parts: T): T {
  return (Array.isArray(parts) ? parts.map((part) => typeof part === "object" && part !== null ? withoutBreakpoint(part) : part) : parts) as T;
}

function itemWithoutBreakpoints(item: InputItem): InputItem {
  if (item.type === "message") {
    const content = typeof item.content === "string" ? item.content
      : withoutBreakpointParts(item.content as readonly InputContentPart[]);
    return { ...item, content: partsWithoutBreakpoints(content) } as InputItem;
  }
  if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
    return { ...withoutBreakpoint(item), output: partsWithoutBreakpoints(item.output) } as InputItem;
  }
  return item;
}

function carriesReplayState(item: Extract<InputItem, { type: "reasoning" }>): boolean {
  return item.encryptedContent != null || item.providerState !== undefined || item.content.some((part) => part.providerState !== undefined);
}

function carriesBreakpoint(value: unknown): boolean {
  return JSON.stringify(value)?.includes('"promptCacheBreakpoint"') === true;
}

// Each family's own reasoning controls; the rest belong to another dialect.
// The legacy Chat translators ignored them, except `display`, which they refused.
const OWN_REASONING: Record<Family, readonly string[]> = {
  openai: ["effort", "summary", "context"],
  google: ["effort", "budgetTokens", "includeThoughts"],
  anthropic: ["mode", "effort", "budgetTokens", "display"],
  other: ["mode", "effort", "summary", "context", "budgetTokens", "display", "includeThoughts"],
};

function scopedReasoning(reasoning: ReasoningConfig, family: Family, profile: ProviderProfile, model: string, issues: FidelityIssue[]): ReasoningConfig | undefined {
  const kept: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(reasoning)) {
    if (field === "extensions") {
      const own = Object.entries(value as Record<string, unknown>).filter(([dialect]) => dialect === profile.dialect);
      if (own.length < Object.keys(value as object).length) issues.push(dropped("$.reasoning.extensions", "another dialect's reasoning fields", `addressed to another dialect, not ${profile.dialect}`));
      if (own.length > 0) kept[field] = Object.fromEntries(own);
      continue;
    }
    if (value == null || OWN_REASONING[family].includes(field)) kept[field] = value;
    else issues.push(dropped(`$.reasoning.${field}`, `reasoning ${field}`, `a reasoning control ${profile.provider} has no field for`));
  }
  if (family === "google") {
    // Gemini's translator let a token budget win over an effort, and sent no
    // thinking config for `none`: no reviewed Gemini model can switch thinking off.
    if (kept["budgetTokens"] != null && kept["effort"] != null) {
      delete kept["effort"];
      issues.push(dropped("$.reasoning.effort", "reasoning effort beside a token budget", "the token budget decides Gemini's thinking", LEGACY_CHAT_SHAPE));
    } else if (kept["effort"] === "none") {
      delete kept["effort"];
      issues.push(dropped("$.reasoning.effort", "reasoning effort none", `${model} cannot switch thinking off, so it keeps its default`, LEGACY_CHAT_SHAPE));
    }
  }
  return Object.keys(kept).length > 0 ? kept as ReasoningConfig : undefined;
}

// Gemini takes every instruction in one leading systemInstruction; its
// translator moved a later system message there.
function hoistedInstructions(input: readonly InputItem[], issues: FidelityIssue[]): readonly InputItem[] {
  const isInstruction = (item: InputItem) => item.type === "message" && (item.role === "system" || item.role === "developer");
  const firstConversation = input.findIndex((item) => !isInstruction(item));
  if (firstConversation === -1 || !input.slice(firstConversation).some(isInstruction)) return input;
  issues.push(dropped("$.input", "system message after the conversation began", "hoisted into Gemini's leading system instruction", LEGACY_CHAT_SHAPE));
  return [...input.filter(isInstruction), ...input.filter((item) => !isInstruction(item))];
}

// What the translators kept of a replayed answer: its text and Anthropic's
// citations. Annotations and logprobs from another API describe the answer;
// they are not history a target takes back.
function replayedTextOnly(input: readonly InputItem[], issues: FidelityIssue[]): readonly InputItem[] {
  let changed = false;
  const kept = input.map((item) => {
    if (item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) return item;
    const content = item.content.map((part) => {
      if (part.type !== "output_text") return part;
      const annotations = part.annotations.filter(isAnthropicCitation);
      if (annotations.length === part.annotations.length && part.logprobs === undefined) return part;
      changed = true;
      const { logprobs: _logprobs, ...rest } = part;
      return { ...rest, annotations };
    });
    return changed ? { ...item, content } as InputItem : item;
  });
  if (!changed) return input;
  issues.push(dropped("$.input", "replayed annotations and logprobs", "only a replayed answer's text and Anthropic citations are sent back", LEGACY_CHAT_SHAPE));
  return kept;
}

function hasFunctionTools(request: CanonicalResponseRequest): boolean {
  return request.tools?.some((tool) => tool.type === "function" || tool.type === "custom") === true;
}

/**
 * Drop what a request addresses to anyone but `profile`'s provider and
 * dialect: other providers' options (an OpenAI prompt-cache hint included),
 * prompt-cache breakpoints on a target without them, and other dialects'
 * reasoning controls. Also reshape the request the way the target's legacy
 * Chat translator did, except where `best_effort` admission has a reported
 * degradation that keeps more of what the caller asked for.
 */
export function scopeChatRequest(request: CanonicalResponseRequest, profile: ProviderProfile, policy: FidelityPolicy = "strict"): ScopedRequest {
  const family = familyOf(profile);
  if (family === "other") return { request, issues: [] };
  const issues: FidelityIssue[] = [];
  let scoped: Record<string, unknown> = { ...request };
  if (request.providerOptions != null) {
    const options = scopedProviderOptions(request.providerOptions, family, profile, issues);
    if (options === undefined) delete scoped["providerOptions"];
    else scoped["providerOptions"] = options;
  }
  // The Chat request's prompt-cache hint is OpenAI's `prompt_cache_*`.
  if (request.promptCache != null && family !== "openai") {
    delete scoped["promptCache"];
    issues.push(dropped("$.promptCache", "OpenAI prompt-cache hint", `addressed to openai, not ${profile.provider}`));
  }
  if (family !== "anthropic" && (carriesBreakpoint(request.input) || carriesBreakpoint(request.instructions) || carriesBreakpoint(request.tools))) {
    issues.push(dropped("$.promptCacheBreakpoint", "prompt-cache breakpoint", `${profile.provider} has no caller-placed cache breakpoints`));
    if (Array.isArray(request.input)) scoped["input"] = request.input.map(itemWithoutBreakpoints);
    if (Array.isArray(request.instructions)) scoped["instructions"] = request.instructions.map(itemWithoutBreakpoints);
    if (request.tools != null) scoped["tools"] = request.tools.map((tool: ToolDefinition) => withoutBreakpoint(tool));
  }
  if (request.reasoning != null) {
    const reasoning = scopedReasoning(request.reasoning, family, profile, request.model, issues);
    if (reasoning === undefined) delete scoped["reasoning"];
    else scoped["reasoning"] = reasoning;
  }
  if (family === "google") {
    // best_effort serializes the calls instead, which keeps the intent.
    if (request.parallelToolCalls != null && (policy === "strict" || !hasFunctionTools(request) || request.parallelToolCalls)) {
      delete scoped["parallelToolCalls"];
      issues.push(dropped("$.parallelToolCalls", "parallel tool calls", "Gemini has no field for it", LEGACY_CHAT_SHAPE));
    }
    if (request.toolChoice != null && !hasFunctionTools(request)) {
      delete scoped["toolChoice"];
      issues.push(dropped("$.toolChoice", "tool choice without tools", "Gemini takes no tool config without function declarations", LEGACY_CHAT_SHAPE));
    }
    if (Array.isArray(scoped["input"])) scoped["input"] = hoistedInstructions(scoped["input"] as readonly InputItem[], issues);
  }
  if ((family === "google" || family === "openai") && Array.isArray(scoped["input"])) {
    scoped["input"] = replayedTextOnly(scoped["input"] as readonly InputItem[], issues);
  }
  // Reasoning was never sent back to a host that declares none, or through a
  // client that declares no capabilities and lets the host decide the rest.
  // Signed or encrypted reasoning stays, so admission refuses it as it would
  // anywhere else: dropping replay state is never a fidelity-preserving reshape.
  if (profile.dialect === "openai.chat_completions" && (profile.capabilities["reasoning"] === "unsupported" || profile.capabilities["reasoning_replay"] === "unsupported") && Array.isArray(scoped["input"])) {
    const input = scoped["input"] as readonly InputItem[];
    const kept = input.filter((item) => item.type !== "reasoning" || carriesReplayState(item));
    if (kept.length < input.length) {
      issues.push(dropped("$.input", "replayed reasoning", `replayed reasoning is not sent back to ${profile.provider}`, LEGACY_CHAT_SHAPE));
      scoped["input"] = kept;
    }
  }
  if (issues.length === 0) return { request, issues };
  scoped = Object.fromEntries(Object.entries(scoped).filter(([, value]) => value !== undefined));
  return { request: scoped as unknown as CanonicalResponseRequest, issues };
}
