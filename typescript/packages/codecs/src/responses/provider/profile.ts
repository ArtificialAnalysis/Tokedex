import type { ProviderProfile } from '@tokedex/core/ir';
import { REASONING_EFFORTS } from '@tokedex/core';
import { foreignAnthropicBetaDegradation } from '../../shared/foreign-anthropic-beta.js';
import { foreignCacheBreakpointDegradation } from '../../shared/foreign-cache-breakpoint.js';
import { documentCitationsDegradation } from '../../shared/anthropic-document.js';
import { messageNameDegradation } from '../../shared/message-name.js';
import { unknownFieldDegradation } from '../../shared/unknown-fields.js';
import { conversationDetailDegradation } from '../../shared/conversation-details.js';

export const RESPONSES_DOCUMENT_CONTEXT_INLINED = 'provider.openai.document_context_inlined';

export const RESPONSES_DOCUMENT_CITATIONS_OMITTED = 'provider.degradation.openai.document_citations_omitted';

export const RESPONSES_REPLAYED_CITATIONS_OMITTED = 'provider.openai.replayed_citations_omitted';

export const RESPONSES_DOCUMENT_ISSUE_CODES: ReadonlySet<string> = new Set([RESPONSES_DOCUMENT_CONTEXT_INLINED, RESPONSES_DOCUMENT_CITATIONS_OMITTED, RESPONSES_REPLAYED_CITATIONS_OMITTED]);

export const MESSAGE_NAME_OMITTED = ['provider.degradation.openai.message_name_omitted', 'OpenAI Responses'] as const;

export const OPENAI_RESPONSES_PROFILE: ProviderProfile = {
  id: 'openai-responses', provider: 'openai', dialect: 'openai.responses',
  capabilities: { ordered_items: 'native', reasoning: 'native', function_tools: 'native', hosted_tools: 'native', streaming: 'native', state: 'native' },
  usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  reasoningEffort: { named: [...REASONING_EFFORTS] },
  functionInputSchema: { presence: 'optional', nullability: 'nullable', topLevel: 'general_json_schema' },
  degradations: [foreignAnthropicBetaDegradation('provider.degradation.openai.public_beta_omitted', 'OpenAI Responses'), foreignCacheBreakpointDegradation('provider.degradation.openai.cache_control_omitted', 'OpenAI Responses'), messageNameDegradation(...MESSAGE_NAME_OMITTED), unknownFieldDegradation('provider.degradation.openai.unknown_field_omitted', 'The Responses API'), conversationDetailDegradation('provider.degradation.openai.conversation_detail_omitted', 'This host\'s Responses API'), {
    code: 'provider.degradation.openai.context_compaction_marker_omitted',
    when: { all: ['responses.context_compaction_marker'] },
    path: '$.input',
    feature: 'Codex context-compaction marker without encrypted state',
    action: 'omit',
    semantic: 'operational',
    source: 'responses.context_compaction_marker',
    target: 'provider_history_without_marker',
    reason: 'The marker has no provider state or model-visible content, so best-effort routing omits it.',
  }, {
    code: 'provider.degradation.openai.context_management_noop',
    when: { all: ['request.context_management'] },
    path: '$.contextManagement',
    feature: 'context management edits',
    action: 'omit',
    semantic: 'operational',
    source: 'request.context_management',
    target: 'provider_default',
    reason: 'Cross-dialect history carries no Anthropic thinking blocks, so a clear-thinking edit has nothing to clear.',
  }, {
    code: 'provider.degradation.openai.request_metadata_omitted',
    when: { all: ['request.metadata'] },
    path: '$.metadata',
    feature: 'request metadata',
    action: 'omit',
    semantic: 'advisory',
    source: 'request.metadata',
    target: 'provider_default',
    reason: 'This host refuses the metadata value, so the label is dropped rather than forwarded.',
  }, {
    code: 'provider.degradation.openai.reasoning_display_noop',
    when: { all: ['reasoning.display_omitted'] },
    path: '$.reasoning.display',
    feature: 'omitted reasoning display policy',
    action: 'approximate',
    semantic: 'advisory',
    source: 'reasoning.display_omitted',
    target: 'openai.thoughts_excluded',
    reason: 'OpenAI Responses returns no reasoning content on this route, so withholding it is already what the caller asked for.',
  }, {
    code: 'provider.degradation.openai.reasoning_display_omitted',
    when: { all: ['reasoning.display'] },
    path: '$.reasoning.display',
    feature: 'reasoning display policy',
    action: 'omit',
    semantic: 'advisory',
    source: 'reasoning.display',
    target: 'provider_default',
    reason: 'OpenAI Responses has no reasoning display carrier, so a presentation policy it cannot already satisfy is dropped rather than forwarded.',
  }, documentCitationsDegradation(RESPONSES_DOCUMENT_CITATIONS_OMITTED, 'The Responses API')],
};
