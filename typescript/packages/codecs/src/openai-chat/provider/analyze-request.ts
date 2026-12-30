import {
  type CanonicalResponseRequest,
  FidelityError,
  type FidelityIssue,
  type ProviderProfile,
  type FidelityPolicy,
  type ProviderRequestAnalysis,
  type ProviderRequestFeature,
  mergeFidelityReports,
  fidelityReport,
  analyzeFunctionInputSchemas,
  analyzeReasoningEffort,
  evaluateProviderConstraints,
  applyProviderDegradations,
} from '@tokedex/core/ir';
import { type OpenAiChatHostConventions, closedSchemaReason } from './host-conventions.js';
import { openAiChatPassthroughBags, overriddenStreamIssues, passthroughPath } from '../../shared/passthrough.js';
import { asksFor, unsentFieldIssues } from '../../shared/request-fields.js';
import { MESSAGE_NAME_OMITTED, OPENAI_CHAT_PROFILE } from './profile.js';
import { encryptedReasoningRequested, isChatReasoningEcho } from './reasoning-replay.js';
import { promptCacheKeyCarried, promptCacheBodyCarried } from './prompt-cache-key.js';
import { chatPlaces, encodeMessages, omitsMessageName } from './messages.js';
import { analyzedConversation } from '../../shared/conversation-details.js';
import { originalImageDetailIssues } from '../../shared/image-detail.js';
import { omittedMessageNames } from '../../shared/message-name.js';
import { unsupportedPdfDetailIssues } from '../../shared/file-detail.js';
import { omittedFileNameIssues, isImageFile } from '../../shared/file-name.js';
import { fileMedium, requestItems, itemContentParts } from './content-parts.js';
import { foreignFileReferenceIssues } from '../../shared/file-reference.js';
import { chatReshapingIssues } from './tool-results.js';
import { documentContextIssues, documentCitationIssues, replayedCitationIssues, documentCitationFeatures } from '../../shared/anthropic-document.js';
import { namedChoiceAsRequired, encodeTool, openAiChatCustomToolNames } from './tools.js';
import { duplicateToolNames } from '../../shared/tool-names.js';
import { isHostedName } from '../web-search.js';
import {
  hasOtherAnthropicOptions,
  hasForeignAnthropicBetas,
  foreignAnthropicBetaIssue,
  foreignAnthropicBetaFeature,
} from '../../shared/foreign-anthropic-beta.js';
import { hasForeignCacheBreakpoints, foreignCacheBreakpointIssue, foreignCacheBreakpointFeature } from '../../shared/foreign-cache-breakpoint.js';
import { hasNonLeadingInstruction } from '../../shared/instruction-order.js';
import { NON_LEADING_INSTRUCTION } from './instructions.js';
import { omittedItemStatusIssues } from '../../shared/item-status.js';
import { rawChatIssues, unknownFieldIssues, unreadExtensionIssues } from '../../shared/unknown-fields.js';

export function encodeTextFormat(format: NonNullable<NonNullable<CanonicalResponseRequest['text']>['format']>): unknown {
  if (format.type === 'text' || format.type === 'json_object') return { type: format.type };
  if (format.type === 'json_schema') return { type: 'json_schema', json_schema: { name: format.name, ...(format.description !== undefined ? { description: format.description } : {}), schema: format.schema, ...(format.strict !== undefined ? { strict: format.strict } : {}) } };
  throw new FidelityError([{ path: '$.text.format', feature: format.type, fidelity: 'unsupported' }]);
}

export const CHAT_REFUSED_CONTROLS: readonly (keyof CanonicalResponseRequest)[] = [
  'background', 'conversation', 'contextManagement', 'previousResponseId', 'prompt', 'store', 'truncation',
  'maxToolCalls', 'include', 'metadata', 'serviceTier', 'promptCache', 'audio', 'modalities', 'bestOf', 'echo', 'suffix',
  'topK',
];

/** The controls Chat Completions has beside those every API takes. */
export const CHAT_CONTROLS: readonly (keyof CanonicalResponseRequest)[] = ['frequencyPenalty', 'presencePenalty', 'seed', 'logitBias', 'user'];

function openAiRequestOptionIssues(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): FidelityIssue[] {
  const options = request.providerOptions?.openai;
  if (options === undefined) return [];
  if (conventions.openAiRequestOptions !== true) return [{ path: '$.providerOptions.openai', feature: 'OpenAI-specific options on Chat-compatible target', fidelity: 'unsupported' }];
  return Object.entries(options).flatMap(([member, value]) => member === 'prediction' || member === 'safetyIdentifier' || value == null ? []
    : [{ path: `$.providerOptions.openai.${member}`, feature: `OpenAI ${member} on Chat Completions`, fidelity: 'unsupported' as const }]);
}

export function openAiRequestOptionsBody(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): Record<string, unknown> {
  const cache = request.promptCache;
  if (conventions.openAiRequestOptions !== true) {
    return conventions.promptCacheKeyBody === true && cache?.key != null ? { prompt_cache_key: cache.key } : {};
  }
  const options = request.providerOptions?.openai;
  return {
    ...(cache?.key != null ? { prompt_cache_key: cache.key } : {}),
    ...(cache?.retention != null ? { prompt_cache_retention: cache.retention } : {}),
    ...(options?.safetyIdentifier != null ? { safety_identifier: options.safetyIdentifier } : {}),
    ...(options?.prediction != null ? { prediction: options.prediction } : {}),
  };
}

// The canonical fields and raw options a closed request schema has no
// property for.
function closedSchemaIssues(request: CanonicalResponseRequest, schema: NonNullable<OpenAiChatHostConventions['requestFields']>, host: string): FidelityIssue[] {
  const issue = (path: string, feature: string): FidelityIssue => ({ path, feature, fidelity: 'unsupported', reason: closedSchemaReason(schema) });
  return [
    ...(request.user != null ? [issue('$.user', 'end-user identifier')] : []),
    ...(request.logitBias != null ? [issue('$.logitBias', 'logit bias')] : []),
    ...openAiChatPassthroughBags(request, host).flatMap((bag) => Object.keys(bag.values).filter((key) => !schema.fields.includes(key))
      .map((key) => issue(passthroughPath(bag, key), `request field ${key}`))),
  ];
}

export function analyzeOpenAiChatRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = OPENAI_CHAT_PROFILE,
  policy: FidelityPolicy = 'strict',
  conventions: OpenAiChatHostConventions = {},
): ProviderRequestAnalysis {
  return analyzedConversation(request, profile, policy, chatPlaces(conventions), (carried) => analyzeCarriedRequest(carried, profile, policy, conventions));
}

function analyzeCarriedRequest(request: CanonicalResponseRequest, profile: ProviderProfile, policy: FidelityPolicy, conventions: OpenAiChatHostConventions): ProviderRequestAnalysis {
  const issues: FidelityIssue[] = [];
  const encryptedReasoningDisclosed = encryptedReasoningRequested(request);
  if (encryptedReasoningDisclosed) issues.push({
    code: 'provider.openai_compatible.reasoning_not_encrypted',
    path: '$.include',
    feature: 'encrypted reasoning request',
    fidelity: 'native',
    reason: 'This route returns no encrypted reasoning item.',
  });
  // A note, since both policies serve a history whose plain reasoning text has nowhere to go.
  if (conventions.replayReasoningContentEcho !== true && requestItems(request).some(isChatReasoningEcho)) issues.push({
    code: 'provider.openai.reasoning_echo_omitted',
    path: '$.input',
    feature: 'unsigned assistant reasoning echo',
    fidelity: 'native',
    reason: 'This Chat Completions host takes no reasoning text back, so the assistant answer is sent without it.',
  });
  for (const field of CHAT_REFUSED_CONTROLS) if (
    asksFor(request, field)
    && !(field === 'include' && encryptedReasoningDisclosed)
    && !(field === 'promptCache' && (promptCacheKeyCarried(request, conventions) || promptCacheBodyCarried(request, conventions)))
  ) issues.push({
    ...(field === 'metadata' ? { code: 'provider.degradation.openai.request_metadata_omitted' as const }
      : field === 'contextManagement' ? { code: 'provider.degradation.openai.context_management_noop' as const }
      : field === 'promptCache' && conventions.omitPromptCacheHint === true ? { code: 'provider.degradation.openai.prompt_cache_hint_omitted' as const }
      : {}),
    path: `$.${field}`, feature: field, fidelity: 'unsupported',
  });
  try { encodeMessages(request, conventions); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  if (conventions.imageDetailOriginal !== true) issues.push(...originalImageDetailIssues(request, 'This Chat Completions host'));
  issues.push(...unsupportedPdfDetailIssues(request, 'Chat Completions'));
  issues.push(...omittedFileNameIssues(request, 'provider.openai.file_name_omitted', 'Chat Completions takes a file name only beside inline document bytes, and sends an image, audio or video file in that medium\'s own part', (part) => isImageFile(part) || part.source.type === 'file_id' || fileMedium(part) !== undefined));
  issues.push(...foreignFileReferenceIssues(request, conventions.fileReferences, 'This Chat Completions host'));
  const unknown = unknownFieldIssues(request, profile, profile.dialect === 'cohere.chat' ? 'cohere.chat' : 'openai.chat-completions', 'Chat Completions');
  issues.push(...unreadExtensionIssues(request, ['providerOptions']), ...rawChatIssues(request));
  issues.push(...unknown.issues, ...omittedItemStatusIssues(request, 'provider.openai.item_status_omitted', 'Chat Completions'));
  issues.push(
    ...chatReshapingIssues(request),
    ...documentContextIssues(request, 'provider.openai.document_context_inlined', 'Chat Completions'),
    ...documentCitationIssues(request, 'provider.degradation.openai.document_citations_omitted', 'Chat Completions'),
    ...replayedCitationIssues(request, 'provider.openai.replayed_citations_omitted', 'Chat Completions'),
  );
  if (namedChoiceAsRequired(request, conventions) !== undefined) issues.push({
    code: 'provider.openai_compatible.named_tool_choice_as_required',
    path: '$.toolChoice',
    feature: 'named tool choice',
    fidelity: 'lossless_transform',
    reason: 'This host refuses a named tool_choice, so the choice is sent as "required" with the named tool the only one declared.',
  });
  if (conventions.requiredToolChoiceRequiresReasoningOff === true
    && request.toolChoice === 'required'
    && request.reasoning?.effort !== 'none') issues.push({
    code: 'provider.constraint.openai_compatible.required_tool_choice_while_thinking',
    path: '$.toolChoice',
    relatedPaths: ['$.reasoning.effort'],
    feature: 'required tool choice while thinking',
    fidelity: 'unsupported',
    reason: 'This host does not honour a required tool_choice while it thinks; set reasoning effort "none" to force a tool call.',
  });
  if (conventions.stopRefused === true && request.stop != null) issues.push({
    code: 'provider.constraint.openai_compatible.stop_refused',
    path: '$.stop',
    feature: 'stop sequences',
    fidelity: 'unsupported',
    reason: 'This host refuses stop sequences.',
  });
  if (conventions.noneToolChoiceRefused === true && request.toolChoice === 'none') issues.push({
    code: 'provider.constraint.openai_compatible.none_tool_choice_refused',
    path: '$.toolChoice',
    feature: 'none tool choice',
    fidelity: 'unsupported',
    reason: 'This host refuses a "none" tool_choice; send the request without tools instead.',
  });
  // The raw bags are spread into the body as sent, so a refused field there is refused too.
  const bags = openAiChatPassthroughBags(request, profile?.provider ?? 'openai');
  issues.push(...overriddenStreamIssues(request, bags, 'openai', policy));
  for (const bag of bags) {
    const refused = (key: string, code: string, feature: string, reason: string, relatedPaths?: readonly string[]): void => {
      issues.push({ code, path: passthroughPath(bag, key), ...(relatedPaths === undefined ? {} : { relatedPaths }), feature, fidelity: 'unsupported', reason });
    };
    if (conventions.maxTokensDoesNotBoundReasoning === true && Object.hasOwn(bag.values, 'max_tokens')) {
      refused('max_tokens', 'provider.constraint.openai_compatible.max_tokens_does_not_bound_reasoning', 'max_tokens passthrough',
        'This host does not bound reasoning output by max_tokens; set the canonical output cap, which is sent as max_completion_tokens.', ['$.maxOutputTokens']);
    }
    if (conventions.stopRefused === true && Object.hasOwn(bag.values, 'stop')) {
      refused('stop', 'provider.constraint.openai_compatible.stop_refused', 'stop sequences', 'This host refuses stop sequences.');
    }
    if (conventions.noneToolChoiceRefused === true && bag.values['tool_choice'] === 'none') {
      refused('tool_choice', 'provider.constraint.openai_compatible.none_tool_choice_refused', 'none tool choice',
        'This host refuses a "none" tool_choice; send the request without tools instead.');
    }
  }
  request.tools?.forEach((tool, index) => { try { encodeTool(tool, index, conventions, policy); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; } });
  // Cohere's codec asks for its own request, before it is reshaped for this one.
  if (profile?.dialect !== 'cohere.chat') issues.push(...unsentFieldIssues(request, 'openai.chat-completions', [...CHAT_REFUSED_CONTROLS, ...CHAT_CONTROLS], issues));
  if (conventions.webSearchTool === 'orchestrated' && request.tools?.some((tool) => tool.type === 'web_search')) {
    if (request.tools.some((tool) => (tool.type === 'function' || tool.type === 'custom') && isHostedName(tool.name))) {
      issues.push({ path: '$.tools', feature: 'client and hosted search tool names collide', fidelity: 'unsupported' });
    }
  }
  // A custom tool's calls come back as function calls, told apart by name.
  if (conventions.customToolsAsStringFunctions === true && openAiChatCustomToolNames(request).size > 0) {
    issues.push(...duplicateToolNames(request.tools));
    const customNames = openAiChatCustomToolNames(request);
    const functionNames = new Set([
      ...(request.tools ?? []).flatMap((tool) => tool.type === 'function' ? [tool.name] : []),
      ...requestItems(request).flatMap((item) => item.type === 'function_call' ? [item.name] : []),
    ]);
    if (requestItems(request).some((item) => (item.type === 'custom_tool_call' && functionNames.has(item.name))
      || (item.type === 'function_call' && customNames.has(item.name)))) {
      issues.push({ path: '$.input', feature: 'custom and function tool names collide', fidelity: 'unsupported' });
    }
  }
  const items = requestItems(request);
  if (profile?.capabilities['reasoning'] === 'unsupported' && (request.reasoning != null || items.some((item) => item.type === 'reasoning'))) {
    issues.push({ path: '$.reasoning', feature: 'reasoning', fidelity: 'unsupported', reason: `${profile.id} does not support reasoning` });
  }
  if (profile?.capabilities['function_tools'] === 'unsupported' && (
    request.tools?.some((tool) => tool.type === 'function') === true
    || items.some((item) => item.type === 'function_call' || item.type === 'function_call_output')
  )) {
    issues.push({ path: '$.tools', feature: 'function tools', fidelity: 'unsupported', reason: `${profile.id} does not support function tools` });
  }
  if (profile?.capabilities['multimodal'] === 'unsupported' && items.some((item) => itemContentParts(item).some((part) => part.type !== 'input_text' && part.type !== 'output_text' && part.type !== 'refusal' && part.type !== 'reasoning_text'
    && !(conventions.documentInput === 'native' && part.type === 'input_file' && !isImageFile(part))))) {
    issues.push({ path: '$.input', feature: 'multimodal content', fidelity: 'unsupported', reason: `${profile.id} does not support multimodal content` });
  }
  if (profile?.capabilities['structured_output'] === 'unsupported' && request.text?.format != null && request.text.format.type !== 'text') {
    issues.push({ path: '$.text.format', feature: 'structured output', fidelity: 'unsupported', reason: `${profile.id} does not support structured output` });
  }
  if (request.text?.verbosity != null) issues.push({ path: '$.text.verbosity', feature: 'verbosity', fidelity: 'unsupported' });
  if (request.reasoning?.budgetTokens != null) issues.push({
    code: 'provider.fidelity.openai.manual_thinking_budget',
    path: '$.reasoning.budgetTokens',
    relatedPaths: ['$.reasoning.mode'],
    feature: 'manual thinking token budget',
    fidelity: 'unsupported',
    reason: 'OpenAI Chat has no exact carrier for an Anthropic manual token budget.',
  });
  if (request.reasoning?.mode != null) issues.push({
    code: request.reasoning.mode === 'adaptive' && request.reasoning.budgetTokens == null
      ? 'provider.degradation.openai.reasoning_control_omitted'
      : 'provider.fidelity.openai.manual_thinking_mode',
    path: '$.reasoning.mode',
    relatedPaths: ['$.reasoning.budgetTokens'],
    feature: 'manual thinking mode',
    fidelity: 'unsupported',
    reason: 'OpenAI Chat has no exact carrier for an Anthropic reasoning mode.',
  });
  if (request.reasoning?.summary != null || request.reasoning?.context != null) issues.push({ path: '$.reasoning', feature: 'non-effort reasoning controls', fidelity: 'unsupported' });
  if (request.reasoning?.display !== undefined) issues.push({
    code: request.reasoning.display === 'omitted'
      ? 'provider.degradation.openai.reasoning_display_noop'
      : 'provider.degradation.openai.reasoning_display_omitted',
    path: '$.reasoning.display',
    feature: 'Anthropic reasoning display policy',
    fidelity: 'unsupported',
  });
  if (request.reasoning?.includeThoughts !== undefined) issues.push({ path: '$.reasoning.includeThoughts', feature: 'Google thought-summary inclusion', fidelity: 'unsupported', reason: 'OpenAI Chat has no caller-controlled thought-summary request field.' });
  if (request.streamOptions?.includeObfuscation != null) issues.push({ path: '$.streamOptions.includeObfuscation', feature: 'stream obfuscation', fidelity: 'unsupported' });
  if (request.streamOptions?.includeUsage === false && request.stream !== true) issues.push({ path: '$.streamOptions.includeUsage', feature: 'usage stream option on non-stream request', fidelity: 'unsupported' });
  issues.push(...openAiRequestOptionIssues(request, conventions));
  if (conventions.requestFields !== undefined) issues.push(...closedSchemaIssues(request, conventions.requestFields, profile?.provider ?? 'openai'));
  // A host sent no stream_options cannot be told to leave usage out.
  if (conventions.omitStreamOptions === true && request.streamOptions?.includeUsage === false) issues.push({ path: '$.streamOptions.includeUsage', feature: 'usage left out of the stream', fidelity: 'unsupported', reason: 'usage on the stream without stream_options is unverified' });
  if (hasOtherAnthropicOptions(request)) issues.push({ path: '$.providerOptions.anthropic', feature: 'Anthropic options on Chat-compatible target', fidelity: 'unsupported' });
  if (hasForeignAnthropicBetas(request)) issues.push(foreignAnthropicBetaIssue('provider.degradation.openai.public_beta_omitted', 'OpenAI Chat Completions'));
  const cacheBreakpoints = hasForeignCacheBreakpoints(request);
  if (cacheBreakpoints) issues.push(foreignCacheBreakpointIssue('provider.degradation.openai.cache_control_omitted', 'OpenAI Chat Completions'));
  const names = omittedMessageNames(request, ...MESSAGE_NAME_OMITTED, { omits: (item) => omitsMessageName(item, conventions) });
  issues.push(...names.issues);
  const hoistedInstruction = conventions.systemMessages === 'leading-only' && hasNonLeadingInstruction(request);
  if (hoistedInstruction) issues.push({
    code: 'provider.degradation.openai.non_leading_instruction_hoisted', path: '$.input', feature: NON_LEADING_INSTRUCTION, fidelity: 'unsupported',
    reason: 'This host\'s chat template takes system messages only at the start, so a later instruction is sent as text in the adjacent user turn.',
  });
  if (request.providerOptions?.google !== undefined) issues.push({ path: '$.providerOptions.google', feature: 'Google options on Chat-compatible target', fidelity: 'unsupported' });
  const targetNamespace = profile?.provider ?? 'openai';
  const unmatchedOptions = Object.keys(request.providerOptions?.other ?? {}).filter((key) => key !== targetNamespace && key !== 'openai');
  if (unmatchedOptions.length > 0) issues.push({ path: '$.providerOptions.other', feature: `unmatched provider options: ${unmatchedOptions.join(', ')}`, fidelity: 'unsupported' });
  const features = new Set<ProviderRequestFeature>();
  if (request.metadata != null) features.add('request.metadata');
  if (asksFor(request, 'contextManagement')) features.add('request.context_management');
  for (const feature of documentCitationFeatures(request)) features.add(feature);
  if (request.promptCache != null && conventions.omitPromptCacheHint === true && !promptCacheKeyCarried(request, conventions)) features.add('prompt_cache.transport_hint');
  for (const feature of foreignAnthropicBetaFeature(request)) features.add(feature);
  for (const feature of [...foreignCacheBreakpointFeature(cacheBreakpoints), ...names.features, ...unknown.features]) features.add(feature);
  if (hoistedInstruction) features.add('responses.non_leading_instruction');
  // A named budget is an instruction, not a hint, so it stays fail-closed.
  if (request.reasoning?.mode === 'adaptive' && request.reasoning.budgetTokens == null) {
    features.add('reasoning.cross_dialect_adaptive');
  }
  if (request.reasoning?.display !== undefined) {
    features.add(request.reasoning.display === 'omitted' ? 'reasoning.display_omitted' : 'reasoning.display');
  }
  const report = mergeFidelityReports(
    fidelityReport(issues),
    analyzeFunctionInputSchemas(profile, (request.tools ?? []).flatMap((tool, index) => tool.type === 'function'
      ? [{ tool, path: `$.tools[${index}].parameters` }]
      : [])),
    analyzeReasoningEffort(request, profile),
    evaluateProviderConstraints(profile, features),
  );
  const degraded = applyProviderDegradations(profile, features, report.issues, policy);
  return { ...degraded, features };
}
