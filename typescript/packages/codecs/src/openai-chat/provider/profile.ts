import type { ProviderProfile } from '@tokedex/core/ir';
import { REASONING_EFFORTS } from '@tokedex/core';
import { foreignAnthropicBetaDegradation } from '../../shared/foreign-anthropic-beta.js';
import { foreignCacheBreakpointDegradation } from '../../shared/foreign-cache-breakpoint.js';
import { documentCitationsDegradation } from '../../shared/anthropic-document.js';
import { messageNameDegradation } from '../../shared/message-name.js';
import { unknownFieldDegradation } from '../../shared/unknown-fields.js';
import { conversationDetailDegradation } from '../../shared/conversation-details.js';
import { NON_LEADING_INSTRUCTION } from './instructions.js';

export const MESSAGE_NAME_OMITTED = ['provider.degradation.openai.message_name_omitted', 'This Chat Completions host'] as const;

export const OPENAI_CHAT_PROFILE: ProviderProfile = {
  id: 'openai-chat-default', provider: 'openai-compatible', dialect: 'openai.chat_completions',
  capabilities: { text: 'native', multimodal: 'native', reasoning: 'lossless_transform', function_tools: 'native', structured_output: 'native', streaming: 'native' },
  usage: { inputTokens: 'cache_inclusive', outputTokens: 'infer_from_total', streaming: 'cumulative' },
  reasoningEffort: { named: [...REASONING_EFFORTS] },
  functionInputSchema: { presence: 'optional', nullability: 'non_null', topLevel: 'general_json_schema' },
  degradations: [
    foreignAnthropicBetaDegradation('provider.degradation.openai.public_beta_omitted', 'OpenAI Chat Completions'),
    foreignCacheBreakpointDegradation('provider.degradation.openai.cache_control_omitted', 'OpenAI Chat Completions'),
    messageNameDegradation(...MESSAGE_NAME_OMITTED),
    unknownFieldDegradation('provider.degradation.openai.unknown_field_omitted', 'Chat Completions'),
    conversationDetailDegradation('provider.degradation.openai.conversation_detail_omitted', 'Chat Completions'),
    {
      code: 'provider.degradation.openai.request_metadata_omitted',
      when: { all: ['request.metadata'] },
      path: '$.metadata',
      feature: 'request metadata',
      action: 'omit',
      semantic: 'advisory',
      source: 'request.metadata',
      target: 'provider_default',
      reason: 'OpenAI Chat Completions has no request-metadata carrier, so the label is dropped rather than forwarded.',
    },
    {
      code: 'provider.degradation.openai.prompt_cache_hint_omitted',
      when: { all: ['prompt_cache.transport_hint'] },
      path: '$.promptCache',
      feature: 'prompt cache transport hint',
      action: 'omit',
      semantic: 'advisory',
      source: 'prompt_cache.transport_hint',
      target: 'provider_default',
      reason: 'This host takes no prompt-cache hint in the Chat Completions body, so the hint is dropped and the host caches by its own default.',
    },
    {
      code: 'provider.degradation.openai.context_management_noop',
      when: { all: ['request.context_management'] },
      path: '$.contextManagement',
      feature: 'context management edits',
      action: 'omit',
      semantic: 'operational',
      source: 'request.context_management',
      target: 'provider_default',
      reason: 'Cross-dialect history carries no Anthropic thinking blocks, so a clear-thinking edit has nothing to clear.',
    },
    {
      code: 'provider.degradation.openai.reasoning_control_omitted',
      when: { all: ['reasoning.cross_dialect_adaptive'] },
      path: '$.reasoning.mode',
      feature: 'adaptive reasoning mode',
      action: 'provider_default',
      semantic: 'advisory',
      source: 'reasoning.cross_dialect_adaptive',
      target: 'provider_default',
      reason: 'OpenAI Chat has no carrier for an Anthropic reasoning mode, so the request buys the endpoint default.',
    },
    {
      code: 'provider.degradation.openai.reasoning_display_noop',
      when: { all: ['reasoning.display_omitted'] },
      path: '$.reasoning.display',
      feature: 'omitted reasoning display policy',
      action: 'approximate',
      semantic: 'advisory',
      source: 'reasoning.display_omitted',
      target: 'openai.thoughts_excluded',
      reason: 'OpenAI Chat returns no reasoning content on this route, so withholding it is already what the caller asked for.',
    },
    {
      code: 'provider.degradation.openai.reasoning_display_omitted',
      when: { all: ['reasoning.display'] },
      path: '$.reasoning.display',
      feature: 'reasoning display policy',
      action: 'omit',
      semantic: 'advisory',
      source: 'reasoning.display',
      target: 'provider_default',
      reason: 'OpenAI Chat has no reasoning display carrier, so a presentation policy it cannot already satisfy is dropped rather than forwarded.',
    },
    documentCitationsDegradation('provider.degradation.openai.document_citations_omitted', 'Chat Completions'),
    {
      code: 'provider.degradation.openai.non_leading_instruction_hoisted',
      when: { all: ['responses.non_leading_instruction'] },
      path: '$.input',
      feature: NON_LEADING_INSTRUCTION,
      action: 'approximate',
      semantic: 'operational',
      source: 'responses.non_leading_instruction',
      target: 'openai.user_turn',
      reason: 'A host whose chat template takes system messages only at the start gets a later instruction as text in the adjacent user turn.',
    },
  ],
};
