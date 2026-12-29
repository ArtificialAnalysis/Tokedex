import {
  type CanonicalResponseRequest,
  type JsonObject,
  type JsonValue,
  type ProviderProfile,
  type ProviderRequestFeature,
  type FidelityPolicy,
  type ProviderRequestAnalysis,
  type FidelityIssue,
  FidelityError,
  type FunctionInputSchemaTarget,
  mergeFidelityReports,
  fidelityReport,
  analyzeFunctionInputSchemas,
  analyzeReasoningEffort,
  evaluateProviderConstraints,
  applyProviderDegradations,
} from '@tokedex/core/ir';
import { hasSyntheticStructuredOutput, anthropicToolChoice, anthropicMetadata, outputConfigIssues } from './request-controls.js';
import { type AnthropicMessagesWire, messagesWireSupport } from '../messages-wire.js';
import { IGNORED_WIRE_CONTROLS, ANTHROPIC_MESSAGES_PROFILE, IMAGE_DETAIL_OMITTED, MESSAGE_NAME_OMITTED } from './profile.js';
import type { MessagesThinkingOrigin } from '../thinking-origin.js';
import {
  rewriteThinking,
  ADAPTIVE_MANUAL_BUDGET_DEGRADATION,
  OUTPUT_EFFORT_OMITTED_DEGRADATION,
  THINKING_BUDGET_OMITTED_DEGRADATION,
  anthropicThinking,
} from './thinking.js';
import { hasNativeRequestEnvelope } from '../native/request-state.js';
import { translatesAnthropicWebSearch, encodeTool } from './custom-tools.js';
import { duplicateToolNames } from '../../shared/tool-names.js';
import { anthropicSearchOptions } from '../web-search.js';
import { omittedItemStatusIssues } from '../../shared/item-status.js';
import { rawSettingIssues, rawStreamIssues, responsesOnly, unknownFieldIssues, unreadExtensionIssues } from '../../shared/unknown-fields.js';
import { encodeHistory } from './request-content.js';
import { originalImageDetailIssues, imageDetailIssues, imageDetailFeatures } from '../../shared/image-detail.js';
import { hasNonLeadingInstruction } from '../../shared/instruction-order.js';
import { omittedMessageNames } from '../../shared/message-name.js';
import { impliedStrictJsonIssues, signedReasoningIssues } from '../../shared/strict-schema.js';
import { unsupportedPdfDetailIssues } from '../../shared/file-detail.js';
import { omittedFileNameIssues, isImageFile } from '../../shared/file-name.js';
import { foreignFileReferenceIssues } from '../../shared/file-reference.js';
import { messagesPassthroughBags, overriddenStreamIssues, passthroughPath } from '../../shared/passthrough.js';
import { unsentFieldIssues } from '../../shared/request-fields.js';

const UNSUPPORTED: readonly (keyof CanonicalResponseRequest)[] = [
  'background', 'conversation', 'previousResponseId', 'prompt', 'store', 'truncation',
  'candidateCount', 'logprobs', 'modalities', 'audio', 'bestOf', 'echo', 'suffix', 'frequencyPenalty',
  'presencePenalty', 'logitBias', 'seed', 'maxToolCalls', 'include',
];

// Raw fields that add blocks to a stream its decoder does not read.
const UNREAD_STREAMS = [
  ['mcp_servers', 'streamed Anthropic MCP connectors', 'The reviewed Anthropic stream decoder does not yet preserve MCP tool-use and result blocks.'],
  ['tools', 'streamed raw Anthropic tools', 'Raw Anthropic tools can select server-owned streamed block families outside the reviewed decoder subset.'],
  ['fallbacks', 'streamed Anthropic server-side fallback', 'The reviewed Anthropic stream decoder does not yet preserve fallback boundary blocks.'],
  ['fallback_credit_token', 'streamed Anthropic server-side fallback', 'The reviewed Anthropic stream decoder does not yet preserve fallback boundary blocks.'],
] as const;

function extensionRecord(request: CanonicalResponseRequest): JsonObject | undefined {
  return request.extensions?.['anthropic.messages'];
}

function extensionObject(value: JsonValue | undefined): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as JsonObject;
}

function deriveAnthropicRequestFeatures(
  request: CanonicalResponseRequest,
  profile: ProviderProfile,
): ReadonlySet<ProviderRequestFeature> {
  const features = new Set<ProviderRequestFeature>();
  const extension = extensionRecord(request);
  const extensionThinking = extensionObject(extension?.['thinking']);
  const thinkingType = request.reasoning?.mode === 'adaptive' && request.reasoning.budgetTokens == null
    ? 'adaptive'
    : request.reasoning?.budgetTokens != null
      ? 'enabled'
      : extensionThinking?.['type'];
  if (thinkingType === 'enabled') features.add('reasoning.manual');
  else if (thinkingType === 'adaptive') features.add('reasoning.adaptive');

  const syntheticStructuredOutput = hasSyntheticStructuredOutput(request, profile);
  if (syntheticStructuredOutput) features.add('structured_output.synthetic_forced_tool');
  else if (request.text?.format?.type === 'json_schema') features.add('structured_output.native');

  const extensionToolChoice = extensionObject(extension?.['toolChoice'] ?? extension?.['tool_choice']);
  const choice = request.toolChoice;
  if (choice === 'required' || extensionToolChoice?.['type'] === 'any') features.add('tool_choice.required');
  else if (choice === 'auto' || extensionToolChoice?.['type'] === 'auto') features.add('tool_choice.auto');
  else if (choice === 'none' || extensionToolChoice?.['type'] === 'none') features.add('tool_choice.none');
  else if (
    (choice !== null && typeof choice === 'object' && choice.type === 'function' && 'name' in choice && choice.name !== undefined)
    || (choice !== null && typeof choice === 'object' && choice.type === 'web_search')
    || extensionToolChoice?.['type'] === 'tool'
  ) features.add('tool_choice.named');
  else if (choice == null && extensionToolChoice === undefined && request.tools != null && request.tools.length > 0) {
    features.add('tool_choice.auto');
  }
  return features;
}

/**
 * A choice the Messages wire sends as `any` (required) or `tool` (named): the
 * canonical choice, or one a native carrier merges into the body when the
 * canonical choice is absent.
 */
function forcedToolChoice(request: CanonicalResponseRequest): boolean {
  if (request.toolChoice === 'required' || (typeof request.toolChoice === 'object' && request.toolChoice !== null)) return true;
  return [extensionRecord(request), request.providerOptions?.other?.['anthropic']].some((carrier) => {
    const native = extensionObject(carrier?.['toolChoice'] ?? carrier?.['tool_choice']);
    return native?.['type'] === 'any' || native?.['type'] === 'tool';
  });
}

function ignoredWireControls(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined) {
  return IGNORED_WIRE_CONTROLS.filter((control) => (wire?.[control.capability] === 'ignored' || wire?.[control.capability] === 'absent') && control.requested(request));
}

export function analyzeAnthropicRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = ANTHROPIC_MESSAGES_PROFILE,
  policy: FidelityPolicy = 'strict',
  messagesWire?: AnthropicMessagesWire,
  origin: MessagesThinkingOrigin = 'anthropic',
): ProviderRequestAnalysis {
  const issues: FidelityIssue[] = [...outputConfigIssues(request)];
  // Rewriting a named effort onto the manual budget has to happen before the
  // rest of the analysis reads the request. A refusal here is a verdict on
  // this candidate, so it joins the issues and leaves the report unsupported
  // instead of escaping the analyzer and aborting the whole Group.
  // Adaptive thinking on a manual-only model is rewritten the same way, as is
  // an output effort beside a manual budget on a model without one, and each
  // rewrite is itself a degradation: strict refuses it by name, best effort
  // approves it through the profile rule.
  // Only a budget the caller stated is held to the wire's budget fact, never one a rewrite below derives.
  const stated = request;
  let adaptiveBudgeted = false;
  let outputEffortOmitted = false;
  let budgetOmitted: boolean | undefined = false;
  try {
    ({ request, adaptiveBudgeted, outputEffortOmitted, budgetOmitted } = rewriteThinking(request, messagesWire));
  } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  if (adaptiveBudgeted) issues.push({
    code: ADAPTIVE_MANUAL_BUDGET_DEGRADATION,
    path: '$.reasoning.mode',
    feature: `adaptive thinking on "${request.model}", which takes only a manual thinking budget`,
    fidelity: 'unsupported',
    reason: 'The model has no adaptive thinking; best effort sends a manual thinking budget sized from the requested effort instead.',
  });
  // Reported at the mode, the reviewed advisory leaf: the canonical request
  // is adaptive, and only the caller's paired effort is lost on the way back.
  if (outputEffortOmitted) issues.push({
    code: OUTPUT_EFFORT_OMITTED_DEGRADATION,
    path: '$.reasoning.mode',
    feature: `a manual thinking budget with an output effort on "${request.model}", which has no output_config.effort`,
    fidelity: 'unsupported',
    reason: 'The model has no output effort; best effort sends the caller\'s manual thinking budget without it.',
  });
  // Reported at the mode, as the omitted output effort is: the reasoning leaf a
  // provider may approve, which adaptive thinking replaces the budget with.
  if (budgetOmitted === true) issues.push({
    code: THINKING_BUDGET_OMITTED_DEGRADATION,
    path: '$.reasoning.mode',
    feature: `a thinking budget beside an output effort on "${request.model}", whose host refuses the pair`,
    fidelity: 'unsupported',
    reason: 'The host refuses a thinking budget beside an output effort; best effort sends adaptive thinking at the effort without the budget.',
  });
  const contextCompactionMarkerWithoutState = Array.isArray(request.input) && request.input.some((item) => item.type === 'context_compaction' && item.encryptedContent === undefined);
  // A preserved native request is replayed as its original body, so a
  // mid-conversation system message keeps its position unless the model takes
  // none, when the replay hoists it as the encoder does.
  let hoistsInstruction = false;
  try {
    hoistsInstruction = hasNonLeadingInstruction(request)
      && (!hasNativeRequestEnvelope(request) || messagesWireSupport(messagesWire, 'midConversationSystem', '$.input') === 'absent');
  } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  const encryptedReasoningInclude = request.include?.length === 1 && request.include[0] === 'reasoning.encrypted_content';
  const functionSchemas: FunctionInputSchemaTarget[] = (request.tools ?? []).flatMap((tool, index) => tool.type === 'function'
    ? [{ tool, path: `$.tools[${index}].parameters` }]
    : []);
  if (hasSyntheticStructuredOutput(request, profile) && request.text?.format?.type === 'json_schema') {
    functionSchemas.push({
      tool: { type: 'function', name: request.text.format.name, parameters: request.text.format.schema },
      path: '$.text.format.schema',
      relatedPaths: ['$.tools[0].input_schema'],
    });
  }
  for (const key of UNSUPPORTED) if (
    request[key] != null
    && !(key === 'store' && request.store === false)
    && !(key === 'truncation' && request.truncation === 'disabled')
    && !(key === 'logprobs' && request.logprobs?.enabled === false)
    && !(key === 'include' && encryptedReasoningInclude)
  ) issues.push({
    path: `$.${key}`, feature: key, fidelity: 'unsupported',
  });
  if (request.streamOptions?.includeObfuscation != null) issues.push({ path: '$.streamOptions.includeObfuscation', feature: 'stream obfuscation', fidelity: 'unsupported' });
  if (request.text?.format != null && !['text', 'json_schema', 'grammar'].includes(request.text.format.type)) issues.push({ path: '$.text.format', feature: 'text format', fidelity: 'unsupported' });
  if (request.text?.format?.type === 'grammar') issues.push({
    code: 'provider.fidelity.anthropic.grammar_tool',
    path: '$.text.format',
    feature: 'grammar-backed structured output',
    fidelity: 'unsupported',
    reason: 'Anthropic has no exact carrier for the grammar response format.',
  });
  // A Claude model that takes only a manual thinking budget summarizes its thinking anyway, as `auto` asks.
  const summarizes = messagesWire?.adaptiveThinking === 'absent' && messagesWire.thinkingBudget !== 'ignored';
  const summaryOmitted = request.reasoning?.summary === 'auto' && !summarizes;
  if (summaryOmitted) issues.push({
    code: 'provider.degradation.anthropic.reasoning_summary_omitted',
    path: '$.reasoning.summary', feature: 'reasoning summary', fidelity: 'unsupported',
  });
  else if (request.reasoning?.summary != null && request.reasoning.summary !== 'auto') issues.push({ path: '$.reasoning.summary', feature: 'reasoning summary', fidelity: 'unsupported' });
  if (request.reasoning?.context != null) issues.push({ path: '$.reasoning.context', feature: 'reasoning context', fidelity: 'unsupported' });
  if (request.reasoning?.includeThoughts !== undefined) issues.push({ path: '$.reasoning.includeThoughts', feature: 'Google thought-summary inclusion', fidelity: 'unsupported', reason: 'Anthropic Messages has no caller-controlled thought-summary request field.' });
  if (request.reasoning?.effort === 'minimal') issues.push({
    code: 'provider.fidelity.anthropic.reasoning_effort_raised',
    path: '$.reasoning.effort',
    feature: 'minimal reasoning effort',
    fidelity: 'lossy_transform',
    reason: 'Anthropic output_config.effort names no tier below low, so minimal is raised to it.',
  });
  if (contextCompactionMarkerWithoutState) issues.push({
    code: 'provider.degradation.anthropic.context_compaction_marker_omitted', path: '$.input', feature: 'Codex context-compaction marker without encrypted state', fidelity: 'unsupported',
    reason: 'Anthropic has no native history item for a state-free Codex compaction checkpoint.',
  });
  if (hoistsInstruction) issues.push({
    code: 'provider.degradation.anthropic.non_leading_instruction_hoisted', path: '$.input', feature: 'non-leading system or developer instruction', fidelity: 'unsupported',
    reason: 'Anthropic accepts instructions only in its top-level system field, so a later instruction is sent as text in the adjacent user turn.',
  });
  const translatesSearch = translatesAnthropicWebSearch(request, policy);
  request.tools?.forEach((tool, index) => {
    if (messagesWire?.webSearchClient === 'cli' && tool.type === 'web_search') {
      const options = anthropicSearchOptions(tool);
      if (options?.['allowed_domains'] || options?.['blocked_domains'] || (request.toolChoice != null && request.toolChoice !== 'auto')) {
        issues.push({ path: `$.tools[${index}]`, feature: 'web search with domain filters or non-automatic tool choice', fidelity: 'unsupported' });
      }
    }
    if (request.stream === true && !translatesSearch && (tool.type === 'web_search' || tool.type === 'web_search_preview')) issues.push({
      path: `$.tools[${index}]`,
      feature: 'streamed Anthropic server tools',
      fidelity: 'unsupported',
      reason: 'Streaming server tools require a best-effort web search translation with supported controls.',
    });
  });
  if (request.reasoning?.mode != null && !['manual', 'adaptive'].includes(request.reasoning.mode)) issues.push({ path: '$.reasoning.mode', feature: request.reasoning.mode, fidelity: 'unsupported' });
  if (request.providerOptions?.openai !== undefined) issues.push({ path: '$.providerOptions.openai', feature: 'OpenAI options on Anthropic target', fidelity: 'unsupported' });
  if (request.providerOptions?.google !== undefined) issues.push({ path: '$.providerOptions.google', feature: 'Google options on Anthropic target', fidelity: 'unsupported' });
  const foreignOptions = Object.keys(request.providerOptions?.other ?? {}).filter((key) => key !== 'anthropic');
  if (foreignOptions.length > 0) issues.push({ path: '$.providerOptions.other', feature: `provider options for another dialect: ${foreignOptions.join(', ')}`, fidelity: 'unsupported' });
  request.providerOptions?.anthropic?.betas?.forEach((beta, index) => {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(beta)) issues.push({ path: `$.providerOptions.anthropic.betas[${index}]`, feature: 'invalid Anthropic beta header token', fidelity: 'unsupported' });
  });
  if (request.stream === true && (request.providerOptions?.anthropic?.mcpServers?.length ?? 0) > 0) issues.push({
    path: '$.providerOptions.anthropic.mcpServers',
    feature: 'streamed Anthropic MCP connectors',
    fidelity: 'unsupported',
    reason: 'The reviewed Anthropic stream decoder does not yet preserve MCP tool-use and result blocks.',
  });
  issues.push(...overriddenStreamIssues(request, messagesPassthroughBags(request), 'anthropic', policy));
  if (request.stream === true) for (const bag of messagesPassthroughBags(request)) {
    for (const [field, feature, reason] of UNREAD_STREAMS) {
      if (field in bag.values) issues.push({ path: passthroughPath(bag, field), feature, fidelity: 'unsupported', reason });
    }
  }
  if (request.text?.format?.type === 'json_schema' && profile.capabilities['structured_output'] === 'unsupported') issues.push({ path: '$.text.format', feature: 'structured output', fidelity: 'unsupported', reason: `${profile.id} does not support structured output` });
  if (hasSyntheticStructuredOutput(request, profile)) {
    issues.push({ path: '$.text.format', feature: 'forced-tool structured output', fidelity: 'lossless_transform' });
    if (request.tools != null && request.tools.length > 0) issues.push({ path: '$.tools', feature: 'user tools with forced-tool structured output', fidelity: 'unsupported' });
    if (request.toolChoice != null) issues.push({ path: '$.toolChoice', feature: 'explicit tool choice with forced-tool structured output', fidelity: 'unsupported' });
  }
  try { encodeHistory(request, origin); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  request.tools?.forEach((entry, index) => { try { encodeTool(entry, index); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; } });
  issues.push(...unsentFieldIssues(request, 'anthropic.messages', [...UNSUPPORTED, 'topK', 'serviceTier', 'user'], issues));
  issues.push(...duplicateToolNames(request.tools));
  try { anthropicToolChoice(request, policy); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  try { anthropicMetadata(request); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  try { anthropicThinking(request, messagesWire); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  issues.push(...originalImageDetailIssues(request, 'Anthropic Messages'), ...imageDetailIssues(request, ...IMAGE_DETAIL_OMITTED));
  const names = omittedMessageNames(request, ...MESSAGE_NAME_OMITTED);
  issues.push(
    ...names.issues,
    ...(hasSyntheticStructuredOutput(request, profile) ? [] : impliedStrictJsonIssues(request, 'provider.anthropic.json_schema_strict_implied', 'Anthropic Messages')),
    ...signedReasoningIssues(encryptedReasoningInclude, 'provider.anthropic.reasoning_state_in_signatures', 'Anthropic Messages'),
  );
  issues.push(...unsupportedPdfDetailIssues(request, 'Anthropic Messages'));
  issues.push(...omittedFileNameIssues(request, 'provider.anthropic.file_name_omitted', 'Anthropic sends an image file as an image block, which has no title', isImageFile));
  issues.push(...foreignFileReferenceIssues(request, profile.provider, 'Anthropic Messages'));
  for (const [field, value] of Object.entries(request.promptCache?.extensions?.['anthropic.messages'] ?? {})) if (value !== null) issues.push({
    code: 'provider.anthropic.cache_field_omitted', path: `$.promptCache.extensions.anthropic.messages.${field}`, feature: 'raw prompt cache field', fidelity: 'native',
    reason: 'The prompt cache hint becomes a plain cache marker, so it is sent without this field.',
  });
  const unknown = unknownFieldIssues(request, profile, 'anthropic.messages', 'Anthropic Messages');
  issues.push(...unreadExtensionIssues(request, ['providerOptions', 'providerOptions.anthropic']), ...rawStreamIssues(request, 'anthropic.messages'));
  // The other APIs leave out or refuse the whole cache hint; Claude is sent its own form of it.
  issues.push(...rawSettingIssues(request.promptCache, '$.promptCache', responsesOnly('Anthropic Messages')));
  issues.push(...unknown.issues, ...omittedItemStatusIssues(request, 'provider.anthropic.item_status_omitted', 'Anthropic Messages'));
  if (request.maxOutputTokens == null) {
    issues.push({
      code: 'provider.max_output_tokens.provider_default',
      path: '$.maxOutputTokens',
      feature: 'maximum output tokens',
      // Disclosure, not a degradation: a degradation would refuse every strict
      // request that omits the field, and no requested semantics are lost.
      fidelity: 'native',
      reason: 'the request states no maximum and the Anthropic wire requires one, so the selected model\'s reviewed ceiling is sent',
      providerProfileId: profile.id,
    });
  }
  const toolChoiceSupport = messagesWire?.toolChoice;
  if (toolChoiceSupport !== undefined && forcedToolChoice(request)) issues.push({
    path: '$.toolChoice', feature: 'a forced tool choice', fidelity: 'unsupported',
    reason: toolChoiceSupport === 'refused'
      ? `"${request.model}" refuses a tool choice of type tool or any; only auto and none can be sent.`
      : toolChoiceSupport === 'ignored'
        ? `"${request.model}" takes a tool choice of type tool or any but does not honour it, so it could answer in text instead of making the call.`
        : 'The reviewed Messages contract does not support a required or named tool choice.',
  });
  const ignoredControls = ignoredWireControls(stated, messagesWire);
  for (const control of ignoredControls) issues.push({
    code: control.code, path: control.path, feature: control.feature, fidelity: 'unsupported',
    reason: `"${request.model}" takes ${control.feature} on the wire but does not honour it; best effort sends it unchanged.`,
  });
  const features = new Set(deriveAnthropicRequestFeatures(request, profile));
  for (const control of ignoredControls) features.add(control.signal);
  if (adaptiveBudgeted) features.add('reasoning.adaptive_manual_budget');
  if (outputEffortOmitted) features.add('reasoning.output_effort_omitted');
  if (summaryOmitted) features.add('reasoning.summary.auto');
  if (budgetOmitted === true) features.add('reasoning.thinking_budget_omitted');
  if (contextCompactionMarkerWithoutState) features.add('responses.context_compaction_marker');
  if (hoistsInstruction) features.add('responses.non_leading_instruction');
  for (const feature of [...imageDetailFeatures(request), ...names.features, ...unknown.features]) features.add(feature);
  const report = mergeFidelityReports(
    fidelityReport(issues),
    analyzeFunctionInputSchemas(profile, functionSchemas),
    analyzeReasoningEffort(request, profile),
    evaluateProviderConstraints(profile, features),
  );
  const degraded = applyProviderDegradations(profile, features, report.issues, policy);
  return { ...degraded, features };
}
