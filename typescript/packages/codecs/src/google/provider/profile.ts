import { REASONING_EFFORTS } from "@tokedex/core";
import type { ProviderProfile } from '@tokedex/core/ir';
import { imageDetailDegradation } from '../../shared/image-detail.js';
import { foreignAnthropicBetaDegradation } from '../../shared/foreign-anthropic-beta.js';
import { foreignCacheBreakpointDegradation } from '../../shared/foreign-cache-breakpoint.js';
import { documentCitationsDegradation } from '../../shared/anthropic-document.js';
import { messageNameDegradation } from '../../shared/message-name.js';
import { unknownFieldDegradation } from '../../shared/unknown-fields.js';
import { conversationDetailDegradation } from '../../shared/conversation-details.js';
import { strictToolDegradation } from '../../shared/strict-schema.js';

// Gemini has media resolution levels of its own, not reviewed as a match for these.
export const IMAGE_DETAIL_OMITTED = [
  "provider.degradation.google.image_detail_omitted",
  "No image detail level is sent to Gemini, so the provider chooses the resolution.",
] as const;

export const MESSAGE_NAME_OMITTED = ["provider.degradation.google.message_name_omitted", "Gemini"] as const;

export const STRICT_TOOLS_OMITTED = [
  "provider.degradation.google.strict_tool_schema_omitted",
  "Gemini does not promise that a tool call matches its schema, so check the arguments before use.",
] as const;

export const GEMINI_PROFILE: ProviderProfile = {
  id: "google:ai-studio:gemini",
  provider: "google",
  dialect: "google.gemini",
  capabilities: {
    ordered_parts: "native",
    multimodal: "native",
    reasoning: "native",
    reasoning_effort: "native",
    function_tools: "native",
    structured_output: "native",
    candidate_coordinates: "native",
    streaming: "native",
  },
  usage: {
    inputTokens: "cache_inclusive",
    outputTokens: "reasoning_exclusive",
    streaming: "cumulative",
  },
  reasoningEffort: { named: REASONING_EFFORTS.filter((effort) => effort !== "max") },
  functionInputSchema: {
    presence: "optional",
    nullability: "non_null",
    topLevel: "general_json_schema",
  },
  degradations: [
    // Rust appends the losses it finds outside the shared inventory, so this one is listed before them.
    imageDetailDegradation(...IMAGE_DETAIL_OMITTED),
    messageNameDegradation(...MESSAGE_NAME_OMITTED),
    unknownFieldDegradation('provider.degradation.google.unknown_field_omitted', 'Gemini'),
    conversationDetailDegradation('provider.degradation.google.conversation_detail_omitted', 'Gemini'),
    strictToolDegradation(...STRICT_TOOLS_OMITTED),
    foreignAnthropicBetaDegradation(
      "provider.degradation.google.public_beta_omitted",
      "Gemini GenerateContent",
    ),
    foreignCacheBreakpointDegradation(
      "provider.degradation.google.cache_control_omitted",
      "Gemini GenerateContent",
    ),
    {
      code: "provider.degradation.google.prompt_cache_hint_omitted",
      when: { all: ["prompt_cache.transport_hint"] },
      path: "$.promptCache",
      feature: "prompt cache transport hint",
      action: "omit",
      semantic: "advisory",
      source: "prompt_cache.transport_hint",
      target: "provider_default",
      reason:
        "Gemini has no exact carrier for the portable prompt-cache transport hint.",
    },
    {
      code: "provider.degradation.google.reasoning_encrypted_content_omitted",
      when: { all: ["responses.reasoning_encrypted_content"] },
      path: "$.include",
      feature: "encrypted reasoning output request",
      action: "omit",
      semantic: "operational",
      source: "responses.reasoning_encrypted_content",
      target: "router_continuation_store",
      reason:
        "Gemini replay state is retained by the router instead of exposed as OpenAI encrypted reasoning.",
    },
    {
      code: "provider.degradation.google.reasoning_summary_omitted",
      when: { all: ["reasoning.summary.auto"] },
      path: "$.reasoning.summary",
      feature: "automatic reasoning summary",
      action: "omit",
      semantic: "advisory",
      source: "reasoning.summary.auto",
      target: "provider_default",
      reason:
        "Gemini cannot produce the OpenAI Responses automatic summary contract for this portable request.",
    },
    {
      code: "provider.degradation.google.parallel_tool_calls_serialized",
      when: { all: ["tool_calls.parallel_disabled"] },
      path: "$.parallelToolCalls",
      feature: "parallel tool control",
      action: "serialize",
      semantic: "operational",
      source: "tool_calls.parallel_disabled",
      target: "single_function_instruction",
      reason:
        "Gemini has no native parallel-tool switch, so the request is constrained to one function per turn.",
    },
    {
      code: "provider.degradation.google.context_compaction_marker_omitted",
      when: { all: ["responses.context_compaction_marker"] },
      path: "$.input",
      feature: "Codex context-compaction marker without encrypted state",
      action: "omit",
      semantic: "operational",
      source: "responses.context_compaction_marker",
      target: "provider_history_without_marker",
      reason:
        "The marker has no provider state or model-visible content, so best-effort routing omits it.",
    },
    {
      code: "provider.degradation.google.request_metadata_omitted",
      when: { all: ["request.metadata"] },
      path: "$.metadata",
      feature: "request metadata",
      action: "omit",
      semantic: "advisory",
      source: "request.metadata",
      target: "provider_default",
      reason:
        "Gemini GenerateContent has no request-metadata carrier, so the label is dropped rather than forwarded.",
    },
    {
      code: "provider.degradation.google.context_management_noop",
      when: { all: ["request.context_management"] },
      path: "$.contextManagement",
      feature: "context management edits",
      action: "omit",
      semantic: "operational",
      source: "request.context_management",
      target: "provider_default",
      reason:
        "Cross-dialect history carries no Anthropic thinking blocks, so a clear-thinking edit has nothing to clear.",
    },
    {
      code: "provider.degradation.google.reasoning_control_omitted",
      when: { all: ["reasoning.cross_dialect_adaptive"] },
      path: "$.reasoning.mode",
      feature: "adaptive reasoning mode",
      action: "provider_default",
      semantic: "advisory",
      source: "reasoning.cross_dialect_adaptive",
      target: "provider_default",
      reason:
        "Gemini has no carrier for an Anthropic reasoning mode, so the request buys the endpoint default.",
    },
    {
      code: "provider.degradation.google.foreign_reasoning_state_dropped",
      when: { all: ["responses.foreign_reasoning_replay"] },
      path: "$.input",
      feature: "echoed Anthropic signed reasoning item",
      action: "omit",
      semantic: "operational",
      source: "responses.foreign_reasoning_replay",
      target: "provider_history_without_reasoning",
      reason:
        "The block carries another provider's signature and no Gemini-readable state, so best-effort routing omits it.",
    },
    {
      code: "provider.degradation.google.thought_signature_substituted",
      when: { all: ["responses.unsigned_replayed_call"] },
      path: "$.input",
      feature: "replayed function call without its thought signature",
      action: "approximate",
      semantic: "operational",
      source: "responses.unsigned_replayed_call",
      target: "google.skip_thought_signature_validator",
      reason:
        "Gemini admits a replayed call without its thought signature only behind its documented validator placeholder. The router has none to send: a custom tool call's signature is dropped when the call is decoded, and a function call's is no longer held once the conversation before it changed.",
    },
    {
      code: "provider.degradation.google.reasoning_display_noop",
      when: { all: ["reasoning.display_omitted"] },
      path: "$.reasoning.display",
      feature: "omitted reasoning display policy",
      action: "approximate",
      semantic: "advisory",
      source: "reasoning.display_omitted",
      target: "google.thoughts_excluded",
      reason:
        "A cross-dialect projection has no carrier for a Gemini thought part, so withholding thinking content is already what the caller asked for.",
    },
    {
      code: "provider.degradation.google.reasoning_display_omitted",
      when: { all: ["reasoning.display"] },
      path: "$.reasoning.display",
      feature: "reasoning display policy",
      action: "omit",
      semantic: "advisory",
      source: "reasoning.display",
      target: "provider_default",
      reason:
        "Gemini has no reasoning display carrier, so a presentation policy it cannot already satisfy is dropped rather than forwarded.",
    },
    {
      code: "provider.degradation.google.non_leading_instruction_hoisted",
      when: { all: ["responses.non_leading_instruction"] },
      path: "$.input",
      feature: "non-leading system or developer instruction",
      action: "approximate",
      semantic: "operational",
      source: "responses.non_leading_instruction",
      target: "google.systemInstruction",
      reason:
        "Gemini requires all system and developer instructions to be hoisted ahead of conversation history.",
    },
    documentCitationsDegradation(
      "provider.degradation.google.document_citations_omitted",
      "Gemini",
    ),
  ],
};
