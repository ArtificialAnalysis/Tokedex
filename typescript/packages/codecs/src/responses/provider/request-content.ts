import { failedResultText } from '../../shared/tool-result-error.js';
import {
  type InputContentPart,
  FidelityError,
  type InputItem,
  type ProviderEgressContext,
  type OutputContentPart,
  type JsonValue,
  type Annotation,
  type SummaryTextPart,
} from '@tokedex/core/ir';
import { refuseNonImageInImage } from '../../shared/image-carrier.js';
import { openAiAudioFormat } from '../../shared/audio-format.js';
import { withDocumentContext, isAnthropicCitation } from '../../shared/anthropic-document.js';
import { computerScreenshot, mergeExtension } from '../wire-common.js';
import { xaiReasoningOrigin } from '../xai-origin.js';
import { toolDefinitionToWire } from './request-tools.js';
import { ownFieldsToWire, toWire as genericToWire } from '../../shared/wire.js';
import { RESPONSES_TOOL_CALLER_PROVIDERS } from '../reviewed-responses-facts.generated.js';
import { callerToWire } from '../../shared/tool-caller.js';

/**
 * Code-owned admission for the narrow native Responses cache-breakpoint
 * contract. Direct `encodeResponsesRequest` intentionally does not accept it;
 * only a trusted compiled provider receives this policy.
 */
export interface CompiledResponsesCacheBreakpointPolicy {
  readonly mode: 'explicit';
  readonly ttl: '30m';
  readonly placements: readonly ('message.input_text' | 'message.input_image' | 'function_call_output.input_text')[];
  readonly maxBreakpoints: number;
}

/** How inline file bytes leave: OpenAI takes a data URL, xAI bare base64 beside `mime_type`. */
export type ResponsesInlineFiles = 'data-url' | 'base64-with-mime-type';

function binarySource(
  source: Extract<InputContentPart, { type: 'input_image' | 'input_file' | 'input_audio' }>['source'],
  family: string,
  inlineFiles: ResponsesInlineFiles = 'data-url',
): Record<string, unknown> {
  if (source.type === 'url') return family === 'input_image' ? { image_url: source.url } : { file_url: source.url };
  if (source.type === 'file_id') return { file_id: source.fileId };
  if (family === 'input_image') return { image_url: `data:${source.mediaType};base64,${source.data}` };
  // Bytes of unknown type leave as they arrived.
  if (source.mediaType === 'application/octet-stream') return { file_data: source.data };
  return inlineFiles === 'data-url'
    ? { file_data: `data:${source.mediaType};base64,${source.data}` }
    : { file_data: source.data, mime_type: source.mediaType };
}

/** Responses input_file carries documents; an image file goes as the image it is. */
export function responsesImageFile(part: Extract<InputContentPart, { type: 'input_file' }>): Extract<InputContentPart, { type: 'input_image' }> | undefined {
  const mediaType = part.source.mediaType?.trim().toLowerCase();
  if (!mediaType?.startsWith('image/')) return undefined;
  return {
    type: 'input_image',
    source: part.source.type === 'base64' ? { ...part.source, mediaType } : part.source,
    ...(part.detail != null ? { detail: part.detail } : {}),
    ...(part.promptCacheBreakpoint !== undefined ? { promptCacheBreakpoint: part.promptCacheBreakpoint } : {}),
    ...(part.extensions !== undefined ? { extensions: part.extensions } : {}),
  };
}

function inputPart(
  part: InputContentPart,
  path: string,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  inlineFiles?: ResponsesInlineFiles,
): unknown {
  // Without a compiled cache policy a breakpoint is dropped here; the request
  // analysis reports it.
  switch (part.type) {
    case 'input_text': return mergeExtension({
      type: 'input_text', text: part.text,
      ...(part.promptCacheBreakpoint !== undefined && cachePolicy !== undefined ? { prompt_cache_breakpoint: { mode: cachePolicy.mode } } : {}),
    }, part, path);
    case 'input_image': refuseNonImageInImage(part.source, path); return mergeExtension({
      type: 'input_image', ...binarySource(part.source, part.type), ...(part.detail != null ? { detail: part.detail } : {}),
      ...(part.promptCacheBreakpoint !== undefined && cachePolicy !== undefined ? { prompt_cache_breakpoint: { mode: cachePolicy.mode } } : {}),
    }, part, path);
    case 'input_file': {
      const image = responsesImageFile(part);
      if (image !== undefined) return inputPart(image, path, cachePolicy, inlineFiles);
      // OpenAI and xAI take a name only beside inline bytes, and require one
      // there. OpenAI also takes the PDF rendering detail.
      return mergeExtension({
        type: 'input_file', ...binarySource(part.source, part.type, inlineFiles),
        ...(part.source.type === 'base64' ? { filename: part.filename || 'file' } : {}),
        ...(inlineFiles !== 'base64-with-mime-type' && part.detail != null ? { detail: part.detail } : {}),
      }, part, path);
    }
    case 'input_audio': {
      if (part.source.type !== 'base64') throw new FidelityError([{ path, feature: 'non-base64 input audio', fidelity: 'unsupported' }]);
      return mergeExtension({ type: 'input_audio', input_audio: { data: part.source.data, format: openAiAudioFormat(part) } }, part, path);
    }
    case 'input_video': throw new FidelityError([{ path, feature: 'input_video', fidelity: 'unsupported' }]);
  }
}

// A Messages document's context goes just before it as text; the request
// analysis reports that.
function encodedInputParts(
  parts: readonly InputContentPart[],
  path: string,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  inlineFiles?: ResponsesInlineFiles,
): unknown[] {
  return withDocumentContext(parts, (part, index) => inputPart(part, `${path}[${index}]`, cachePolicy, inlineFiles), (text) => ({ type: 'input_text', text }));
}

// A message and a custom tool call go to every Responses host with their status.
// The other items' goes only where the published contract takes it back, and only
// if it says something: an item is taken as completed unless it says otherwise.
const ALWAYS_WITH_STATUS: ReadonlySet<InputItem['type']> = new Set(['message', 'custom_tool_call', 'custom_tool_call_output']);

export function takesItemStatus(item: InputItem, provider: string): boolean {
  return ALWAYS_WITH_STATUS.has(item.type) || RESPONSES_TOOL_CALLER_PROVIDERS.has(provider);
}

function sendsItemStatus(item: InputItem & { readonly status?: unknown }, provider: string): boolean {
  return ALWAYS_WITH_STATUS.has(item.type) || (item.status !== 'completed' && takesItemStatus(item, provider));
}

export function carriesNoReasoning(item: InputItem): boolean {
  return item.type === 'reasoning'
    && (item.id === undefined || item.idSource === 'router')
    && item.summary.length === 0
    && item.content.every((part) => part.text === '')
    && item.encryptedContent == null
    && (item.providerState ?? []).length === 0;
}

export function inputItem(
  item: InputItem,
  index: number,
  context?: ProviderEgressContext,
  cachePolicy?: CompiledResponsesCacheBreakpointPolicy,
  inlineFiles?: ResponsesInlineFiles,
): unknown {
  const path = `$.input[${index}]`;
  const providerId = item.type !== 'item_reference' && item.id !== undefined && item.idSource !== 'router' ? { id: item.id } : {};
  if (item.type === 'message') {
    return mergeExtension({
      type: 'message', role: item.role,
      content: typeof item.content === 'string' ? item.content : item.role === 'assistant' ? item.content.map((part, partIndex) => outputPart(part, `${path}.content[${partIndex}]`)) : encodedInputParts(item.content, `${path}.content`, cachePolicy, inlineFiles),
      ...providerId,
      ...(item.role === 'assistant' && item.status !== undefined ? { status: item.status } : {}),
      ...(item.role === 'assistant' && item.phase != null ? { phase: item.phase } : {}),
    }, item, path);
  }
  if (xaiReasoningOrigin(item) && !(item.type === 'reasoning' && item.providerState?.[0]?.type === 'xai.reasoning')) {
    throw new FidelityError([{
      code: 'provider.fidelity.openai.foreign_reasoning_state', path, feature: 'xAI reasoning reference', fidelity: 'unsupported',
      reason: 'The item refers to reasoning xAI returned; OpenAI Responses is never sent its id.',
    }]);
  }
  if (item.type === 'reasoning' && item.providerState?.[0]?.type === 'minimax.thinking') {
    throw new FidelityError([{
      code: 'provider.fidelity.openai.foreign_reasoning_state', path: `${path}.providerState`, feature: 'MiniMax signed reasoning', fidelity: 'unsupported',
      reason: 'OpenAI Responses cannot interpret or replay MiniMax signed thinking.',
    }]);
  }
  if (item.type === 'reasoning' && (item.providerState?.[0]?.type === 'bedrock.reasoning' || item.providerState?.[0]?.type === 'bedrock.redacted_reasoning')) {
    throw new FidelityError([{
      code: 'provider.fidelity.openai.foreign_reasoning_state', path: `${path}.providerState`, feature: 'Bedrock signed reasoning', fidelity: 'unsupported',
      reason: 'OpenAI Responses cannot interpret or replay Bedrock Converse signed reasoning.',
    }]);
  }
  if (item.type === 'reasoning' && item.providerState?.[0]?.type === 'xai.reasoning') {
    throw new FidelityError([{
      code: 'provider.fidelity.openai.foreign_reasoning_state', path: `${path}.providerState`, feature: 'xAI encrypted reasoning', fidelity: 'unsupported',
      reason: 'The item carries xAI encrypted reasoning, which only xAI can read; OpenAI Responses is never sent it.',
    }]);
  }
  const status = 'status' in item && item.status !== undefined && (context === undefined || sendsItemStatus(item, context.profile.provider)) ? { status: item.status } : {};
  if (item.type === 'reasoning') return mergeExtension({ type: 'reasoning', ...providerId, ...status, summary: item.summary.map((part, partIndex) => outputPart(part, `${path}.summary[${partIndex}]`)), ...(item.content.length > 0 ? { content: item.content.map((part, partIndex) => outputPart(part, `${path}.content[${partIndex}]`)) } : {}), ...(item.encryptedContent != null ? { encrypted_content: item.encryptedContent } : {}) }, item, path);
  // Which call or program made this one: a program resumes only if its result names it.
  const caller = callerToWire(item);
  if (item.type === 'function_call') return mergeExtension({ type: 'function_call', ...providerId, ...status, call_id: item.callId, name: item.name, ...(item.namespace !== undefined ? { namespace: item.namespace } : {}), ...caller, arguments: item.arguments }, item, path);
  if (item.type === 'function_call_output') {
    const failed = item.isError === true;
    return mergeExtension({ type: 'function_call_output', ...providerId, ...status, call_id: item.callId, ...(item.namespace !== undefined ? { ...(item.name !== undefined ? { name: item.name } : {}), namespace: item.namespace } : {}), ...caller, output: typeof item.output === 'string' ? failed ? failedResultText(item.output) : item.output : [...(failed ? [{ type: 'input_text', text: 'Error:' }] : []), ...encodedInputParts(item.output, `${path}.output`, cachePolicy, inlineFiles)] }, item, path);
  }
  if (item.type === 'item_reference') return mergeExtension({ type: 'item_reference', id: item.id }, item, path);
  if (item.type === 'custom_tool_call') return mergeExtension({ type: 'custom_tool_call', ...providerId, ...status, call_id: item.callId, name: item.name, ...(item.namespace !== undefined ? { namespace: item.namespace } : {}), ...caller, input: item.input }, item, path);
  if (item.type === 'custom_tool_call_output') return mergeExtension({ type: 'custom_tool_call_output', ...providerId, ...status, call_id: item.callId, ...caller, output: typeof item.output === 'string' ? item.output : encodedInputParts(item.output, `${path}.output`, cachePolicy, inlineFiles) }, item, path);
  if (item.type === 'additional_tools') return mergeExtension({
    type: 'additional_tools',
    ...providerId,
    role: item.role,
    tools: item.tools.map((tool, toolIndex) => toolDefinitionToWire(tool as unknown as JsonValue, toolIndex, context, 0)),
  }, item, path);
  if (item.type === 'computer_call_output') return mergeExtension({ type: item.type, ...providerId, call_id: item.callId, output: computerScreenshot(item.output.source), ...(item.acknowledgedSafetyChecks !== undefined ? { acknowledged_safety_checks: item.acknowledgedSafetyChecks } : {}) }, item, path);
  if (item.type === 'opaque' && item.dialect === 'openai.responses') return item.data;
  if (item.type === 'opaque') throw new FidelityError([{ path, feature: `opaque ${item.dialect} item`, fidelity: 'unsupported' }]);
  if (item.type === 'compaction') return mergeExtension({ type: 'compaction', encrypted_content: item.encryptedContent }, item, path);
  if (item.type === 'context_compaction') {
    if (item.encryptedContent === undefined) throw new FidelityError([{
      code: 'provider.degradation.openai.context_compaction_marker_omitted', path: '$.input', feature: 'Codex context-compaction marker without encrypted state', fidelity: 'unsupported',
      reason: 'OpenAI Responses accepts durable compaction history only when encrypted state is present.',
    }]);
    return mergeExtension({ type: 'compaction', encrypted_content: item.encryptedContent }, item, path);
  }
  if (item.type === 'compaction_trigger') {
    if (Object.hasOwn(item.payload, 'type')) throw new FidelityError([{ path: `${path}.payload.type`, feature: 'compaction payload cannot replace its item type', fidelity: 'unsupported' }], 'request');
    return mergeExtension({ type: 'compaction_trigger', ...item.payload }, item, path);
  }
  // A hosted tool's call or result, and what else only the provider makes.
  const { type, assistantMessageId: _assistantMessageId, id: _id, idSource: _idSource, extensions: _extensions, ...fields } = item as typeof item & { readonly assistantMessageId?: string };
  return mergeExtension({
    type,
    ...providerId,
    ...ownFieldsToWire(fields),
    ...(item.type === 'tool_search_output' ? { tools: item.tools.map((tool, toolIndex) => toolDefinitionToWire(tool as unknown as JsonValue, toolIndex, context, 0)) } : {}),
  }, item, path);
}

function outputPart(part: OutputContentPart | SummaryTextPart, path: string): unknown {
  return mergeExtension(outputPartFields(part), part, path);
}

function outputPartFields(part: OutputContentPart | SummaryTextPart): Record<string, unknown> {
  // Anthropic citations are dropped here; the request analysis reports them.
  if (part.type === 'output_text') return { type: 'output_text', text: part.text, annotations: part.annotations.filter((annotation) => !isAnthropicCitation(annotation)).map(annotationToWire), ...(part.logprobs !== undefined ? { logprobs: genericToWire(part.logprobs as unknown as JsonValue) } : {}) };
  if (part.type === 'refusal') return { type: 'refusal', refusal: part.refusal };
  if (part.type === 'reasoning_text') return { type: 'reasoning_text', text: part.text };
  if (part.type === 'summary_text') return { type: 'summary_text', text: part.text };
  if (part.type === 'output_media') throw new FidelityError([{ path: '$.content', feature: 'output_media', fidelity: 'unsupported' }]);
  return { type: 'output_audio', ...(part.id != null ? { id: part.id } : {}), ...(part.data != null ? { data: part.data } : {}), ...(part.transcript != null ? { transcript: part.transcript } : {}), ...(part.expiresAt != null ? { expires_at: part.expiresAt } : {}), ...(part.format != null ? { format: part.format } : {}) };
}

function annotationToWire(annotation: Annotation): unknown {
  if (annotation.type === 'provider_citation') {
    if (annotation.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.annotation', feature: annotation.dialect, fidelity: 'unsupported' }]);
    return annotation.citation;
  }
  return ownFieldsToWire(annotation);
}
