// Amazon Bedrock's Converse API (`POST /model/{modelId}/converse` and
// `/converse-stream`) as a provider dialect.
//
// Converse is Bedrock's model-agnostic wire: one request shape for every
// model, with `system` beside alternating `user` and `assistant` messages of
// typed content blocks. The model id rides the path, so the body has none.
//
// v1 carries text, inline images, function tools and reasoning. Best effort
// drops a prompt-cache hint or breakpoint, an Anthropic beta, request metadata
// and a context-management edit, and moves a later instruction into the user
// turn beside it; each is reported. Everything else is refused under every
// fidelity policy: structured output, documents, remote images, and the
// sampling controls Converse has no field for.
//
// Reasoning comes back as `reasoningContent` blocks: signed text, or opaque
// redacted bytes. Both are replayed unmodified, as AWS asks, through their
// own replay states (`bedrock.reasoning`, `bedrock.redacted_reasoning`). AWS
// binds a signature to the messages before it, so a turn with signed
// reasoning keeps its message and block boundaries. Same-role turns are
// merged only when no signed reasoning is involved.
//
// Two request features are per model, not dialect-wide: a named tool choice
// and a tool result's `status`. They are reviewed wire facts
// (`ConverseWire`), and without them a request that needs either is refused.
import {
  applyProviderDegradations,
  CanonicalStreamAccumulator,
  FidelityError,
  ProviderReplayStateSchema,
  canonicalJson,
  createCanonicalIdGenerator,
  normalizeProviderUsage,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
  type FidelityIssue,
  type FidelityPolicy,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputItem,
  type ProviderEgressContext,
  type ProviderIngressContext,
  type ProviderProfile,
  type ProviderReplayState,
  type ProviderRequestAnalysis,
  type ProviderRequestFeature,
  type Termination,
  type Usage,
} from '@tokedex/core/ir';
import { foreignAnthropicBetaDegradation, foreignAnthropicBetaIssue, hasForeignAnthropicBetas, hasOtherAnthropicOptions } from '../shared/foreign-anthropic-beta.js';
import { foreignCacheBreakpointDegradation, foreignCacheBreakpointIssue, hasForeignCacheBreakpoints } from '../shared/foreign-cache-breakpoint.js';
import { imageDetailDegradation, imageDetailFeatures, imageDetailIssues, originalImageDetailIssues } from '../shared/image-detail.js';
import { messageNameDegradation, omittedMessageNames } from '../shared/message-name.js';
import { asksFor, unsentFieldIssues } from '../shared/request-fields.js';
import { omittedItemStatusIssues } from '../shared/item-status.js';
import { omittedStrictTools, signedReasoningIssues, strictToolDegradation } from '../shared/strict-schema.js';
import { UNKNOWN_FIELDS_EXTENSION, unknownFieldDegradation, unknownFieldIssues } from '../shared/unknown-fields.js';
import { namesCaller } from '../shared/tool-caller.js';
import { analyzedConversation, carriedConversation, conversationDetailDegradation, type ConversationPlaces } from '../shared/conversation-details.js';
import { finite as number, object, string } from '../shared/wire.js';
import { responseStatus } from '../shared/termination.js';
import { carriesContent } from '../shared/unknown-event.js';
import { CONVERSE_PLACES, UnknownMembers } from '../shared/unknown-members.js';

export type ConverseBody = Readonly<Record<string, unknown>>;

/**
 * Reviewed per-model Converse facts. Each is off unless a deployment's
 * reviewed wire record turns it on.
 */
export interface ConverseWire {
  /** The model takes `toolChoice: {tool: {name}}`. */
  readonly namedToolChoice?: boolean;
  /** The model takes a tool result's `status`, so an error result can say so. */
  readonly toolResultStatus?: boolean;
}

const PROVIDER = 'amazon-bedrock';
const TARGET = 'Converse';

const PROMPT_CACHE_HINT_OMITTED = 'provider.degradation.bedrock.prompt_cache_hint_omitted';
const PUBLIC_BETA_OMITTED = 'provider.degradation.bedrock.public_beta_omitted';
const CACHE_CONTROL_OMITTED = 'provider.degradation.bedrock.cache_control_omitted';
const REQUEST_METADATA_OMITTED = 'provider.degradation.bedrock.request_metadata_omitted';
const CONTEXT_MANAGEMENT_NOOP = 'provider.degradation.bedrock.context_management_noop';
const IMAGE_DETAIL_OMITTED = ['provider.degradation.bedrock.image_detail_omitted', 'Converse has no image detail level, so the provider chooses the resolution.'] as const;
const MESSAGE_NAME_OMITTED = ['provider.degradation.bedrock.message_name_omitted', TARGET] as const;
const STRICT_TOOLS_OMITTED = ['provider.degradation.bedrock.strict_tool_schema_omitted', 'Converse strict tool schemas are not carried in v1, so a call may not match the schema.'] as const;
const INSTRUCTION_HOISTED = 'provider.degradation.bedrock.non_leading_instruction_hoisted';

// ── Request ─────────────────────────────────────────────────────────────

// Canonical request fields Converse has no carrier for. Each is refused when
// set, except for the values that ask for nothing.
const UNCARRIED: readonly (keyof CanonicalResponseRequest)[] = [
  'background', 'conversation', 'previousResponseId', 'prompt', 'store', 'truncation', 'serviceTier', 'modalities', 'audio', 'bestOf', 'echo', 'suffix', 'maxToolCalls',
  'logitBias', 'user', 'seed', 'frequencyPenalty', 'presencePenalty', 'topK', 'logprobs',
];
const REASONS: Partial<Record<keyof CanonicalResponseRequest, string>> = {
  seed: 'Converse has no seed.',
  frequencyPenalty: 'Converse has no frequency penalty.',
  presencePenalty: 'Converse has no presence penalty.',
  topK: 'Converse has no portable top-k; it is a model-specific field.',
  logprobs: 'Converse returns no token logprobs.',
  logitBias: 'Converse has no logit bias.',
  serviceTier: 'Converse service tiers are not carried in v1.',
};
const IMAGE_FORMATS: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' };

type Role = 'user' | 'assistant';
// One Converse message under construction. `turn` is the canonical assistant
// message id its assistant blocks came from; `signed` marks signed reasoning.
interface Message { role: Role; content: Record<string, unknown>[]; turn?: string | undefined; signed: boolean }

// Own entries only: a wire or canonical string such as "constructor" must
// never resolve to an inherited member.
function own<Value>(map: Readonly<Record<string, Value>>, key: string): Value | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

class Issues {
  readonly list: FidelityIssue[] = [];
  add(path: string, feature: string, reason: string, code?: string): void {
    this.list.push({ ...(code !== undefined ? { code } : {}), path, feature, fidelity: 'unsupported', reason });
  }
}

function textOf(parts: readonly { readonly text: string }[]): string {
  return parts.map((part) => part.text).join('');
}

function image(part: Extract<InputContentPart, { type: 'input_image' }>, path: string, issues: Issues): Record<string, unknown> | undefined {
  if (part.source.type !== 'base64') {
    issues.add(`${path}.source`, `${part.source.type} image source`, 'Converse takes inline image bytes only in v1.');
    return undefined;
  }
  const format = own(IMAGE_FORMATS, part.source.mediaType);
  if (format === undefined) {
    issues.add(`${path}.source.mediaType`, `${part.source.mediaType} image`, 'Converse takes png, jpeg, gif and webp images.');
    return undefined;
  }
  return { image: { format, source: { bytes: part.source.data } } };
}

function userBlocks(content: string | readonly InputContentPart[], path: string, issues: Issues, images = true): Record<string, unknown>[] {
  if (typeof content === 'string') return [{ text: content }];
  return content.flatMap((part, index) => {
    const at = `${path}[${index}]`;
    if (part.type === 'input_text') return [{ text: part.text }];
    if (part.type === 'input_image' && images) {
      const block = image(part, at, issues);
      return block === undefined ? [] : [block];
    }
    issues.add(at, `${part.type} content`, images ? 'Converse v1 takes text and inline images.' : 'Converse takes text only here.');
    return [];
  });
}

// The reasoning block a replayed reasoning item becomes: only Bedrock's own
// signed or redacted reasoning has a Converse form.
function reasoningBlock(item: Extract<InputItem, { type: 'reasoning' }>, path: string, issues: Issues): Record<string, unknown> | undefined {
  const state = item.providerState?.[0];
  if (item.encryptedContent != null) issues.add(`${path}.encryptedContent`, 'encrypted reasoning', 'Converse cannot read another provider\'s encrypted reasoning.');
  if (item.summary.length > 0) issues.add(`${path}.summary`, 'reasoning summary', 'Converse has no reasoning summary carrier.');
  if (item.content.some((part) => part.providerState !== undefined)) issues.add(`${path}.content`, 'content-level reasoning state', 'Converse reasoning state is per block.');
  if (state?.type === 'bedrock.reasoning') return { reasoningContent: { reasoningText: { text: textOf(item.content), signature: state.signature } } };
  if (state?.type === 'bedrock.redacted_reasoning') {
    if (item.content.length > 0) issues.add(`${path}.content`, 'redacted reasoning with visible text', 'Redacted reasoning carries opaque bytes only.');
    return { reasoningContent: { redactedContent: state.data } };
  }
  issues.add(
    `${path}${state === undefined ? '' : '.providerState'}`,
    state === undefined ? 'unsigned reasoning replay' : `${state.type} reasoning state`,
    state === undefined
      ? 'Converse replays only reasoning it signed; unsigned reasoning text has no Converse form.'
      : 'Converse cannot replay another provider\'s signed reasoning.',
    'provider.fidelity.bedrock.foreign_reasoning_replay',
  );
  return undefined;
}

function toolResult(item: Extract<InputItem, { type: 'function_call_output' }>, path: string, issues: Issues, wire: ConverseWire): Record<string, unknown> {
  const uncarried = 'Converse tool results carry an id, content and status only.';
  if (item.namespace !== undefined) issues.add(`${path}.namespace`, 'tool result namespace', uncarried);
  if (namesCaller(item)) issues.add(`${path}.caller`, 'tool result caller', uncarried);
  if (item.isError === true && wire.toolResultStatus !== true) {
    issues.add(`${path}.isError`, 'tool result error status', 'This model\'s reviewed Converse wire record does not take a tool result status, so the error flag cannot be sent; it is refused rather than dropped.');
  }
  // Tool-result images are model-gated on Converse; v1 sends text only.
  const content = typeof item.output === 'string' ? [{ text: item.output }] : userBlocks(item.output, `${path}.output`, issues, false);
  return { toolResult: { toolUseId: item.callId, content, ...(item.isError === true ? { status: 'error' } : {}) } };
}

function toolUse(item: Extract<InputItem, { type: 'function_call' }>, path: string, issues: Issues): Record<string, unknown> | undefined {
  if (item.namespace !== undefined || namesCaller(item) || item.providerState !== undefined) issues.add(path, 'function call metadata or replay state', 'Converse tool calls carry an id, name and input only.');
  let input: unknown;
  try { input = item.arguments === '' ? {} : JSON.parse(item.arguments); } catch { input = undefined; }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    issues.add(`${path}.arguments`, 'tool call arguments that are not a JSON object', 'Converse tool input is a JSON object.');
    return undefined;
  }
  return { toolUse: { toolUseId: item.callId, name: item.name, input } };
}

function hasSigned(item: InputItem): boolean {
  return item.type === 'reasoning' && (item.providerState?.[0]?.type === 'bedrock.reasoning' || item.providerState?.[0]?.type === 'bedrock.redacted_reasoning');
}

interface Built { readonly body: Record<string, unknown>; readonly features: Set<ProviderRequestFeature> }

function build(request: CanonicalResponseRequest, profile: ProviderProfile, wire: ConverseWire, issues: Issues): Built {
  const features = new Set<ProviderRequestFeature>();
  for (const key of Object.keys(request)) {
    const setting = UNCARRIED.find((each) => each === key);
    if (setting !== undefined && asksFor(request, setting)) issues.add(`$.${key}`, key, own(REASONS, key) ?? `Converse has no carrier for ${key}.`);
  }
  const foreign = (node: Pick<CanonicalResponseRequest, 'extensions'>) => Object.keys(node.extensions ?? {}).some((dialect) => dialect !== 'openai.responses' && dialect !== UNKNOWN_FIELDS_EXTENSION);
  if (foreign(request)) issues.add('$.extensions', 'request extensions', 'Converse has no carrier for wire extensions.');
  const unknown = unknownFieldIssues(request, profile, 'bedrock.converse', TARGET);
  for (const feature of unknown.features) features.add(feature);
  issues.list.push(...unknown.issues, ...omittedItemStatusIssues(request, 'provider.bedrock.item_status_omitted', TARGET));
  for (const [key, options] of Object.entries(request.providerOptions ?? {})) {
    if (Object.keys(options).length === 0 || key === 'anthropic' && !hasOtherAnthropicOptions(request)) continue;
    issues.add(`$.providerOptions.${key}`, `${key} provider options`, 'Converse v1 takes no native provider options.');
  }
  if (request.streamOptions?.includeUsage === false) issues.add('$.streamOptions.includeUsage', 'usage left out of the stream', 'Converse always ends a stream with its usage.');
  if (request.streamOptions?.includeObfuscation === true) issues.add('$.streamOptions.includeObfuscation', 'stream obfuscation', 'Converse has no stream obfuscation.');
  if (asksFor(request, 'candidateCount')) issues.add('$.candidateCount', 'several candidates', 'Converse returns one candidate.');
  if (request.parallelToolCalls === false) issues.add('$.parallelToolCalls', 'serial tool calls', 'Converse has no control over parallel tool calls.');
  // A hint or a reasoning control whose every member is null asks for nothing.
  if (request.promptCache != null) {
    features.add('prompt_cache.transport_hint');
    issues.add('$.promptCache', 'promptCache', 'Converse prompt caching (cachePoint) is not carried in v1.', PROMPT_CACHE_HINT_OMITTED);
  }
  if (hasForeignAnthropicBetas(request)) {
    features.add('request.anthropic_beta');
    issues.list.push(foreignAnthropicBetaIssue(PUBLIC_BETA_OMITTED, TARGET));
  }
  if (hasForeignCacheBreakpoints(request)) {
    features.add('prompt_cache.breakpoint');
    issues.list.push(foreignCacheBreakpointIssue(CACHE_CONTROL_OMITTED, TARGET));
  }
  issues.list.push(...originalImageDetailIssues(request, TARGET), ...imageDetailIssues(request, ...IMAGE_DETAIL_OMITTED));
  for (const feature of imageDetailFeatures(request)) features.add(feature);
  const names = omittedMessageNames(request, ...MESSAGE_NAME_OMITTED);
  issues.list.push(...names.issues);
  for (const feature of names.features) features.add(feature);
  if (request.metadata != null) {
    features.add('request.metadata');
    issues.add('$.metadata', 'metadata', 'Converse request metadata is not carried in v1.', REQUEST_METADATA_OMITTED);
  }
  if (asksFor(request, 'contextManagement')) {
    features.add('request.context_management');
    issues.add('$.contextManagement', 'contextManagement', 'Converse has no context-management edits.', CONTEXT_MANAGEMENT_NOOP);
  }
  if (request.reasoning != null) {
    issues.add('$.reasoning', 'reasoning control', 'Converse has no portable reasoning control; each model takes its own fields.', 'provider.fidelity.bedrock.reasoning_control');
  }
  const include = request.include ?? [];
  if (include.some((entry) => entry !== 'reasoning.encrypted_content')) issues.add('$.include', 'response include', 'Converse returns no optional response parts.');
  issues.list.push(...signedReasoningIssues(include.includes('reasoning.encrypted_content'), 'provider.bedrock.reasoning_state_in_signatures', TARGET));
  const format = request.text?.format;
  if (format != null && format.type !== 'text') issues.add('$.text.format', 'structured output', 'Converse structured output is not carried in v1.');
  if (request.text?.verbosity != null) issues.add('$.text.verbosity', 'text verbosity', 'Converse has no verbosity control.');

  const system: Record<string, unknown>[] = [];
  const messages: Message[] = [];
  let conversationStarted = false;
  let toolHistory = false;
  // Instructions met inside the conversation. Each becomes text in the user
  // turn beside it: the next one, after its tool results, or the one an
  // assistant turn is about to follow.
  const laterInstructions: Record<string, unknown>[] = [];
  let hoisted = false;
  const placeInstructions = (at: string): void => {
    for (const block of laterInstructions.splice(0)) push('user', block, at);
  };
  const push = (role: Role, block: Record<string, unknown>, at: string, turn?: string, signed = false): void => {
    if (role === 'assistant' && messages.at(-1)?.role === 'user') placeInstructions(at);
    const last = messages.at(-1);
    if (last !== undefined && last.role === role) {
      // A signed turn keeps its boundaries: two assistant turns are merged
      // only when neither carries signed reasoning.
      if (role === 'assistant' && last.turn !== turn && (last.signed || signed)) {
        issues.add(at, 'adjacent assistant turns with signed reasoning', 'Converse needs alternating roles, and merging these turns would change the history a reasoning signature is bound to.', 'provider.fidelity.bedrock.signed_turn_boundary');
      }
      last.content.push(block);
      last.signed ||= signed;
      return;
    }
    messages.push({ role, content: [block], turn, signed });
  };
  const systemText = (content: string | readonly InputContentPart[], at: string): void => {
    const blocks = userBlocks(content, `${at}.content`, issues, false);
    if (!conversationStarted) {
      system.push(...blocks);
      return;
    }
    hoisted = true;
    laterInstructions.push(...blocks.filter((block) => String(block['text']).trim() !== ''));
  };

  const { instructions } = request;
  if (typeof instructions === 'string') system.push({ text: instructions });
  const items = (list: unknown, root: string) => Array.isArray(list) ? (list as readonly InputItem[]).map((item, index) => ({ item, at: `${root}[${index}]` })) : [];
  const history = [
    ...items(instructions, '$.instructions'),
    ...typeof request.input === 'string' ? [{ item: { type: 'message' as const, role: 'user' as const, content: request.input }, at: '$.input' }] : items(request.input, '$.input'),
  ];
  if (typeof request.input !== 'string' && !Array.isArray(request.input)) issues.add('$.input', (request.input as { readonly type: string }).type, 'Converse takes messages.');
  history.forEach(({ item, at }) => {
    if (item.type === 'message') {
      if (item.role === 'system' || item.role === 'developer') { systemText(item.content, at); return; }
      conversationStarted = true;
      if (item.role === 'user') {
        placeInstructions(at);
        for (const block of userBlocks(item.content, `${at}.content`, issues)) push('user', block, at);
        return;
      }
      const turn = item.role === 'assistant' ? item.assistantMessageId : undefined;
      const parts = typeof item.content === 'string' ? [{ type: 'output_text' as const, text: item.content, annotations: [] }] : item.content;
      parts.forEach((part, partIndex) => {
        if (part.type === 'output_text' && part.providerState !== undefined) {
          issues.add(`${at}.content[${partIndex}].providerState`, `${part.providerState[0]?.type ?? 'unknown'} text replay state`, 'Converse text blocks carry no replay state, and another provider\'s cannot be dropped silently.', 'provider.fidelity.bedrock.foreign_reasoning_replay');
        } else if (part.type === 'output_text' && part.annotations.length === 0 && part.logprobs === undefined) {
          // Converse refuses blank text, which an agent sends beside a tool call.
          if (part.text.trim() !== '') push('assistant', { text: part.text }, at, turn);
        }
        else issues.add(`${at}.content[${partIndex}]`, `assistant ${part.type} content`, 'Converse replays assistant text without annotations.');
      });
      return;
    }
    conversationStarted = true;
    if (item.type === 'reasoning') {
      const block = reasoningBlock(item, at, issues);
      if (block !== undefined) push('assistant', block, at, item.assistantMessageId, hasSigned(item));
      return;
    }
    if (item.type === 'function_call') {
      toolHistory = true;
      const block = toolUse(item, at, issues);
      if (block !== undefined) push('assistant', block, at, item.assistantMessageId);
      return;
    }
    if (item.type === 'function_call_output') {
      toolHistory = true;
      push('user', toolResult(item, at, issues, wire), at);
      return;
    }
    issues.add(at, `${item.type} item`, 'Converse v1 carries messages, reasoning, function calls and their results.');
  });
  // A trailing assistant turn is a prefill, which a user turn would end, so
  // an instruction after it goes with the system text.
  if (messages.at(-1)?.role === 'user') placeInstructions('$.input');
  system.push(...laterInstructions);
  if (hoisted) {
    features.add('responses.non_leading_instruction');
    issues.add('$.input', 'non-leading system or developer instruction', 'Converse takes system content before the conversation only, so a later instruction is sent as text in the adjacent user turn.', INSTRUCTION_HOISTED);
  }

  const body: Record<string, unknown> = {
    messages: messages.map(({ role, content }) => ({ role, content })),
    ...(system.length > 0 ? { system } : {}),
  };
  const inference: Record<string, unknown> = {};
  if (request.maxOutputTokens != null) {
    if (!Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens < 1) issues.add('$.maxOutputTokens', 'output token limit', 'Converse takes a positive integer maxTokens.');
    inference['maxTokens'] = request.maxOutputTokens;
  }
  if (request.temperature != null) inference['temperature'] = request.temperature;
  if (request.topP != null) inference['topP'] = request.topP;
  if (request.stop != null) {
    const stop = typeof request.stop === 'string' ? [request.stop] : request.stop;
    if (stop.length > 0) inference['stopSequences'] = stop;
  }
  if (Object.keys(inference).length > 0) body['inferenceConfig'] = inference;

  const functions = (request.tools ?? []).flatMap((tool, index) => {
    const at = `$.tools[${index}]`;
    if (tool.type !== 'function') {
      issues.add(at, `${tool.type} tool`, 'Converse v1 takes function tools only.');
      return [];
    }
    if (foreign(tool)) issues.add(`${at}.extensions`, 'tool extensions', 'Converse has no carrier for wire extensions.');
    // Converse's ToolInputSchema is a JSON schema whose top level is an object.
    // An omitted schema gets the empty object schema; an explicit null is a
    // schema Converse has no form for.
    if (tool.parameters === null) issues.add(`${at}.parameters`, 'null tool input schema', 'Converse tool input schemas are JSON objects; omit the schema instead of sending null.', 'provider.tool_schema.input_schema_non_null_required');
    else if (tool.parameters !== undefined && tool.parameters['type'] !== 'object') issues.add(`${at}.parameters`, 'tool input schema that is not an object schema', 'Converse tool input schemas must have a top-level "type": "object".');
    return [{ toolSpec: { name: tool.name, ...(tool.description != null ? { description: tool.description } : {}), inputSchema: { json: tool.parameters ?? { type: 'object', properties: {} } } } }];
  });
  const strict = omittedStrictTools(request, ...STRICT_TOOLS_OMITTED);
  issues.list.push(...strict.issues);
  for (const feature of strict.features) features.add(feature);
  issues.list.push(...unsentFieldIssues(request, 'bedrock.converse', [...UNCARRIED, 'include'], issues.list));
  const choice = request.toolChoice;
  if (choice === 'none') {
    features.add('tool_choice.none');
    issues.add('$.toolChoice', 'tool choice none', 'Converse has no tool choice "none", and omitting the tools would change what the model may do; it is refused under every policy.', 'provider.fidelity.bedrock.tool_choice_none');
  }
  if (functions.length > 0 || (request.tools?.length ?? 0) > 0) {
    let toolChoice: Record<string, unknown> | undefined;
    if (choice == null || choice === 'auto') features.add('tool_choice.auto');
    else if (choice === 'required') { features.add('tool_choice.required'); toolChoice = { any: {} }; }
    else if (typeof choice === 'object' && choice.type === 'function') {
      features.add('tool_choice.named');
      if (wire.namedToolChoice !== true) issues.add('$.toolChoice', 'named tool choice', 'This model\'s reviewed Converse wire record does not take a named tool choice.', 'provider.fidelity.bedrock.named_tool_choice');
      toolChoice = { tool: { name: choice.name } };
    } else if (choice !== 'none') issues.add('$.toolChoice', 'tool choice', 'Converse takes auto, any (required) or a named function tool.');
    body['toolConfig'] = { tools: functions, ...(toolChoice !== undefined ? { toolChoice } : {}) };
  } else {
    if (choice != null && choice !== 'auto' && choice !== 'none') issues.add('$.toolChoice', 'tool choice without tools', 'There are no tools to choose from.');
    if (toolHistory) issues.add('$.tools', 'tool history without tools', 'Converse requires the tool definitions whenever the history holds tool calls or results.');
  }
  return { body, features };
}

// Converse refuses a past call or result in a request that declares no tools.
const PLACES: ConversationPlaces = { dialect: 'bedrock.converse', citations: () => false, textToolResults: true, toolHistoryNeedsTools: true };

export function analyzeConverseRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = BEDROCK_CONVERSE_PROFILE,
  policy: FidelityPolicy = 'strict',
  wire: ConverseWire = {},
): ProviderRequestAnalysis {
  return analyzedConversation(request, profile, policy, PLACES, (carried) => {
    const issues = new Issues();
    const { features } = build(carried, profile, wire, issues);
    const providerProfileId = profile.id;
    return { ...applyProviderDegradations(profile, features, issues.list.map((issue) => ({ ...issue, providerProfileId })), policy), features };
  });
}

/** The Converse body for a request; the model id and stream choice ride the path. */
export function encodeConverseRequest(request: CanonicalResponseRequest, context: ProviderEgressContext, wire: ConverseWire = {}): ConverseBody {
  const issues = new Issues();
  const { body, features } = build(carriedConversation(request, context.profile, context.fidelity.policy, PLACES), context.profile, wire, issues);
  const report = applyProviderDegradations(context.profile, features, issues.list, context.fidelity.policy);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues);
  return body;
}

// ── Response ────────────────────────────────────────────────────────────

const STOP_REASONS: Readonly<Record<string, Termination['reason']>> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  tool_use: 'tool_calls',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  guardrail_intervened: 'content_filter',
  content_filtered: 'content_filter',
};
// Converse's own report that what the model wrote is not a valid response.
const MALFORMED = new Set(['malformed_model_output', 'malformed_tool_use']);

function termination(native: unknown, path: string): Termination {
  const reason = string(native, path);
  if (MALFORMED.has(reason)) throw new TypeError(`${path}: Converse reported ${reason}`);
  return { reason: own(STOP_REASONS, reason) ?? 'unknown', nativeReason: reason };
}

function count(raw: unknown, path: string, required: boolean): number | undefined {
  if (raw === undefined || raw === null) {
    if (required) throw new TypeError(`${path}: expected a token count`);
    return undefined;
  }
  const n = number(raw);
  if (n === undefined || !Number.isInteger(n) || n < 0) throw new TypeError(`${path}: expected a non-negative integer`);
  return n;
}

// Converse counts cache reads and writes apart from `inputTokens`, and its
// `totalTokens` includes both; normalization checks that total.
function usage(value: unknown, profile: ProviderProfile, path: string): Usage | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = object(value, path);
  return normalizeProviderUsage({
    inputTokens: count(raw['inputTokens'], `${path}.inputTokens`, true),
    outputTokens: count(raw['outputTokens'], `${path}.outputTokens`, true),
    totalTokens: count(raw['totalTokens'], `${path}.totalTokens`, true),
    cachedTokens: count(raw['cacheReadInputTokens'], `${path}.cacheReadInputTokens`, false),
    cacheWriteTokens: count(raw['cacheWriteInputTokens'], `${path}.cacheWriteInputTokens`, false),
  }, profile, path);
}

// A client tool use may name its type, and AWS's Claude models do; only
// `tool_use` is one. A server tool use (`server_tool_use`) or any other type
// is refused.
function assertClientToolUse(use: Record<string, unknown>, at: string): void {
  if (use['type'] !== undefined && use['type'] !== 'tool_use') throw new TypeError(`${at}.type: unsupported Converse tool use ${JSON.stringify(use['type'])}`);
}

function replayState<State extends ProviderReplayState>(state: State, path: string): State {
  if (!ProviderReplayStateSchema.safeParse(state).success) throw new TypeError(`${path}: invalid ${state.type} replay state`);
  return state;
}

function toolInput(raw: unknown, path: string): string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`${path}: expected a JSON object`);
  return JSON.stringify(raw);
}

export function decodeConverseResponse(raw: unknown, context: ProviderIngressContext): ModelInvocationResult {
  const response = object(raw, '$');
  const message = object(object(response['output'], '$.output')['message'], '$.output.message');
  if (message['role'] !== 'assistant') throw new TypeError('$.output.message.role: expected "assistant"');
  const content = message['content'];
  if (!Array.isArray(content)) throw new TypeError('$.output.message.content: expected a list');
  const term = termination(response['stopReason'], '$.stopReason');
  const decodedUsage = usage(response['usage'], context.profile, '$.usage');
  const ids = createCanonicalIdGenerator();
  const assistantMessageId = ids.next('message');
  const callIds = new Set<string>();
  // One canonical item per Converse block, so a replay rebuilds the blocks
  // a reasoning signature is bound to.
  const output: OutputItem[] = content.map((entry, index): OutputItem => {
    const at = `$.output.message.content[${index}]`;
    const block = object(entry, at);
    const keys = Object.keys(block);
    if (keys.length !== 1) throw new TypeError(`${at}: expected exactly one content block member`);
    if (typeof block['text'] === 'string') {
      return { type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: block['text'], annotations: [] }] };
    }
    if (block['toolUse'] !== undefined) {
      const use = object(block['toolUse'], `${at}.toolUse`);
      assertClientToolUse(use, `${at}.toolUse`);
      const callId = string(use['toolUseId'], `${at}.toolUse.toolUseId`);
      if (callIds.has(callId)) throw new TypeError(`${at}.toolUse.toolUseId repeats a tool use id`);
      callIds.add(callId);
      return {
        type: 'function_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed',
        callId, callIdSource: 'provider', name: string(use['name'], `${at}.toolUse.name`), arguments: toolInput(use['input'], `${at}.toolUse.input`),
      };
    }
    if (block['reasoningContent'] !== undefined) {
      const reasoning = object(block['reasoningContent'], `${at}.reasoningContent`);
      if (Object.keys(reasoning).length !== 1) throw new TypeError(`${at}.reasoningContent: expected exactly one member`);
      if (reasoning['redactedContent'] !== undefined) {
        const data = string(reasoning['redactedContent'], `${at}.reasoningContent.redactedContent`);
        return { type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [], summary: [], providerState: [replayState({ type: 'bedrock.redacted_reasoning', data }, at)] };
      }
      const text = object(reasoning['reasoningText'], `${at}.reasoningContent.reasoningText`);
      const signature = text['signature'];
      return {
        type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed',
        content: [{ type: 'reasoning_text', text: string(text['text'], `${at}.reasoningContent.reasoningText.text`) }], summary: [],
        ...(signature === undefined || signature === null ? {} : { providerState: [replayState({ type: 'bedrock.reasoning', signature: string(signature, `${at}.reasoningContent.reasoningText.signature`) }, at)] }),
      };
    }
    throw new TypeError(`${at}: unsupported Converse content block ${JSON.stringify(keys[0])}`);
  });
  const unknown = new UnknownMembers();
  unknown.note(response, CONVERSE_PLACES);
  const canonical = unknown.on({
    id: context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }),
    object: 'response', provider: context.profile.provider,
    model: context.requestModel ?? '', createdAt: Math.floor(Date.now() / 1000),
    status: responseStatus(term), output, ...(decodedUsage === undefined ? {} : { usage: decodedUsage }), termination: term,
  });
  return { responses: [canonical], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
}

// ── Stream ──────────────────────────────────────────────────────────────

export interface ConverseStreamDecoder {
  /**
   * Decodes one ConverseStream event: its `:event-type` and parsed JSON
   * payload. An event name Converse may add later becomes an `opaque` event.
   */
  decode(eventType: string, payload: unknown): readonly ModelStreamEvent[];
  /** Ends the stream once the body is cleanly exhausted. */
  finish(): readonly ModelStreamEvent[];
}

type TextBlock = { readonly kind: 'text'; readonly outputIndex: number; item: Extract<OutputItem, { type: 'message' }>; text: string };
type ReasoningBlock = { readonly kind: 'reasoning'; readonly outputIndex: number; item: Extract<OutputItem, { type: 'reasoning' }>; text: string; signature?: string };
type RedactedBlock = { readonly kind: 'redacted'; readonly outputIndex: number; item: Extract<OutputItem, { type: 'reasoning' }> };
type ToolBlock = { readonly kind: 'tool'; readonly outputIndex: number; item: Extract<OutputItem, { type: 'function_call' }>; input: string };
type Block = TextBlock | ReasoningBlock | RedactedBlock | ToolBlock;

const KNOWN_EVENTS = new Set(['messageStart', 'contentBlockStart', 'contentBlockDelta', 'contentBlockStop', 'messageStop', 'metadata']);

function blockIndex(event: Record<string, unknown>, path: string): number {
  const index = number(event['contentBlockIndex']);
  if (index === undefined || !Number.isInteger(index) || index < 0) throw new TypeError(`${path}.contentBlockIndex: expected a non-negative integer`);
  return index;
}

function only(value: Record<string, unknown>, path: string): string {
  const keys = Object.keys(value);
  if (keys.length !== 1) throw new TypeError(`${path}: expected exactly one member`);
  return keys[0]!;
}

export function createConverseStreamDecoder(context: ProviderIngressContext): ConverseStreamDecoder {
  const accumulator = new CanonicalStreamAccumulator();
  const ids = createCanonicalIdGenerator();
  const assistantMessageId = ids.next('message');
  const open = new Map<number, Block>();
  const closed = new Set<number>();
  const callIds = new Set<string>();
  let responseId = '';
  let sequence = 0;
  let nextOutputIndex = 0;
  let started = false;
  let term: Termination | undefined;
  let finalUsage: Usage | undefined;
  let sawMetadata = false;
  const unknown = new UnknownMembers();
  // Events nobody has named that came before messageStart.
  const early: [eventType: string, payload: unknown][] = [];
  const createdAt = Math.floor(Date.now() / 1000);
  const model = context.requestModel ?? '';

  const wrap = (event: CanonicalStreamEvent): ModelStreamEvent => {
    accumulator.apply(event);
    return { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event };
  };
  const base = () => ({ sequenceNumber: sequence++, responseId });
  const unknownEvent = (eventType: string, payload: unknown): ModelStreamEvent => wrap({
    type: 'opaque', ...base(), dialect: 'bedrock.converse', nativeType: eventType, data: canonicalJson(object(payload, '$')) as JsonObject,
  });
  // Converse numbers blocks from 0 in message order. A block must open at
  // the next index, so canonical order is the provider's block order.
  let nextBlockIndex = 0;
  const fresh = (index: number, path: string): void => {
    if (open.has(index) || closed.has(index)) throw new TypeError(`${path}.contentBlockIndex: block ${index} already started`);
    if (index !== nextBlockIndex) throw new TypeError(`${path}.contentBlockIndex: block ${index} opened before block ${nextBlockIndex}`);
    nextBlockIndex += 1;
  };

  const openText = (index: number, out: ModelStreamEvent[]): TextBlock => {
    const part = { type: 'output_text' as const, text: '', annotations: [] };
    const block: TextBlock = { kind: 'text', outputIndex: nextOutputIndex++, item: { type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'in_progress', role: 'assistant', content: [part] }, text: '' };
    open.set(index, block);
    out.push(wrap({ type: 'response.output_item.added', ...base(), outputIndex: block.outputIndex, item: block.item }));
    out.push(wrap({ type: 'response.content_part.added', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, contentIndex: 0, part }));
    return block;
  };
  const openReasoning = (index: number, out: ModelStreamEvent[]): ReasoningBlock => {
    const part = { type: 'reasoning_text' as const, text: '' };
    const block: ReasoningBlock = { kind: 'reasoning', outputIndex: nextOutputIndex++, item: { type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'in_progress', content: [part], summary: [] }, text: '' };
    open.set(index, block);
    out.push(wrap({ type: 'response.output_item.added', ...base(), outputIndex: block.outputIndex, item: block.item }));
    out.push(wrap({ type: 'response.content_part.added', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, contentIndex: 0, part }));
    return block;
  };

  const close = (index: number, out: ModelStreamEvent[]): void => {
    const block = open.get(index);
    if (block === undefined) throw new TypeError(`$.contentBlockIndex: block ${index} is not open`);
    open.delete(index);
    closed.add(index);
    if (block.kind === 'text') {
      const part = { type: 'output_text' as const, text: block.text, annotations: [] };
      out.push(wrap({ type: 'response.output_text.done', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, contentIndex: 0, text: block.text }));
      out.push(wrap({ type: 'response.content_part.done', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, contentIndex: 0, part }));
      out.push(wrap({ type: 'response.output_item.done', ...base(), outputIndex: block.outputIndex, item: { ...block.item, status: 'completed', content: [part] } }));
      return;
    }
    if (block.kind === 'reasoning') {
      const part = { type: 'reasoning_text' as const, text: block.text };
      out.push(wrap({ type: 'response.reasoning_text.done', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, contentIndex: 0, text: block.text }));
      out.push(wrap({ type: 'response.content_part.done', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, contentIndex: 0, part }));
      const state = block.signature === undefined ? undefined : replayState({ type: 'bedrock.reasoning', signature: block.signature }, '$.delta.reasoningContent.signature');
      if (state !== undefined) out.push(wrap({ type: 'response.provider_replay_state.added', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, state }));
      out.push(wrap({ type: 'response.output_item.done', ...base(), outputIndex: block.outputIndex, item: { ...block.item, status: 'completed', content: [part], ...(state !== undefined ? { providerState: [state] } : {}) } as OutputItem }));
      return;
    }
    if (block.kind === 'redacted') {
      out.push(wrap({ type: 'response.output_item.done', ...base(), outputIndex: block.outputIndex, item: { ...block.item, status: 'completed' } }));
      return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(block.input === '' ? '{}' : block.input); } catch { parsed = undefined; }
    const args = toolInput(parsed, '$.delta.toolUse.input');
    out.push(wrap({ type: 'response.function_call_arguments.done', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, name: block.item.name, value: block.input === '' ? args : block.input }));
    out.push(wrap({ type: 'response.output_item.done', ...base(), outputIndex: block.outputIndex, item: { ...block.item, status: 'completed', arguments: block.input === '' ? args : block.input } }));
  };

  const delta = (event: Record<string, unknown>, out: ModelStreamEvent[]): void => {
    const index = blockIndex(event, '$');
    if (closed.has(index)) throw new TypeError(`$.contentBlockIndex: block ${index} is already stopped`);
    const body = object(event['delta'], '$.delta');
    const kind = only(body, '$.delta');
    let block = open.get(index);
    if (block === undefined && !(kind === 'reasoningContent' && Object.hasOwn(object(body['reasoningContent'], '$.delta.reasoningContent'), 'redactedContent'))) {
      if (kind === 'text' || kind === 'reasoningContent') fresh(index, '$');
    }
    if (kind === 'text') {
      const text = string(body['text'], '$.delta.text');
      block ??= openText(index, out);
      if (block.kind !== 'text') throw new TypeError(`$.delta: text on a ${block.kind} block`);
      block.text += text;
      out.push(wrap({ type: 'response.output_text.delta', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, contentIndex: 0, delta: text }));
      return;
    }
    if (kind === 'toolUse') {
      if (block?.kind !== 'tool') throw new TypeError('$.delta.toolUse: input for no started tool use');
      const input = string(object(body['toolUse'], '$.delta.toolUse')['input'], '$.delta.toolUse.input');
      block.input += input;
      block.item = { ...block.item, arguments: block.input };
      out.push(wrap({ type: 'response.function_call_arguments.delta', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, delta: input }));
      return;
    }
    if (kind === 'reasoningContent') {
      const reasoning = object(body['reasoningContent'], '$.delta.reasoningContent');
      const member = only(reasoning, '$.delta.reasoningContent');
      if (member === 'redactedContent') {
        if (block !== undefined) throw new TypeError('$.delta.reasoningContent.redactedContent: redacted reasoning on an open block');
        fresh(index, '$');
        const state = replayState({ type: 'bedrock.redacted_reasoning', data: string(reasoning['redactedContent'], '$.delta.reasoningContent.redactedContent') }, '$.delta.reasoningContent.redactedContent');
        const redacted: RedactedBlock = { kind: 'redacted', outputIndex: nextOutputIndex++, item: { type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'in_progress', content: [], summary: [], providerState: [state] } };
        open.set(index, redacted);
        out.push(wrap({ type: 'response.output_item.added', ...base(), outputIndex: redacted.outputIndex, item: redacted.item }));
        return;
      }
      block ??= openReasoning(index, out);
      if (block.kind !== 'reasoning') throw new TypeError(`$.delta.reasoningContent: reasoning on a ${block.kind} block`);
      if (member === 'text') {
        if (block.signature !== undefined) throw new TypeError('$.delta.reasoningContent.text: reasoning text after its signature');
        const text = string(reasoning['text'], '$.delta.reasoningContent.text');
        block.text += text;
        out.push(wrap({ type: 'response.reasoning_text.delta', ...base(), itemId: block.item.id, outputIndex: block.outputIndex, contentIndex: 0, delta: text }));
        return;
      }
      if (member === 'signature') {
        if (block.signature !== undefined) throw new TypeError('$.delta.reasoningContent.signature: a second signature');
        block.signature = string(reasoning['signature'], '$.delta.reasoningContent.signature');
        return;
      }
      throw new TypeError(`$.delta.reasoningContent: unsupported member ${JSON.stringify(member)}`);
    }
    throw new TypeError(`$.delta: unsupported Converse delta ${JSON.stringify(kind)}`);
  };

  return {
    decode(eventType, payload) {
      if (!KNOWN_EVENTS.has(eventType)) {
        if (carriesContent('bedrock.converse', eventType)) throw new TypeError(`$: unsupported Converse content event ${JSON.stringify(eventType)}`);
        if (started) return [unknownEvent(eventType, payload)];
        early.push([eventType, payload]);
        return [];
      }
      const event = object(payload, '$');
      if (sawMetadata) throw new TypeError(`$: ${eventType} after metadata`);
      if (eventType !== 'messageStart' && !started) throw new TypeError(`$: ${eventType} before messageStart`);
      if (term !== undefined && eventType !== 'metadata') throw new TypeError(`$: ${eventType} after messageStop`);
      unknown.note(event, CONVERSE_PLACES);
      const out: ModelStreamEvent[] = [];
      switch (eventType) {
        case 'messageStart': {
          if (started) throw new TypeError('$: a second messageStart');
          if (event['role'] !== 'assistant') throw new TypeError('$.role: expected "assistant"');
          started = true;
          responseId = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 });
          out.push(wrap({ type: 'response.created', ...base(), response: { id: responseId, object: 'response', provider: context.profile.provider, model, createdAt, status: 'in_progress', output: [] } }), ...early.splice(0).map((entry) => unknownEvent(...entry)));
          return out;
        }
        case 'contentBlockStart': {
          const index = blockIndex(event, '$');
          fresh(index, '$');
          const start = object(event['start'], '$.start');
          const kind = only(start, '$.start');
          // Only a client tool use has a start event in v1; Converse's
          // other starts (image, toolResult, server tool use) are refused.
          if (kind !== 'toolUse') throw new TypeError(`$.start: unsupported Converse block start ${JSON.stringify(kind)}`);
          const use = object(start['toolUse'], '$.start.toolUse');
          assertClientToolUse(use, '$.start.toolUse');
          const callId = string(use['toolUseId'], '$.start.toolUse.toolUseId');
          if (callIds.has(callId)) throw new TypeError('$.start.toolUse.toolUseId repeats a tool use id');
          callIds.add(callId);
          const block: ToolBlock = {
            kind: 'tool', outputIndex: nextOutputIndex++, input: '',
            item: { type: 'function_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'in_progress', callId, callIdSource: 'provider', name: string(use['name'], '$.start.toolUse.name'), arguments: '' },
          };
          open.set(index, block);
          out.push(wrap({ type: 'response.output_item.added', ...base(), outputIndex: block.outputIndex, item: block.item }));
          return out;
        }
        case 'contentBlockDelta':
          delta(event, out);
          return out;
        case 'contentBlockStop':
          close(blockIndex(event, '$'), out);
          return out;
        case 'messageStop': {
          if (open.size > 0) throw new TypeError('$: messageStop with a content block still open');
          term = termination(event['stopReason'], '$.stopReason');
          return out;
        }
        default: {
          // metadata: the stream's last event, with the usage.
          if (term === undefined) throw new TypeError('$: metadata before messageStop');
          const metrics = object(event['metrics'], '$.metrics');
          const latency = number(metrics['latencyMs']);
          if (latency === undefined || !Number.isInteger(latency) || latency < 0) throw new TypeError('$.metrics.latencyMs: expected a non-negative integer');
          finalUsage = usage(event['usage'], context.profile, '$.usage');
          sawMetadata = true;
          return out;
        }
      }
    },
    finish() {
      // Success needs the whole lifecycle: a stream that ends before its
      // metadata, even at a clean frame boundary, is a failed response.
      if (!started) throw new TypeError('Converse stream ended before messageStart');
      if (term === undefined) throw new TypeError('Converse stream ended before messageStop');
      if (!sawMetadata) throw new TypeError('Converse stream ended before its metadata');
      const response = unknown.on({
        id: responseId, object: 'response', provider: context.profile.provider,
        model, createdAt, completedAt: Math.floor(Date.now() / 1000), status: responseStatus(term), output: accumulator.current()?.output ?? [],
        ...(finalUsage === undefined ? {} : { usage: finalUsage }), termination: term,
      });
      const status = response.status;
      return [wrap({ type: status === 'failed' ? 'response.failed' : status === 'incomplete' ? 'response.incomplete' : 'response.completed', ...base(), response })];
    },
  };
}

export const BEDROCK_CONVERSE_PROFILE: ProviderProfile = {
  id: 'amazon-bedrock-converse-default', provider: PROVIDER, dialect: 'bedrock.converse',
  capabilities: { text: 'native', multimodal: 'native', reasoning: 'lossless_transform', function_tools: 'native', structured_output: 'unsupported', streaming: 'native' },
  usage: { inputTokens: 'cache_exclusive', outputTokens: 'infer_from_total', streaming: 'cumulative' },
  functionInputSchema: { presence: 'optional', nullability: 'non_null', topLevel: 'object' },
  degradations: [{
    code: PROMPT_CACHE_HINT_OMITTED,
    when: { all: ['prompt_cache.transport_hint'] },
    path: '$.promptCache',
    feature: 'prompt cache transport hint',
    action: 'omit',
    semantic: 'advisory',
    source: 'prompt_cache.transport_hint',
    target: 'provider_default',
    reason: 'Converse takes no prompt-cache hint, so the hint is dropped and the request is sent without it.',
  },
  foreignAnthropicBetaDegradation(PUBLIC_BETA_OMITTED, TARGET),
  foreignCacheBreakpointDegradation(CACHE_CONTROL_OMITTED, TARGET),
  imageDetailDegradation(...IMAGE_DETAIL_OMITTED),
  messageNameDegradation(...MESSAGE_NAME_OMITTED),
  strictToolDegradation(...STRICT_TOOLS_OMITTED),
  unknownFieldDegradation('provider.degradation.bedrock.unknown_field_omitted', TARGET),
  conversationDetailDegradation('provider.degradation.bedrock.conversation_detail_omitted', TARGET),
  {
    code: REQUEST_METADATA_OMITTED,
    when: { all: ['request.metadata'] },
    path: '$.metadata',
    feature: 'request metadata',
    action: 'omit',
    semantic: 'advisory',
    source: 'request.metadata',
    target: 'provider_default',
    reason: 'Converse request metadata is not carried, so the label is dropped rather than forwarded.',
  },
  {
    code: CONTEXT_MANAGEMENT_NOOP,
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
    code: INSTRUCTION_HOISTED,
    when: { all: ['responses.non_leading_instruction'] },
    path: '$.input',
    feature: 'non-leading system or developer instruction',
    action: 'approximate',
    semantic: 'operational',
    source: 'responses.non_leading_instruction',
    target: 'bedrock.user_turn',
    reason: 'Converse takes system content before the conversation only, so a later instruction is sent as text in the adjacent user turn.',
  }],
};
