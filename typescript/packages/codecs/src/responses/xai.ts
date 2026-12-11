import {
  applyProviderDegradations,
  FidelityError,
  mergeFidelityReports,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type FidelityPolicy,
  type InputItem,
  type JsonObject,
  type JsonValue,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputItem,
  type ProviderDegradationRule,
  type ProviderEgressContext,
  type ProviderIngressContext,
  type ProviderProfile,
  type ProviderRequestAnalysis,
  type ProviderRequestFeature,
  type ToolDefinition,
} from '@tokedex/core/ir';
import {
  analyzeResponsesRequest,
  createResponsesStreamDecoder,
  decodeResponsesResponse,
  encodeResponsesRequest,
  OPENAI_RESPONSES_PROFILE,
  RESPONSES_DOCUMENT_ISSUE_CODES,
  RESPONSES_FILE_NAME_OMITTED,
  responsesDocumentIssues,
  responsesOmittedFileNameIssues,
  type OpenAiResponsesBody,
  type ResponsesStreamDecoder,
} from './canonical.js';
import { upstreamXaiReasoningId, xaiReasoningReference, xaiReasoningSegmentId } from './xai-origin.js';
import { documentCitationFeatures } from '../shared/anthropic-document.js';
import { unsupportedPdfDetailIssues } from '../shared/file-detail.js';
import { isImageFile } from '../shared/file-name.js';
import { inputParts } from '../shared/input-parts.js';
import { originalImageDetailIssues } from '../shared/original-image-detail.js';

// xAI serves the OpenAI Responses wire with its own differences, observed
// directly against api.x.ai: it rejects custom and namespace tools (a custom
// tool is sent as a function taking one string and its calls mapped back), the
// allowed_tools choice, `metadata` and `background`; it accepts and ignores
// several controls; it never enforces max_output_tokens as a hard cap; and its
// encrypted reasoning is readable only by xAI. This layer prepares a request
// for that wire and hands the rest to the OpenAI Responses codec, whose report
// codes it keeps for the behaviour the two share.

// A control xAI refuses, or one whose loss changes the answer, is a
// degradation on a feature the catalogue can admit: strict refuses it and
// best effort drops and reports it.
type Drop = {
  readonly feature: ProviderRequestFeature;
  readonly code: `provider.degradation.${'xai' | 'openai'}.${string}`;
  readonly path: string;
  readonly label: string;
  readonly reason: string;
  readonly semantic: 'advisory' | 'operational';
  readonly action: 'omit' | 'approximate';
  readonly target: string;
};

const DROPS = {
  // xAI shares the Responses wire, so its drop reports as OpenAI's does, and
  // a Group with Azure and xAI members reports one code.
  foreignState: {
    feature: 'xai.foreign_reasoning_state', code: 'provider.degradation.openai.foreign_reasoning_state_dropped', path: '$.input',
    label: 'another provider\'s encrypted reasoning or compaction state', semantic: 'operational', action: 'omit', target: 'provider_history_without_reasoning',
    reason: 'xAI can read only its own encrypted reasoning, so best-effort routing omits another provider\'s state.',
  },
  metadata: {
    feature: 'xai.metadata', code: 'provider.degradation.xai.metadata_omitted', path: '$.metadata',
    label: 'request metadata', semantic: 'advisory', action: 'omit', target: 'provider_default',
    reason: 'xAI Responses refuses the metadata field, so it is not sent.',
  },
  summary: {
    feature: 'xai.reasoning_summary', code: 'provider.degradation.xai.reasoning_summary_detailed', path: '$.reasoning.summary',
    label: 'reasoning summary level', semantic: 'advisory', action: 'approximate', target: 'xai.detailed_summary',
    reason: 'xAI Responses always returns a detailed reasoning summary.',
  },
  promptCacheOptions: {
    feature: 'xai.prompt_cache_options', code: 'provider.degradation.xai.prompt_cache_options_omitted', path: '$.promptCache',
    label: 'prompt cache retention or explicit cache options', semantic: 'advisory', action: 'omit', target: 'provider_default',
    reason: 'xAI Responses takes a prompt cache key but no retention or explicit cache options.',
  },
} as const satisfies Readonly<Record<string, Drop>>;

const XAI_DEGRADATIONS: readonly ProviderDegradationRule[] = Object.values(DROPS).map((drop) => ({
  code: drop.code,
  when: { all: [drop.feature] },
  path: drop.path,
  feature: drop.label,
  action: drop.action,
  semantic: drop.semantic,
  source: drop.feature,
  target: drop.target,
  reason: drop.reason,
}));

// A control xAI accepts and then ignores is sent as it came, with a native
// disclosure that does not refuse a strict request. `store` is the exception
// that is rewritten: the router keeps xAI stateless.
type Notice = {
  readonly code: `provider.xai.${string}`;
  readonly path: string;
  readonly label: string;
  readonly reason: string;
};

const NOTICES = {
  maxOutputTokens: {
    code: 'provider.xai.max_output_tokens_not_enforced', path: '$.maxOutputTokens', label: 'maximum output tokens',
    reason: 'xAI accepts max_output_tokens but does not hold a response to it as a hard cap.',
  },
  verbosity: {
    code: 'provider.xai.text_verbosity_ignored', path: '$.text.verbosity', label: 'text verbosity',
    reason: 'xAI Responses accepts text.verbosity but ignores it.',
  },
  truncation: {
    code: 'provider.xai.truncation_ignored', path: '$.truncation', label: 'automatic truncation',
    reason: 'xAI Responses accepts truncation but never truncates.',
  },
  safetyIdentifier: {
    code: 'provider.xai.safety_identifier_ignored', path: '$.providerOptions.openai.safetyIdentifier', label: 'safety identifier',
    reason: 'xAI Responses accepts safety_identifier but ignores it.',
  },
  maxToolCalls: {
    code: 'provider.xai.max_tool_calls_ignored', path: '$.maxToolCalls', label: 'maximum tool calls',
    reason: 'xAI Responses accepts max_tool_calls but ignores it.',
  },
  logprobs: {
    code: 'provider.xai.logprobs_ignored', path: '$.logprobs', label: 'token log probabilities',
    reason: 'xAI Responses accepts logprob requests but returns no log probabilities.',
  },
  serviceTier: {
    code: 'provider.xai.service_tier_ignored', path: '$.serviceTier', label: 'flex or auto service tier',
    reason: 'xAI accepts the flex and auto tiers and serves both on its default tier.',
  },
  store: {
    code: 'provider.xai.store_sent_false', path: '$.store', label: 'response storage',
    reason: 'The router keeps xAI responses stateless and sends store false; xAI also answers store true with store false on a zero-retention account.',
  },
  reasoningState: {
    code: 'provider.xai.reasoning_state_withheld', path: '$.include', label: 'encrypted reasoning',
    reason: 'xAI returns encrypted reasoning whether or not it is asked for; the router passes it on only to a request whose include names reasoning.encrypted_content, so without it the model does not see its earlier reasoning on the next turn.',
  },
  documentTool: {
    code: 'provider.xai.document_tool_calls_reported', path: '$.input', label: 'xAI\'s own document tool',
    reason: 'xAI may read an attached file with a document tool of its own and returns that call in its output. The call is xAI\'s, never one for the caller to answer, so the router leaves it out of the output and reports it in the response\'s xai.responses metadata.',
  },
  streamObfuscation: {
    code: 'provider.xai.stream_obfuscation_ignored', path: '$.streamOptions.includeObfuscation', label: 'stream obfuscation',
    reason: 'xAI Responses accepts stream_options.include_obfuscation but never adds obfuscation to its stream events.',
  },
} as const satisfies Readonly<Record<string, Notice>>;

export const XAI_RESPONSES_PROFILE: ProviderProfile = {
  ...OPENAI_RESPONSES_PROFILE,
  id: 'xai-responses',
  provider: 'xai',
  capabilities: { ...OPENAI_RESPONSES_PROFILE.capabilities, hosted_tools: 'unsupported', state: 'unsupported' },
  // xAI's Responses wire takes none (a reviewed live probe on 1 Dec turned grok-4.3's reasoning off
  // with it); which efforts a model admits is its deployment's catalogue domain.
  reasoningEffort: { named: ['none', 'low', 'medium', 'high', 'xhigh'] },
  degradations: [...(OPENAI_RESPONSES_PROFILE.degradations ?? []), ...XAI_DEGRADATIONS],
};

const SUPPORTED_INPUT_ITEMS = new Set<InputItem['type']>(['message', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output']);
const FOREIGN_STATE_ITEMS = new Set<InputItem['type']>(['compaction', 'context_compaction']);
const SUPPORTED_INCLUDES = new Set<string>(['reasoning.encrypted_content', 'message.output_text.logprobs']);

export function encryptedReasoningRequested(request: CanonicalResponseRequest): boolean {
  return request.include?.includes('reasoning.encrypted_content') === true;
}

function refusal(path: string, feature: string, reason: string): FidelityIssue {
  return { code: 'provider.fidelity.xai.unsupported', path, feature, fidelity: 'unsupported', reason };
}

function noticeIssue(notice: Notice): FidelityIssue {
  return { code: notice.code, path: notice.path, feature: notice.label, fidelity: 'native', reason: notice.reason };
}

function dropIssue(drop: Drop): FidelityIssue {
  return { code: drop.code, path: drop.path, feature: drop.label, fidelity: 'unsupported', reason: drop.reason };
}

// Any state but xAI's is foreign, an OpenAI item reference included: xAI
// can read none of it.
function foreignState(item: InputItem): boolean {
  if (FOREIGN_STATE_ITEMS.has(item.type)) return true;
  if (item.type !== 'reasoning' || xaiReasoningReference(item)) return false;
  const state = item.providerState?.[0];
  if (state !== undefined) return state.type !== 'xai.reasoning';
  return typeof item.encryptedContent === 'string' && item.encryptedContent.length > 0;
}

// Wire keys a raw extension could otherwise send past the typed checks below.
// Each is dropped, sent with its notice, or refused (this layer reads it only
// typed); every other key is sent as it came.
type Governed = { readonly drop: Drop } | { readonly notice: Notice; readonly strip?: true } | 'refuse';

const EXTENSION_GOVERNED: Readonly<Record<'$' | '$.reasoning' | '$.text', Readonly<Record<string, Governed>>>> = {
  '$': {
    metadata: { drop: DROPS.metadata },
    prompt_cache_retention: { drop: DROPS.promptCacheOptions },
    prompt_cache_options: { drop: DROPS.promptCacheOptions },
    max_output_tokens: { notice: NOTICES.maxOutputTokens },
    truncation: { notice: NOTICES.truncation },
    safety_identifier: { notice: NOTICES.safetyIdentifier },
    max_tool_calls: { notice: NOTICES.maxToolCalls },
    top_logprobs: { notice: NOTICES.logprobs },
    store: { notice: NOTICES.store, strip: true },
    ...Object.fromEntries([
      'background', 'prompt', 'conversation', 'previous_response_id', 'modalities', 'audio', 'include', 'input',
      'tools', 'tool_choice', 'reasoning', 'text', 'stream_options', 'prompt_cache_key', 'service_tier',
    ].map((key) => [key, 'refuse' as const])),
  },
  '$.reasoning': Object.fromEntries(['summary', 'context', 'mode', 'effort', 'budget_tokens'].map((key) => [key, 'refuse' as const])),
  '$.text': { verbosity: { notice: NOTICES.verbosity }, format: 'refuse' },
};

type ExtensionCarrier = { readonly extensions?: Readonly<Record<string, JsonObject>> };

/** The carrier with its `openai.responses` extension keys governed as the typed fields are. */
function guardedExtension<Carrier extends ExtensionCarrier>(
  carrier: Carrier,
  path: keyof typeof EXTENSION_GOVERNED,
  drop: (entry: Drop) => void,
  notice: (entry: Notice) => void,
  issues: FidelityIssue[],
): Carrier {
  const extension = carrier.extensions?.['openai.responses'];
  if (extension === undefined) return carrier;
  const governed = EXTENSION_GOVERNED[path];
  const kept: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(extension)) {
    const rule = Object.prototype.hasOwnProperty.call(governed, key) ? governed[key] : undefined;
    if (rule === undefined) kept[key] = value;
    else if (rule === 'refuse') issues.push(refusal(`${path}.extensions.openai.responses.${key}`, `raw ${key} extension`, 'xAI Responses takes this control only as a typed field, where its xAI differences are applied.'));
    else if ('drop' in rule) drop(rule.drop);
    else {
      notice(rule.notice);
      if (rule.strip !== true) kept[key] = value;
    }
  }
  const { ['openai.responses']: _openai, ...others } = carrier.extensions ?? {};
  const extensions = Object.keys(kept).length > 0 ? { ...others, ['openai.responses']: kept } : others;
  const { extensions: _extensions, ...rest } = carrier;
  return (Object.keys(extensions).length > 0 ? { ...rest, extensions } : rest) as Carrier;
}

// A custom tool's single string rides this function argument.
const CUSTOM_TOOL_INPUT = 'input';

/** The custom tool names a request declares, which its decoders map back. */
export function xaiCustomToolNames(request: CanonicalResponseRequest): ReadonlySet<string> {
  return new Set((request.tools ?? []).flatMap((tool) => tool.type === 'custom' ? [tool.name] : []));
}

function customToolAsFunction(tool: Extract<ToolDefinition, { type: 'custom' }>): ToolDefinition {
  return {
    type: 'function',
    name: tool.name,
    ...(tool.description != null ? { description: tool.description } : {}),
    parameters: {
      type: 'object',
      properties: {
        [CUSTOM_TOOL_INPUT]: {
          type: 'string',
          // As on Chat, the format is told to the model, not enforced.
          ...(tool.format != null ? { description: `Input constrained by the caller's custom format: ${JSON.stringify(tool.format)}` } : {}),
        },
      },
      required: [CUSTOM_TOOL_INPUT],
      additionalProperties: false,
    },
  };
}

function customToolInput(argumentsJson: string, name: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(argumentsJson === '' ? '{}' : argumentsJson); } catch { throw new TypeError(`custom tool ${name} call arguments are not JSON`); }
  const value = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>)[CUSTOM_TOOL_INPUT] : undefined;
  if (typeof value !== 'string' || Object.keys(parsed as object).length !== 1) throw new TypeError(`custom tool ${name} call arguments are not a single string`);
  return value;
}

interface Prepared {
  readonly request: CanonicalResponseRequest;
  readonly issues: readonly FidelityIssue[];
  readonly features: ReadonlySet<ProviderRequestFeature>;
}

/**
 * The request the OpenAI Responses codec encodes for xAI: refusals named,
 * refused controls dropped and reported, ignored ones disclosed, xAI's own reasoning state turned
 * back into the wire's encrypted_content (always with a summary array),
 * any other provider's state removed and reported, and encrypted reasoning
 * always asked for, since some models return it unasked.
 */
export function prepareXaiResponsesRequest(request: CanonicalResponseRequest): Prepared {
  const issues: FidelityIssue[] = [];
  const features = new Set<ProviderRequestFeature>();
  const drop = (entry: Drop): void => {
    if (features.has(entry.feature)) return;
    features.add(entry.feature);
    issues.push(dropIssue(entry));
  };
  const notices = new Set<string>();
  const notice = (entry: Notice): void => {
    if (notices.has(entry.code)) return;
    notices.add(entry.code);
    issues.push(noticeIssue(entry));
  };
  let next: { -readonly [Key in keyof CanonicalResponseRequest]: CanonicalResponseRequest[Key] } = { ...request };

  if (request.background === true) issues.push(refusal('$.background', 'background response', 'xAI Responses refuses background responses.'));
  if (request.prompt != null) issues.push(refusal('$.prompt', 'stored prompt template', 'xAI Responses has no stored prompt templates.'));
  if (request.conversation != null) issues.push(refusal('$.conversation', 'stored conversation', 'xAI Responses has no stored conversations.'));
  if (request.previousResponseId != null) issues.push(refusal('$.previousResponseId', 'previous response chaining', 'The router keeps xAI conversations stateless; history is replayed in full.'));
  if (request.modalities != null && request.modalities.some((modality) => modality !== 'text')) issues.push(refusal('$.modalities', 'audio output', 'xAI Responses returns text only.'));
  if (request.audio != null) issues.push(refusal('$.audio', 'audio output', 'xAI Responses returns text only.'));
  if (request.reasoning?.context != null) issues.push(refusal('$.reasoning.context', 'reasoning context control', 'xAI Responses has no reasoning context control.'));
  if (request.reasoning?.mode != null && request.reasoning.mode !== 'standard') issues.push(refusal('$.reasoning.mode', `reasoning mode ${request.reasoning.mode}`, 'xAI Responses has no reasoning modes.'));
  (request.include ?? []).forEach((value, index) => {
    if (!SUPPORTED_INCLUDES.has(value)) issues.push(refusal(`$.include[${index}]`, `include ${value}`, 'xAI Responses has no hosted tool results to include.'));
  });
  const toolNames = new Set<string>();
  (request.tools ?? []).forEach((tool, index) => {
    if (tool.type !== 'function' && tool.type !== 'custom') {
      issues.push(refusal(`$.tools[${index}]`, `${tool.type} tool`, 'xAI Responses here serves function tools, and custom tools as functions taking one string; it rejects namespace and hosted tools.'));
      return;
    }
    // A custom tool's calls come back as function calls, told apart by name.
    if (toolNames.has(tool.name)) issues.push(refusal(`$.tools[${index}].name`, 'tool name declared twice', 'xAI tells a custom tool\'s calls from a function\'s by name alone.'));
    toolNames.add(tool.name);
  });
  if (request.tools?.some((tool) => tool.type === 'custom') === true) {
    next.tools = request.tools.map((tool) => tool.type === 'custom' ? customToolAsFunction(tool) : tool);
  }
  const choice = request.toolChoice;
  if (choice != null && typeof choice === 'object' && choice.type !== 'function') {
    if (choice.type === 'custom') next.toolChoice = { type: 'function', name: choice.name };
    else issues.push(refusal('$.toolChoice', `${choice.type} tool choice`, 'xAI Responses accepts auto, none, required or one named function.'));
  }
  // xAI refuses tool_choice auto and the parallel-call switch on a request
  // that declares no tools, whether the list is empty or absent, and accepts
  // an empty list without them (a reviewed live probe on 2026-12-03). Codex's
  // compaction request sends exactly that: an empty list, auto and the switch.
  // With nothing to call, auto and the switch say nothing, so they are left
  // out. Any other choice is forwarded for xAI to judge.
  if ((request.tools ?? []).length === 0) {
    const { parallelToolCalls: _parallel, ...rest } = next;
    next = rest;
    if (next.toolChoice === 'auto') {
      const { toolChoice: _choice, ...withoutChoice } = next;
      next = withoutChoice;
    }
  }

  if (Array.isArray(request.input)) {
    const input: InputItem[] = [];
    request.input.forEach((item, index) => {
      if (!SUPPORTED_INPUT_ITEMS.has(item.type) && !FOREIGN_STATE_ITEMS.has(item.type)) {
        issues.push(refusal(`$.input[${index}]`, `${item.type} item`, 'xAI Responses here replays messages, reasoning and function calls only.'));
        return;
      }
      if (item.type === 'custom_tool_call') {
        const { input: value, type: _type, ...call } = item;
        input.push({ ...call, type: 'function_call', arguments: JSON.stringify({ [CUSTOM_TOOL_INPUT]: value }) } as InputItem);
        return;
      }
      if (item.type === 'custom_tool_call_output') {
        input.push({ ...item, type: 'function_call_output' } as InputItem);
        return;
      }
      if (foreignState(item)) {
        drop(DROPS.foreignState);
        return;
      }
      if (item.type === 'reasoning') {
        const state = item.providerState?.[0];
        const { providerState: _state, encryptedContent: _encrypted, ...rest } = item;
        if (state?.type === 'xai.reasoning') {
          input.push({ ...rest, ...(rest.id !== undefined ? { id: upstreamXaiReasoningId(rest.id) } : {}), encryptedContent: state.encryptedContent });
        } else if (xaiReasoningReference(item)) {
          // xAI resolves no id without storage, and its own id is optional.
          const { id: _id, idSource: _idSource, ...summaryOnly } = rest;
          input.push(summaryOnly);
        } else input.push(rest);
        return;
      }
      input.push(item);
    });
    next.input = input;
  }

  if (request.metadata != null) {
    drop(DROPS.metadata);
    delete next.metadata;
  }
  if (request.maxOutputTokens != null) notice(NOTICES.maxOutputTokens);
  if (request.text?.verbosity != null) notice(NOTICES.verbosity);
  if (request.reasoning != null) {
    if (request.reasoning.summary === 'concise' || request.reasoning.summary === null) drop(DROPS.summary);
    const { summary: _summary, ...reasoning } = request.reasoning;
    next.reasoning = reasoning;
  }
  if (request.truncation === 'auto') notice(NOTICES.truncation);
  if (request.providerOptions?.openai?.safetyIdentifier != null) notice(NOTICES.safetyIdentifier);
  if (request.maxToolCalls != null) notice(NOTICES.maxToolCalls);
  if (request.logprobs?.enabled === true || request.include?.includes('message.output_text.logprobs') === true) notice(NOTICES.logprobs);
  if (request.serviceTier === 'flex' || request.serviceTier === 'auto') notice(NOTICES.serviceTier);
  if (request.promptCache != null) {
    const { key, retention, mode, ttl } = request.promptCache;
    if (retention != null || mode != null || ttl != null) drop(DROPS.promptCacheOptions);
    if (key == null) delete next.promptCache;
    else next.promptCache = { key };
  }
  if (request.store === true) notice(NOTICES.store);
  const document = inputParts(request).find(({ part }) => part.type === 'input_file' && !isImageFile(part));
  if (document !== undefined) notice({ ...NOTICES.documentTool, path: document.path });
  next.store = false;
  if (request.background === false) delete next.background;
  next = guardedExtension(next, '$', drop, notice, issues);
  if (next.reasoning != null) next.reasoning = guardedExtension(next.reasoning, '$.reasoning', drop, notice, issues);
  if (next.text != null) next.text = guardedExtension(next.text, '$.text', drop, notice, issues);
  if (request.streamOptions?.includeObfuscation === true) notice(NOTICES.streamObfuscation);
  if (!encryptedReasoningRequested(request)) {
    notice(NOTICES.reasoningState);
    next.include = [...(next.include ?? []), 'reasoning.encrypted_content'];
  }
  return { request: next, issues, features };
}

export function analyzeXaiResponsesRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = XAI_RESPONSES_PROFILE,
  policy: FidelityPolicy = 'strict',
): ProviderRequestAnalysis {
  const prepared = prepareXaiResponsesRequest(request);
  const issues = [
    ...prepared.issues.map((issue) => issue.fidelity === 'native' ? { ...issue, providerProfileId: profile.id } : issue),
    ...originalImageDetailIssues(request, 'xAI Responses'),
    ...unsupportedPdfDetailIssues(request, 'xAI Responses'),
    // At the caller's paths: the prepared request may have dropped items.
    ...responsesOmittedFileNameIssues(request),
    ...responsesDocumentIssues(request),
    // Best effort tells the model a grammar the string function can't enforce; strict refuses it.
    ...(policy === 'strict' ? (request.tools ?? []).flatMap((tool, index) => tool.type === 'custom' && tool.format != null && tool.format.type !== 'text'
      ? [refusal(`$.tools[${index}].format`, 'custom tool grammar', 'A function taking one string cannot enforce a custom tool grammar.')] : []) : []),
  ];
  const own = applyProviderDegradations(profile, new Set([...prepared.features, ...documentCitationFeatures(request)]), issues, policy);
  const analyzed = analyzeResponsesRequest(prepared.request, profile, policy);
  // The caller-path copies above replace these; the merge recomputes fidelity from the issues.
  const shared = {
    ...analyzed,
    issues: analyzed.issues.filter((issue) => issue.code !== RESPONSES_FILE_NAME_OMITTED && !RESPONSES_DOCUMENT_ISSUE_CODES.has(issue.code ?? '')),
    degradations: analyzed.degradations.filter((degradation) => !RESPONSES_DOCUMENT_ISSUE_CODES.has(degradation.code)),
  };
  return { ...mergeFidelityReports(own, shared), features: new Set([...prepared.features, ...shared.features]) };
}

export function encodeXaiResponsesRequest(request: CanonicalResponseRequest, context: ProviderEgressContext): OpenAiResponsesBody {
  const report = analyzeXaiResponsesRequest(request, context.profile, context.fidelity.policy);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues, 'request');
  return encodeResponsesRequest(prepareXaiResponsesRequest(request).request, context, 'base64-with-mime-type');
}

/** Whether the request asked for encrypted reasoning, which xAI returns either way. */
export type XaiIngressContext = ProviderIngressContext & { readonly reasoningStateRequested: boolean };

/** The response extension that keeps what xAI returned beside the canonical output. */
const XAI_RESPONSE_EXTENSION = 'xai.responses';

type ServerSideCall = Extract<OutputItem, { type: 'custom_tool_call' }>;

/**
 * xAI runs some tools itself, such as pdf_browse when it reads an attached
 * file, and returns their calls in its output as custom tool calls. The router
 * sends every caller custom tool to xAI as a function, so a custom tool call
 * on xAI's wire is always one xAI has already run and never one for the
 * caller to answer: it leaves the output, and the response keeps it in its
 * xAI metadata. A buffered response can also hold what the tool read (the
 * page text and image) as a reasoning item named after the call, which is no
 * reasoning of the model's: it leaves with its call, as the call's output.
 */
function serverSideCall(item: OutputItem): item is ServerSideCall {
  return item.type === 'custom_tool_call';
}

/** The id of the reasoning item that carries a server-side call's output: tco_ for the call's ctc_. */
function serverSideOutputId(callItemId: string): string | undefined {
  return callItemId.startsWith('ctc_') ? `tco_${callItemId.slice('ctc_'.length)}` : undefined;
}

function serverSideCallRecord(call: ServerSideCall, output: OutputItem | undefined): JsonObject {
  return {
    id: call.id, callId: call.callId, name: call.name, input: call.input,
    ...(call.status !== undefined ? { status: call.status } : {}),
    ...(output?.type === 'reasoning' ? { output: output.content.map((part) => part.text).join('') } : {}),
  };
}

/**
 * Each reasoning item's id, counted in output order among the items xAI gave
 * the same id; the stream sees them in that order too.
 */
function reasoningSegments(): (nativeId: string) => string {
  const seen = new Map<string, number>();
  return (nativeId) => {
    const segment = (seen.get(nativeId) ?? 0) + 1;
    seen.set(nativeId, segment);
    return xaiReasoningSegmentId(nativeId, segment);
  };
}

/**
 * A reasoning item takes its xAI id and its encrypted content becomes xAI
 * state, so neither is ever mistaken for OpenAI's.
 */
function withXaiState(item: OutputItem, context: XaiIngressContext, id: string | undefined): OutputItem {
  if (item.type !== 'reasoning') return item;
  const marked = id !== undefined ? { ...item, id } : item;
  const { encryptedContent, ...rest } = marked;
  if (typeof encryptedContent !== 'string' || encryptedContent.length === 0 || !context.reasoningStateRequested) return rest;
  return { ...rest, providerState: [{ type: 'xai.reasoning', encryptedContent }] };
}

/** A completed function call to a declared custom tool, as the custom call it stands for. */
function withCustomCall(item: OutputItem, customToolNames: ReadonlySet<string> | undefined): OutputItem {
  if (item.type !== 'function_call' || customToolNames?.has(item.name) !== true) return item;
  const { arguments: args, argumentsMalformed: _malformed, providerState: _state, type: _type, ...call } = item;
  return { ...call, type: 'custom_tool_call', input: customToolInput(args, item.name) } as OutputItem;
}

function decodedOutput(item: OutputItem, context: XaiIngressContext, reasoningId: string | undefined): OutputItem {
  return withCustomCall(withXaiState(item, context, reasoningId), context.customToolNames);
}

function decodedResponse(response: CanonicalResponse, context: XaiIngressContext): CanonicalResponse {
  const calls = response.output.filter(serverSideCall);
  const outputOf = (call: ServerSideCall) => response.output.find((item) => item.type === 'reasoning' && item.id !== undefined && item.id === serverSideOutputId(call.id));
  const callOutputs = new Set(calls.map(outputOf));
  const segment = reasoningSegments();
  const output = response.output.filter((item) => !serverSideCall(item) && !callOutputs.has(item)).map((item) => (
    decodedOutput(item, context, item.type === 'reasoning' && item.id !== undefined ? segment(item.id) : undefined)
  ));
  if (calls.length === 0) return { ...response, output };
  // The wire ended on a tool call only if the caller has one to answer.
  const callerCalls = output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call');
  const termination = response.termination?.reason === 'tool_calls' && !callerCalls ? { ...response.termination, reason: 'stop' as const } : response.termination;
  return {
    ...response,
    output,
    ...(termination !== undefined ? { termination } : {}),
    extensions: {
      ...response.extensions,
      [XAI_RESPONSE_EXTENSION]: { ...response.extensions?.[XAI_RESPONSE_EXTENSION], serverSideToolCalls: calls.map((call) => serverSideCallRecord(call, outputOf(call))) },
    },
  };
}

export function decodeXaiResponsesResponse(raw: unknown, context: XaiIngressContext): ModelInvocationResult {
  const result = decodeResponsesResponse(raw, context);
  return { ...result, responses: result.responses.map((response) => decodedResponse(response, context)) };
}

type StreamState = {
  /** xAI's own tool calls and their outputs, which leave the stream, by item id and output index. */
  readonly serverSideIds: Set<string>;
  readonly serverSideIndexes: number[];
  /** Each reasoning item's xAI id and canonical id, by its output index once those calls have left. */
  readonly reasoning: Map<number, { readonly nativeId: string; readonly id: string }>;
  readonly segment: (nativeId: string) => string;
  readonly customCalls: Set<string>;
};

type StreamEvent = ModelStreamEvent['event'];

function withEvent(packet: ModelStreamEvent, event: Record<string, unknown>): ModelStreamEvent {
  return { ...packet, event } as unknown as ModelStreamEvent;
}

function outputIndexOf(event: StreamEvent): number | undefined {
  return 'outputIndex' in event && typeof event.outputIndex === 'number' ? event.outputIndex : undefined;
}

/** An item of xAI's own tool activity leaves the stream, and every later item moves up one place. */
function leftStream(state: StreamState, id: string, index: number | undefined): readonly ModelStreamEvent[] {
  state.serverSideIds.add(id);
  if (index !== undefined && !state.serverSideIndexes.includes(index)) state.serverSideIndexes.push(index);
  return [];
}

/** The event at its place in the output once xAI's own tool calls have left it. */
function moved(packet: ModelStreamEvent, state: StreamState): ModelStreamEvent {
  const index = outputIndexOf(packet.event);
  const removed = index === undefined ? 0 : state.serverSideIndexes.filter((at) => at < index).length;
  return removed === 0 ? packet : withEvent(packet, { ...packet.event, outputIndex: index! - removed });
}

function decodedEvents(raw: ModelStreamEvent, state: StreamState, context: XaiIngressContext): readonly ModelStreamEvent[] {
  if (raw.event.type === 'invocation.completed') {
    const event = raw.event;
    return [withEvent(raw, { ...event, result: { ...event.result, responses: event.result.responses.map((response) => decodedResponse(response, context)) } })];
  }
  if (raw.event.type === 'response.output_item.added' || raw.event.type === 'response.output_item.done') {
    const item = raw.event.item;
    if (serverSideCall(item)) {
      const output = serverSideOutputId(item.id);
      if (output !== undefined) state.serverSideIds.add(output);
      return leftStream(state, item.id, raw.event.outputIndex);
    }
    if (item.type === 'reasoning' && item.id !== undefined && state.serverSideIds.has(item.id)) return leftStream(state, item.id, raw.event.outputIndex);
  }
  // Only xAI's own tool calls carry custom input on xAI's wire; a caller's
  // custom input is made below, from its function's arguments.
  if (raw.event.type === 'response.custom_tool_call_input.delta' || raw.event.type === 'response.custom_tool_call_input.done') {
    return leftStream(state, raw.event.itemId, raw.event.outputIndex);
  }
  if ('itemId' in raw.event && typeof raw.event.itemId === 'string' && state.serverSideIds.has(raw.event.itemId)) return [];
  const packet = moved(raw, state);
  const event = packet.event;
  if ((event.type === 'response.output_item.added' || event.type === 'response.output_item.done') && event.item.type === 'reasoning' && event.item.id !== undefined) {
    let reasoning = state.reasoning.get(event.outputIndex);
    if (reasoning === undefined) {
      reasoning = { nativeId: event.item.id, id: state.segment(event.item.id) };
      state.reasoning.set(event.outputIndex, reasoning);
    }
    return [withEvent(packet, { ...event, item: decodedOutput(event.item, context, reasoning.id) })];
  }
  if ('itemId' in event && typeof event.itemId === 'string') {
    const index = outputIndexOf(event);
    const reasoning = index === undefined ? undefined : state.reasoning.get(index);
    if (reasoning !== undefined && reasoning.nativeId === event.itemId) return [withEvent(packet, { ...event, itemId: reasoning.id })];
  }
  if (event.type === 'response.output_item.added' && event.item.type === 'function_call' && context.customToolNames?.has(event.item.name) === true) {
    state.customCalls.add(event.item.id);
    const { arguments: _args, argumentsMalformed: _malformed, providerState: _state, type: _type, ...call } = event.item;
    return [withEvent(packet, { ...event, item: { ...call, type: 'custom_tool_call', input: '' } })];
  }
  // The function arguments only wrap the custom input, so it is sent whole
  // once they are complete.
  if (event.type === 'response.function_call_arguments.delta' && state.customCalls.has(event.itemId)) return [];
  if (event.type === 'response.function_call_arguments.done' && state.customCalls.has(event.itemId)) {
    const { name, value, type: _type, ...rest } = event;
    const input = customToolInput(value ?? '', name ?? '(unnamed)');
    return [
      ...(input === '' ? [] : [withEvent(packet, { ...rest, type: 'response.custom_tool_call_input.delta', delta: input })]),
      withEvent(packet, { ...rest, type: 'response.custom_tool_call_input.done', value: input }),
    ];
  }
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
    return [withEvent(packet, { ...event, item: decodedOutput(event.item, context, undefined) })];
  }
  if ('response' in event && event.type.startsWith('response.') && event.response !== undefined) {
    return [withEvent(packet, { ...event, response: decodedResponse(event.response, context) })];
  }
  return [packet];
}

/**
 * The OpenAI Responses stream decoder with xAI state attached to the
 * reasoning item itself, never as a detached replay-state event: the item's
 * done event and the terminal response both carry it. xAI's own tool calls,
 * and their outputs, leave the stream as they leave the terminal response.
 */
export function createXaiResponsesStreamDecoder(context: XaiIngressContext): ResponsesStreamDecoder {
  const inner = createResponsesStreamDecoder(context);
  const state: StreamState = { serverSideIds: new Set(), serverSideIndexes: [], reasoning: new Map(), segment: reasoningSegments(), customCalls: new Set() };
  // One wire event can become two (a custom call's input delta and done), or
  // none (xAI's own tool call), so the decoder numbers its own events rather
  // than keeping the wire's.
  let sequenceNumber = 0;
  const numbered = (packet: ModelStreamEvent): ModelStreamEvent => (
    packet.event.type === 'invocation.completed' ? packet : withEvent(packet, { ...packet.event, sequenceNumber: sequenceNumber++ })
  );
  return {
    decode: (raw) => inner.decode(raw).flatMap((packet) => decodedEvents(packet, state, context)).map(numbered),
    finish: () => inner.finish().flatMap((packet) => decodedEvents(packet, state, context)).map(numbered),
  };
}
