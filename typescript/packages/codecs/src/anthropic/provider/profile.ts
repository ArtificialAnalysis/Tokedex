import type { ProviderConstraint, CanonicalResponseRequest, ProviderProfile } from '@tokedex/core/ir';
import { REASONING_EFFORTS } from '@tokedex/core';
import { imageDetailDegradation } from '../../shared/image-detail.js';
import { messageNameDegradation } from '../../shared/message-name.js';
import { unknownFieldDegradation } from '../../shared/unknown-fields.js';
import { conversationDetailDegradation } from '../../shared/conversation-details.js';
import { ADAPTIVE_MANUAL_BUDGET_DEGRADATION, OUTPUT_EFFORT_OMITTED_DEGRADATION, THINKING_BUDGET_OMITTED_DEGRADATION } from './thinking.js';

export const MESSAGE_NAME_OMITTED = ['provider.degradation.anthropic.message_name_omitted', 'Anthropic Messages'] as const;

export const IMAGE_DETAIL_OMITTED = [
  'provider.degradation.anthropic.image_detail_omitted', 'No image detail level is sent over the Messages API, so the provider chooses the resolution.',
] as const;

export const ANTHROPIC_MANUAL_THINKING_CONSTRAINTS = [
  {
    code: 'provider.constraint.anthropic.manual_thinking_forced_tool_choice',
    when: {
      all: ['reasoning.manual'],
      any: ['tool_choice.required', 'tool_choice.named'],
    },
    fidelity: 'unsupported',
    diagnostic: {
      path: '$.toolChoice',
      relatedPaths: ['$.reasoning'],
      feature: 'manual thinking with forced tool choice',
      reason: 'This Anthropic profile accepts manual thinking only with auto or none tool choice.',
    },
  },
  {
    code: 'provider.constraint.anthropic.manual_thinking_synthetic_forced_tool',
    when: {
      all: ['reasoning.manual', 'structured_output.synthetic_forced_tool'],
    },
    fidelity: 'unsupported',
    diagnostic: {
      path: '$.text.format',
      relatedPaths: ['$.reasoning'],
      feature: 'manual thinking with forced-tool structured output',
      reason: 'This Anthropic structured-output strategy forces a tool and is incompatible with manual thinking.',
    },
  },
] as const satisfies readonly ProviderConstraint[];

// Controls a model's reviewed wire takes but ignores. Each keeps the report
// code the Chat hosts use for the same loss, so one disclosure names it.
export const IGNORED_WIRE_CONTROLS = [
  {
    capability: 'parallelToolUse', signal: 'tools.parallel_false_ignored', code: 'provider.degradation.tools.parallel_false_unhonoured',
    path: '$.parallelToolCalls', feature: 'disabled parallel tool use',
    requested: (request: CanonicalResponseRequest) => request.parallelToolCalls === false && (request.tools?.length ?? 0) > 0,
  },
  {
    capability: 'stopSequences', signal: 'output.stop_sequences_ignored', code: 'provider.degradation.output.stop_sequences_unhonoured',
    path: '$.stop', feature: 'stop sequences',
    requested: (request: CanonicalResponseRequest) => typeof request.stop === 'string' ? request.stop.length > 0 : (request.stop?.length ?? 0) > 0,
  },
  {
    capability: 'thinkingBudget', signal: 'reasoning.thinking_budget_ignored', code: 'provider.degradation.reasoning.thinking_budget_unhonoured',
    path: '$.reasoning.budgetTokens', feature: 'a manual thinking budget',
    requested: (request: CanonicalResponseRequest) => request.reasoning?.budgetTokens != null,
  },
  {
    capability: 'reasoningEffort', signal: 'reasoning.effort_ignored', code: 'provider.degradation.reasoning.effort_unhonoured',
    path: '$.reasoning.effort', feature: 'a named reasoning effort',
    requested: (request: CanonicalResponseRequest) => [request.reasoning?.effort, request.providerOptions?.anthropic?.outputConfig?.['effort']]
      .some((effort) => effort != null && effort !== 'none'),
  },
] as const;

export const ANTHROPIC_MESSAGES_PROFILE: ProviderProfile = {
  id: 'anthropic:messages', provider: 'anthropic', dialect: 'anthropic.messages',
  capabilities: { ordered_blocks: 'native', reasoning: 'native', reasoning_effort: 'native', function_tools: 'native', structured_output: 'native', streaming: 'native', mcp: 'native' },
  usage: { inputTokens: 'cache_exclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  reasoningEffort: { named: [...REASONING_EFFORTS] },
  functionInputSchema: { presence: 'required', nullability: 'non_null', topLevel: 'object' },
  constraints: ANTHROPIC_MANUAL_THINKING_CONSTRAINTS,
  degradations: [
    // Rust appends the losses it finds outside the shared inventory, so this one is listed before them.
    imageDetailDegradation(...IMAGE_DETAIL_OMITTED),
    messageNameDegradation(...MESSAGE_NAME_OMITTED),
    unknownFieldDegradation('provider.degradation.anthropic.unknown_field_omitted', 'Anthropic Messages'),
    conversationDetailDegradation('provider.degradation.anthropic.conversation_detail_omitted', 'Anthropic Messages'),
    {
      code: 'provider.degradation.anthropic.prompt_cache_hint_omitted',
      when: { all: ['prompt_cache.transport_hint'] },
      path: '$.promptCache',
      feature: 'prompt cache transport hint',
      action: 'omit',
      semantic: 'advisory',
      source: 'prompt_cache.transport_hint',
      target: 'provider_default',
      reason: 'Anthropic has no exact carrier for the portable prompt-cache transport hint.',
    },
    {
      code: 'provider.degradation.anthropic.reasoning_encrypted_content_omitted',
      when: { all: ['responses.reasoning_encrypted_content'] },
      path: '$.include', feature: 'encrypted reasoning output request', action: 'omit', semantic: 'operational',
      source: 'responses.reasoning_encrypted_content', target: 'router_continuation_store',
      reason: 'Anthropic replay state is retained by the router instead of exposed as OpenAI encrypted reasoning.',
    },
    {
      code: 'provider.degradation.anthropic.reasoning_summary_omitted',
      when: { all: ['reasoning.summary.auto'] },
      path: '$.reasoning.summary', feature: 'automatic reasoning summary', action: 'omit', semantic: 'advisory',
      source: 'reasoning.summary.auto', target: 'provider_default',
      reason: 'Anthropic cannot produce the OpenAI Responses automatic summary contract for this portable request.',
    },
    {
      code: 'provider.degradation.anthropic.context_compaction_marker_omitted',
      when: { all: ['responses.context_compaction_marker'] },
      path: '$.input', feature: 'Codex context-compaction marker without encrypted state', action: 'omit', semantic: 'operational',
      source: 'responses.context_compaction_marker', target: 'provider_history_without_marker',
      reason: 'The marker has no provider state or model-visible content, so best-effort routing omits it.',
    },
    {
      code: 'provider.degradation.anthropic.non_leading_instruction_hoisted',
      when: { all: ['responses.non_leading_instruction'] },
      path: '$.input', feature: 'non-leading system or developer instruction', action: 'approximate', semantic: 'operational',
      source: 'responses.non_leading_instruction', target: 'anthropic.user_turn',
      reason: 'Anthropic has no mid-conversation instruction, so a later system or developer instruction is sent as text in the adjacent user turn, which keeps the system prefix cacheable.',
    },
    ...IGNORED_WIRE_CONTROLS.map((control) => ({
      code: control.code, when: { all: [control.signal] }, path: control.path, feature: control.feature,
      action: 'forward_unhonoured' as const, semantic: 'operational' as const, source: control.signal, target: 'unchanged',
      reason: 'The model takes this control on the wire but does not honour it, so it is sent unchanged without its guarantee.',
    })),
    {
      code: ADAPTIVE_MANUAL_BUDGET_DEGRADATION,
      when: { all: ['reasoning.adaptive_manual_budget'] },
      path: '$.reasoning.mode', feature: 'adaptive thinking on a manual-budget model', action: 'approximate', semantic: 'advisory',
      source: 'reasoning.adaptive_manual_budget', target: 'anthropic.thinking.enabled',
      reason: 'The model accepts only a manual thinking budget, so it gets the budget of the requested effort (high when none is named), capped below the output maximum, and no output effort it cannot carry.',
    },
    {
      code: OUTPUT_EFFORT_OMITTED_DEGRADATION,
      when: { all: ['reasoning.output_effort_omitted'] },
      path: '$.reasoning.mode', feature: 'output effort paired with a manual thinking budget', action: 'omit', semantic: 'advisory',
      source: 'reasoning.output_effort_omitted', target: 'provider_default',
      reason: 'The model has no output_config.effort, so it gets the caller\'s manual thinking budget at its default output effort.',
    },
    {
      code: THINKING_BUDGET_OMITTED_DEGRADATION,
      when: { all: ['reasoning.thinking_budget_omitted'] },
      path: '$.reasoning.mode', feature: 'a thinking budget beside an output effort', action: 'omit', semantic: 'advisory',
      source: 'reasoning.thinking_budget_omitted', target: 'anthropic.thinking.adaptive',
      reason: 'The host refuses a thinking budget beside an output effort, so it gets adaptive thinking at the caller\'s effort without the budget.',
    },
  ],
};
