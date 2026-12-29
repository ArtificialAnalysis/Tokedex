import {
  type ModelStreamEvent,
  type IngressRequestContext,
  FidelityError,
  assertModelStreamEvent,
  isCandidateModelStreamEvent,
  streamFidelityReport,
} from '@tokedex/core/ir';
import { type ResponsesEgressOptions, outputItemToWire } from './output-items.js';
import type { ResponsesPublicWireEvent } from './wire-values.js';
import { publicFidelityMetadata, encodeCanonicalResponsesResponse } from './encode-response.js';
import { reportsAnswer } from '../../shared/answer-report.js';
import { outputPartToWire, logprobsToWire, annotationToWire } from './content-parts.js';
import { mergeExtension } from '../wire-common.js';
import { leaveOutEvent } from '../../shared/unknown-event.js';

export function encodeCanonicalResponsesEvent(
  wrapped: ModelStreamEvent,
  context: IngressRequestContext,
  options: ResponsesEgressOptions = {},
): readonly ResponsesPublicWireEvent[] {
  if (context.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.ingress.dialect', feature: context.dialect, fidelity: 'unsupported' }]);
  assertModelStreamEvent(wrapped);
  if (!isCandidateModelStreamEvent(wrapped)) throw new FidelityError([{ path: '$.stream', feature: 'invocation-level terminal', fidelity: 'unsupported' }]);
  if (wrapped.responseIndex !== 0 || wrapped.inputIndex !== 0 || wrapped.candidateIndex !== 0) {
    throw new FidelityError([{ path: '$.stream', feature: 'multiple response coordinates', fidelity: 'unsupported' }]);
  }
  const event = wrapped.event;
  if (event.obfuscation !== undefined) {
    throw new FidelityError([{
      path: '$.event.obfuscation',
      feature: 'obfuscation on a Responses event variant without that wire field',
      fidelity: 'unsupported',
    }]);
  }
  const base = {
    type: event.type,
    sequence_number: event.sequenceNumber,
    ...publicFidelityMetadata(streamFidelityReport(reportsAnswer(wrapped.fidelity) ? wrapped.fidelity : wrapped.invocation?.fidelity ?? wrapped.fidelity)),
  };
  if (event.type === 'response.created' || event.type === 'response.queued' || event.type === 'response.in_progress' || event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
    if (event.response.id !== event.responseId) throw new FidelityError([{ path: '$.event.response.id', feature: 'response ID mismatch', fidelity: 'unsupported' }]);
    return [{ ...base, response: encodeCanonicalResponsesResponse({ responses: [event.response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }, context, options) }];
  }
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') return [{ ...base, output_index: event.outputIndex, item: outputItemToWire(event.item, '$.event.item', options) }];
  if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') return [{ ...base, item_id: event.itemId, output_index: event.outputIndex, content_index: event.contentIndex, part: outputPartToWire(event.part, '$.event.part') }];
  if (event.type === 'response.output_text.delta' || event.type === 'response.output_text.done') return [{
    ...base,
    item_id: event.itemId,
    output_index: event.outputIndex,
    content_index: event.contentIndex,
    ...(event.delta !== undefined ? { delta: event.delta } : {}),
    ...(event.text !== undefined ? { text: event.text } : {}),
    logprobs: event.logprobs === undefined ? [] : logprobsToWire(event.logprobs, '$.event.logprobs'),
  }];
  if (event.type === 'response.refusal.delta' || event.type === 'response.refusal.done') return [{ ...base, item_id: event.itemId, output_index: event.outputIndex, content_index: event.contentIndex, ...(event.delta !== undefined ? { delta: event.delta } : {}), ...(event.refusal !== undefined ? { refusal: event.refusal } : {}) }];
  if (event.type === 'response.reasoning_text.delta' || event.type === 'response.reasoning_text.done' || event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_summary_text.done') return [{
    ...base,
    item_id: event.itemId,
    output_index: event.outputIndex,
    ...(event.type.includes('summary') ? { summary_index: event.summaryIndex ?? event.contentIndex } : { content_index: event.contentIndex }),
    ...(event.delta !== undefined ? { delta: event.delta } : {}),
    ...(event.text !== undefined ? { text: event.text } : {}),
  }];
  if (event.type === 'response.reasoning_summary_part.added' || event.type === 'response.reasoning_summary_part.done') return [{ ...base, item_id: event.itemId, output_index: event.outputIndex, summary_index: event.summaryIndex, part: { type: 'summary_text', text: event.part.text } }];
  if (event.type === 'response.audio.delta' || event.type === 'response.audio.done') return [{
    ...base,
    response_id: event.responseId,
    ...(event.type === 'response.audio.delta' && event.delta !== undefined ? { delta: event.delta } : {}),
  }];
  if (event.type === 'response.audio.transcript.delta' || event.type === 'response.audio.transcript.done') return [{
    ...base,
    response_id: event.responseId,
    ...(event.type === 'response.audio.transcript.delta' && event.delta !== undefined ? { delta: event.delta } : {}),
  }];
  if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done' || event.type === 'response.custom_tool_call_input.delta' || event.type === 'response.custom_tool_call_input.done' || event.type === 'response.mcp_call_arguments.delta' || event.type === 'response.mcp_call_arguments.done' || event.type === 'response.code_interpreter_call_code.delta' || event.type === 'response.code_interpreter_call_code.done') return [{
    ...base,
    item_id: event.itemId,
    output_index: event.outputIndex,
    ...(event.delta !== undefined ? { delta: event.delta } : {}),
    ...(event.type === 'response.function_call_arguments.done' ? { name: event.name } : {}),
    ...(event.value !== undefined ? { [event.type.includes('function_call') || event.type.includes('mcp_call') ? 'arguments' : event.type.includes('custom_tool') ? 'input' : 'code']: event.value } : {}),
  }];
  if (event.type === 'response.output_text.annotation.added') return [{ ...base, item_id: event.itemId, output_index: event.outputIndex, content_index: event.contentIndex, annotation_index: event.annotationIndex, annotation: annotationToWire(event.annotation) }];
  if (event.type === 'response.hosted_tool.progress') {
    if (!event.nativeEventType.startsWith(`response.${event.family}.`)) throw new FidelityError([{ path: '$.event.nativeEventType', feature: event.nativeEventType, fidelity: 'unsupported' }]);
    const payload = event.payload === undefined ? {} : event.payload as Record<string, unknown>;
    return [{ ...payload, ...base, type: event.nativeEventType, item_id: event.itemId, output_index: event.outputIndex }];
  }
  if (event.type === 'response.provider_replay_state.added') {
    if (event.state.type === 'anthropic.thinking' || event.state.type === 'minimax.thinking' || event.state.type === 'anthropic.redacted_thinking'
      || event.state.type === 'xai.reasoning' || event.state.type === 'bedrock.reasoning' || event.state.type === 'bedrock.redacted_reasoning') return [];
    throw new FidelityError([{
      path: '$.event.state',
      feature: event.state.type,
      fidelity: 'unsupported',
      reason: 'Stateless Responses public egress cannot attach a detached replay-state event to its owning item or part',
    }]);
  }
  if (event.type === 'error') return [mergeExtension({
    ...base,
    code: event.error.code,
    message: event.error.message,
    param: event.error.param ?? null,
  }, event.error, '$.event.error')];
  if (event.type === 'opaque') {
    if (event.dialect !== 'openai.responses') return leaveOutEvent(event);
    const payload = event.data as Record<string, unknown>;
    return [{ ...payload, ...base, type: event.nativeType }];
  }
  throw new FidelityError([{ path: '$.event.type', feature: event.type, fidelity: 'unsupported', reason: 'Responses public egress has no mapping for this canonical event type' }]);
}
