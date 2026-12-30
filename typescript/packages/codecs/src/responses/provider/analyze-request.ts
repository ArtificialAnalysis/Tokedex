import {
  type CanonicalResponseRequest,
  type OutputContentPart,
  type ProviderProfile,
  type FidelityIssue,
  type FidelityPolicy,
  type ProviderRequestAnalysis,
  FidelityError,
  type ProviderRequestFeature,
  mergeFidelityReports,
  fidelityReport,
  analyzeFunctionInputSchemas,
  analyzeReasoningEffort,
  evaluateProviderConstraints,
  applyProviderDegradations,
} from '@tokedex/core/ir';
import { omittedFileNameIssues, isImageFile } from '../../shared/file-name.js';
import { omittedMessageNames } from '../../shared/message-name.js';
import { documentContextIssues, documentCitationIssues, replayedCitationIssues, documentCitationFeatures } from '../../shared/anthropic-document.js';
import {
  RESPONSES_DOCUMENT_CONTEXT_INLINED,
  RESPONSES_DOCUMENT_CITATIONS_OMITTED,
  RESPONSES_REPLAYED_CITATIONS_OMITTED,
  OPENAI_RESPONSES_PROFILE,
  MESSAGE_NAME_OMITTED,
} from './profile.js';
import { type CompiledResponsesCacheBreakpointPolicy, inputItem, takesItemStatus } from './request-content.js';
import { compiledCacheControls } from './cache-breakpoints.js';
import { withLoss } from '../../shared/approved-loss.js';
import {
  hasOtherAnthropicOptions,
  hasForeignAnthropicBetas,
  foreignAnthropicBetaIssue,
  foreignAnthropicBetaFeature,
} from '../../shared/foreign-anthropic-beta.js';
import { CACHE_BREAKPOINT_FEATURE, hasForeignCacheBreakpoints, foreignCacheBreakpointIssue, foreignCacheBreakpointFeature } from '../../shared/foreign-cache-breakpoint.js';
import { foreignFileReferenceIssues } from '../../shared/file-reference.js';
import { omittedItemStatusIssues } from '../../shared/item-status.js';
import { inlinedErrorIssues } from '../../shared/tool-result-error.js';
import { rawStreamIssues, unknownFieldIssues, unreadExtensionIssues } from '../../shared/unknown-fields.js';
import { namesCaller } from '../../shared/tool-caller.js';
import { analyzedConversation, type ConversationPlaces, EVERY_CITATION } from '../../shared/conversation-details.js';
import { asksFor, unsentFieldIssues } from '../../shared/request-fields.js';
import { functionSchemaTargets } from './request-tools.js';
import { RESPONSES_TOOL_CALLER_PROVIDERS } from '../reviewed-responses-facts.generated.js';
import { gatewaySignature, omittedTextSignatureIssues, signedItemIssues } from './foreign-signatures.js';
import { analyzedWithInstructionItems } from './instruction-items.js';

export const CONTROL_KEYS: readonly (keyof CanonicalResponseRequest)[] = [
  'background', 'store', 'previousResponseId', 'conversation', 'prompt', 'truncation', 'contextManagement', 'user',
  'toolChoice', 'parallelToolCalls', 'maxToolCalls', 'temperature', 'topP', 'maxOutputTokens', 'text', 'reasoning', 'include',
  'metadata', 'serviceTier', 'promptCache', 'candidateCount', 'stop', 'topK', 'frequencyPenalty', 'presencePenalty', 'logitBias',
  'seed', 'logprobs', 'modalities', 'audio', 'bestOf', 'echo', 'suffix',
];

export const UNSUPPORTED_CONTROLS: readonly (keyof CanonicalResponseRequest)[] = [
  'stop', 'topK', 'frequencyPenalty', 'presencePenalty', 'logitBias', 'seed', 'bestOf', 'echo', 'suffix',
];

// OpenAI Responses context management only compacts; an edit from another
// dialect names a history shape this target never built, so forwarding it
// would put an unreadable control on the wire.
const NATIVE_CONTEXT_MANAGEMENT_EDITS: ReadonlySet<unknown> = new Set(['compaction']);

export function carriesForeignContextManagement(request: CanonicalResponseRequest): boolean {
  return request.contextManagement != null
    && request.contextManagement.some((edit) => !NATIVE_CONTEXT_MANAGEMENT_EDITS.has(edit['type']));
}

// Bedrock serves the Responses wire, but answers 400 to a metadata value outside
// this grammar, such as the JSON Claude Code sends as its user id.
const BEDROCK_METADATA_VALUE = /^[a-zA-Z0-9\s:_@$#=/+,.-]{0,256}$/u;

export function carriesRefusedMetadata(request: CanonicalResponseRequest, profile: ProviderProfile): boolean {
  return profile.provider === 'amazon-bedrock' && Object.values(request.metadata ?? {}).some((value) => !BEDROCK_METADATA_VALUE.test(value));
}

/** Whether this host's Responses API takes back what made a tool call. */
export function takesCaller(profile: ProviderProfile): boolean {
  return RESPONSES_TOOL_CALLER_PROVIDERS.has(profile.provider);
}

/** What a host's Responses API has a place for in a conversation. */
export function responsesPlaces(profile: ProviderProfile): ConversationPlaces {
  return { dialect: 'openai.responses', toolCallers: takesCaller(profile), refusals: true, pdfDetail: true, customToolCalls: true, toolNamespaces: true, textState: true, searches: () => true, citations: EVERY_CITATION };
}

function reasoningIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  const reasoning = request.reasoning;
  if (reasoning === undefined || reasoning === null) return [];
  const issues: FidelityIssue[] = [];
  if (reasoning.budgetTokens !== undefined) {
    issues.push({ code: 'provider.fidelity.openai.manual_thinking_budget', path: '$.reasoning.budgetTokens', relatedPaths: ['$.reasoning.mode'], feature: 'reasoning token budget', fidelity: 'unsupported', reason: 'OpenAI Responses has no reasoning budget_tokens request field' });
  }
  if (reasoning.display !== undefined) {
    issues.push({
      code: reasoning.display === 'omitted'
        ? 'provider.degradation.openai.reasoning_display_noop'
        : 'provider.degradation.openai.reasoning_display_omitted',
      path: '$.reasoning.display',
      feature: 'Anthropic reasoning display policy',
      fidelity: 'unsupported',
      reason: 'OpenAI Responses has no reasoning display request field',
    });
  }
  if (reasoning.includeThoughts !== undefined) {
    issues.push({ path: '$.reasoning.includeThoughts', feature: 'Google thought-summary inclusion', fidelity: 'unsupported', reason: 'OpenAI Responses has no caller-controlled thought-summary request field' });
  }
  if (reasoning.mode !== undefined && reasoning.mode !== null && reasoning.mode !== 'standard' && reasoning.mode !== 'pro') {
    issues.push({ code: 'provider.fidelity.openai.manual_thinking_mode', path: '$.reasoning.mode', relatedPaths: ['$.reasoning.budgetTokens'], feature: `reasoning mode ${reasoning.mode}`, fidelity: 'unsupported', reason: 'OpenAI Responses accepts only its native standard/pro reasoning modes' });
  }
  const extension = reasoning.extensions?.['openai.responses'];
  if (extension !== undefined) {
    const typedFields = [
      ['mode', reasoning.mode],
      ['effort', reasoning.effort],
      ['summary', reasoning.summary],
      ['context', reasoning.context],
      ['display', reasoning.display],
    ] as const;
    for (const [wireKey, value] of typedFields) {
      if (value !== undefined && Object.prototype.hasOwnProperty.call(extension, wireKey)) {
        issues.push({ path: `$.reasoning.extensions.openai.responses.${wireKey}`, feature: 'canonical field override', fidelity: 'unsupported' });
      }
    }
    if (Object.prototype.hasOwnProperty.call(extension, 'budget_tokens')) {
      issues.push({ path: '$.reasoning.extensions.openai.responses.budget_tokens', feature: 'reasoning token budget', fidelity: 'unsupported', reason: 'OpenAI Responses has no reasoning budget_tokens request field' });
    }
  }
  return issues;
}

export const RESPONSES_FILE_NAME_OMITTED = 'provider.openai.file_name_omitted';

/** The names the Responses API cannot carry, reported at the caller's paths. */
export function responsesOmittedFileNameIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  return omittedFileNameIssues(
    request, RESPONSES_FILE_NAME_OMITTED, 'The Responses API takes a file name only beside inline bytes, and sends an image file as an image',
    (part) => part.source.type !== 'base64' || isImageFile(part),
  );
}

/** A Messages document's fields and cited history, which the Responses API has no carrier for, at the caller's paths. */
export function responsesDocumentIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  return [
    ...documentContextIssues(request, RESPONSES_DOCUMENT_CONTEXT_INLINED, 'The Responses API'),
    ...documentCitationIssues(request, RESPONSES_DOCUMENT_CITATIONS_OMITTED, 'The Responses API'),
    ...replayedCitationIssues(request, RESPONSES_REPLAYED_CITATIONS_OMITTED, 'The Responses API'),
  ];
}

export function analyzeResponsesRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = OPENAI_RESPONSES_PROFILE,
  policy: FidelityPolicy = 'strict',
): ProviderRequestAnalysis {
  return analyzeResponsesRequestWithCachePolicy(request, profile, policy);
}

/** Compiled-only analysis; direct Responses analysis remains cache-denying. */
export function analyzeCompiledResponsesRequest(
  request: CanonicalResponseRequest,
  cachePolicy: CompiledResponsesCacheBreakpointPolicy,
  profile: ProviderProfile = OPENAI_RESPONSES_PROFILE,
  policy: FidelityPolicy = 'strict',
): ProviderRequestAnalysis {
  const { request: sent, unmarked } = compiledCacheControls(request, cachePolicy, policy);
  const analysis = analyzeResponsesRequestWithCachePolicy(sent, profile, policy, cachePolicy);
  return unmarked ? withLoss(analysis, profile, policy, CACHE_BREAKPOINT_FEATURE, foreignCacheBreakpointIssue('provider.degradation.openai.cache_control_omitted', 'OpenAI Responses')) : analysis;
}

export function analyzeResponsesRequestWithCachePolicy(
  request: CanonicalResponseRequest,
  profile: ProviderProfile,
  policy: FidelityPolicy,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  encodeItem: typeof inputItem = inputItem,
): ProviderRequestAnalysis {
  const analyze = (asked: CanonicalResponseRequest) => analyzedWithInstructionItems(asked, (sent) => analyzeSentRequest(sent, profile, policy, cachePolicy, encodeItem));
  // Another Tokedex gateway is sent the whole conversation, for its own target to be judged by.
  return encodeItem === inputItem ? analyzedConversation(request, profile, policy, responsesPlaces(profile), analyze) : analyze(request);
}

function analyzeSentRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile,
  policy: FidelityPolicy,
  cachePolicy: CompiledResponsesCacheBreakpointPolicy | undefined,
  encodeItem: typeof inputItem,
): ProviderRequestAnalysis {
  const issues: FidelityIssue[] = [];
  const contextCompactionMarkerWithoutState = Array.isArray(request.input) && request.input.some((item) => item.type === 'context_compaction' && item.encryptedContent === undefined);
  if (Array.isArray(request.instructions)) issues.push({ path: '$.instructions', feature: 'item instructions beside a stored conversation or prompt', fidelity: 'unsupported',
    reason: 'The Responses API takes items only in its input, where they would follow what it stored.' });
  if (typeof request.input !== 'string' && !Array.isArray(request.input)) issues.push({ path: '$.input', feature: (request.input as { readonly type: string }).type, fidelity: 'unsupported' });
  if (asksFor(request, 'candidateCount')) issues.push({ path: '$.candidateCount', feature: 'multiple candidates', fidelity: 'unsupported' });
  for (const key of UNSUPPORTED_CONTROLS) if (asksFor(request, key)) issues.push({ path: `$.${key}`, feature: key, fidelity: 'unsupported' });
  if (request.logprobs?.enabled === false && request.include?.includes('message.output_text.logprobs') === true) issues.push({ path: '$.include', feature: 'logprobs requested while disabled', fidelity: 'unsupported' });
  if (request.providerOptions?.openai?.prediction != null) issues.push({ path: '$.providerOptions.openai.prediction', feature: 'Chat prediction control', fidelity: 'unsupported' });
  if (hasOtherAnthropicOptions(request)) issues.push({ path: '$.providerOptions.anthropic', feature: 'Anthropic options on OpenAI Responses target', fidelity: 'unsupported' });
  if (hasForeignAnthropicBetas(request)) issues.push(foreignAnthropicBetaIssue('provider.degradation.openai.public_beta_omitted', 'OpenAI Responses'));
  // A compiled cache policy carries content-part breakpoints natively.
  const cacheBreakpoints = hasForeignCacheBreakpoints(request, { parts: cachePolicy === undefined });
  if (cacheBreakpoints) issues.push(foreignCacheBreakpointIssue('provider.degradation.openai.cache_control_omitted', 'OpenAI Responses'));
  // Another Tokedex gateway takes the name, for its own target to be judged by.
  const names = encodeItem === inputItem ? omittedMessageNames(request, ...MESSAGE_NAME_OMITTED) : undefined;
  issues.push(...names?.issues ?? []);
  if (request.providerOptions?.google !== undefined) issues.push({ path: '$.providerOptions.google', feature: 'Google options on OpenAI Responses target', fidelity: 'unsupported' });
  if (request.providerOptions?.other !== undefined && Object.keys(request.providerOptions.other).length > 0) issues.push({ path: '$.providerOptions.other', feature: 'provider options for another dialect', fidelity: 'unsupported' });
  if (contextCompactionMarkerWithoutState) issues.push({
    code: 'provider.degradation.openai.context_compaction_marker_omitted', path: '$.input', feature: 'Codex context-compaction marker without encrypted state', fidelity: 'unsupported',
    reason: 'OpenAI Responses accepts durable compaction history only when encrypted state is present.',
  });
  issues.push(...responsesOmittedFileNameIssues(request), ...responsesDocumentIssues(request));
  // The Responses wire names an uploaded file by ID alone, so the ID goes
  // only to the provider that issued it; one of unknown owner was bound to
  // this target before dispatch.
  issues.push(...foreignFileReferenceIssues(request, profile.provider, 'The Responses API'));
  const unknown = unknownFieldIssues(request, profile, 'openai.responses', 'The Responses API');
  issues.push(...unknown.issues, ...omittedItemStatusIssues(request, 'provider.openai.item_status_omitted', 'This host\'s Responses API', (item) => !takesItemStatus(item, profile.provider)));
  issues.push(...omittedTextSignatureIssues(request), ...signedItemIssues(request, policy, (item) => encodeItem !== inputItem && (item.type === 'reasoning' || gatewaySignature(item) !== undefined)));
  // Another Tokedex gateway takes the error flag too.
  if (encodeItem === inputItem) issues.push(...inlinedErrorIssues(request, 'Responses tool results have'));
  issues.push(...unreadExtensionIssues(request, ['providerOptions', 'providerOptions.openai']), ...rawStreamIssues(request, 'openai.responses'));
  if (Array.isArray(request.input)) request.input.forEach((item, index) => {
    if (item.type === 'context_compaction' && item.encryptedContent === undefined) return;
    if (namesCaller(item) && !takesCaller(profile)) {
      issues.push({ path: `$.input[${index}].caller`, feature: 'tool caller', fidelity: 'unsupported', reason: 'This host\'s Responses API has no field for what made a tool call.' });
    }
    if (encodeItem === inputItem && item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) (item.content as readonly OutputContentPart[]).forEach((part, partIndex) => {
      if (part.type === 'reasoning_text') issues.push({ path: `$.input[${index}].content[${partIndex}]`, feature: 'reasoning in a message', fidelity: 'unsupported', reason: 'The Responses API takes reasoning as an item of its own, not as part of a message.' });
    });
    try { encodeItem(item, index, undefined, cachePolicy); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  });
  issues.push(...unsentFieldIssues(request, 'openai.responses', CONTROL_KEYS, issues));
  const foreignContextManagement = carriesForeignContextManagement(request);
  if (foreignContextManagement) issues.push({
    code: 'provider.degradation.openai.context_management_noop', path: '$.contextManagement', feature: 'context management edits', fidelity: 'unsupported',
    reason: 'OpenAI Responses context management has no carrier for another dialect\'s history edit.',
  });
  const refusedMetadata = carriesRefusedMetadata(request, profile);
  if (refusedMetadata) issues.push({
    code: 'provider.degradation.openai.request_metadata_omitted', path: '$.metadata', feature: 'metadata', fidelity: 'unsupported',
    reason: 'Bedrock takes a metadata value of at most 256 letters, digits, spaces and a few symbols.',
  });
  const features = new Set<ProviderRequestFeature>();
  if (refusedMetadata) features.add('request.metadata');
  if (request.parallelToolCalls != null) features.add('tool_calls.parallel');
  if (request.promptCache != null) features.add('prompt_cache.transport_hint');
  for (const feature of foreignAnthropicBetaFeature(request)) features.add(feature);
  for (const feature of [...foreignCacheBreakpointFeature(cacheBreakpoints), ...names?.features ?? [], ...unknown.features]) features.add(feature);
  if (request.text?.verbosity != null) features.add('text.verbosity');
  if (contextCompactionMarkerWithoutState) features.add('responses.context_compaction_marker');
  if (foreignContextManagement) features.add('request.context_management');
  for (const feature of documentCitationFeatures(request)) features.add(feature);
  if (request.reasoning?.display !== undefined) {
    features.add(request.reasoning.display === 'omitted' ? 'reasoning.display_omitted' : 'reasoning.display');
  }
  const report = mergeFidelityReports(
    fidelityReport([...issues, ...reasoningIssues(request)]),
    analyzeFunctionInputSchemas(profile, functionSchemaTargets(request)),
    analyzeReasoningEffort(request, profile),
    evaluateProviderConstraints(profile, features),
  );
  const degraded = applyProviderDegradations(profile, features, report.issues, policy);
  return { ...degraded, features };
}
