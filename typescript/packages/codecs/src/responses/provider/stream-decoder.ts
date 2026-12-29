import { type ModelStreamEvent, type ProviderIngressContext, createCanonicalIdGenerator, isCandidateModelStreamEvent } from '@tokedex/core/ir';
import { type ResponsesAudioCarrier, type ResponsesFunctionCallCarrier, functionCallCarrierKey, decodeResponsesEvent } from './decode-event.js';
import { assistantMessageAfter } from './output-items.js';
import { string, finite, object } from '../../shared/wire.js';
import { RESPONSES_DELTA_PLACES, RESPONSES_PLACES, UnknownMembers } from '../../shared/unknown-members.js';

export interface ResponsesStreamDecoder {
  decode(raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

/** How a host's Responses stream departs from OpenAI's own. */
export interface ResponsesStreamHost {
  /** The host streams text events without the `logprobs` field OpenAI always sends; a missing field reads as none. */
  readonly streamsTextWithoutLogprobs?: boolean;
}

export function createResponsesStreamDecoder(context: ProviderIngressContext, host: ResponsesStreamHost = {}): ResponsesStreamDecoder {
  const assistantMessageId = createCanonicalIdGenerator().next('message');
  const resultIndexes = new Set<number>();
  const audioCarriers = new Map<string, ResponsesAudioCarrier>();
  const functionCallCarriers = new Map<string, ResponsesFunctionCallCarrier>();
  let responseId: string | undefined;
  let nativeResponseId: string | undefined;
  let lastSequence = -1;
  let terminal = false;
  const unknown = new UnknownMembers();

  const activeFunctionCall = (itemId: string, outputIndex: number): ResponsesFunctionCallCarrier => {
    const carrier = functionCallCarriers.get(functionCallCarrierKey(itemId, outputIndex));
    if (carrier !== undefined) return carrier;
    if ([...functionCallCarriers.values()].some((candidate) => candidate.itemId === itemId)) {
      throw new TypeError('$.output_index: does not match the active function call');
    }
    if ([...functionCallCarriers.values()].some((candidate) => candidate.outputIndex === outputIndex)) {
      throw new TypeError('$.item_id: does not match the active function call');
    }
    throw new TypeError('$.item_id: no active function call was observed');
  };

  const functionCallForWireEvent = (wire: Record<string, unknown>): ResponsesFunctionCallCarrier => {
    const itemId = string(wire['item_id'], '$.item_id');
    const outputIndex = finite(wire['output_index']);
    if (outputIndex === undefined) throw new TypeError('$.output_index: expected number');
    const carrier = activeFunctionCall(itemId, outputIndex);
    if (wire['call_id'] !== undefined && string(wire['call_id'], '$.call_id') !== carrier.callId) {
      throw new TypeError('$.call_id: does not match the active function call');
    }
    if (wire['name'] !== undefined && string(wire['name'], '$.name') !== carrier.name) {
      throw new TypeError('$.name: does not match the active function call');
    }
    return carrier;
  };

  const addFunctionCall = (carrier: ResponsesFunctionCallCarrier): void => {
    const key = functionCallCarrierKey(carrier.itemId, carrier.outputIndex);
    const existing = functionCallCarriers.get(key);
    if (existing !== undefined) {
      if (existing.callId !== carrier.callId) throw new TypeError('$.item.call_id: conflicts with the active function call');
      if (existing.name !== carrier.name) throw new TypeError('$.item.name: conflicts with the active function call');
      throw new TypeError('$.item: duplicate active function call');
    }
    if ([...functionCallCarriers.values()].some((candidate) => candidate.itemId === carrier.itemId)) {
      throw new TypeError('$.item.id: conflicts with an active function call at another output_index');
    }
    if ([...functionCallCarriers.values()].some((candidate) => candidate.outputIndex === carrier.outputIndex)) {
      throw new TypeError('$.output_index: already belongs to another active function call');
    }
    functionCallCarriers.set(key, carrier);
  };

  return {
    decode(raw) {
      if (terminal) throw new TypeError('OpenAI Responses stream received data after a terminal event');
      const wire = object(raw, '$');
      const wireType = string(wire['type'], '$.type');
      const lifecycleResponse = typeof wire['response'] === 'object' && wire['response'] !== null
        ? wire['response'] as Record<string, unknown>
        : undefined;
      const lifecycleNativeResponseId = lifecycleResponse === undefined
        ? undefined
        : string(lifecycleResponse['id'], '$.response.id');
      if (lifecycleNativeResponseId !== undefined) {
        if (nativeResponseId !== undefined && nativeResponseId !== lifecycleNativeResponseId) throw new TypeError('OpenAI Responses stream native response id changed');
        nativeResponseId = lifecycleNativeResponseId;
      }
      const responseScopedAudio = wireType === 'response.audio.delta'
        || wireType === 'response.audio.done'
        || wireType === 'response.audio.transcript.delta'
        || wireType === 'response.audio.transcript.done';
      let audioCarrier: ResponsesAudioCarrier | undefined;
      if (responseScopedAudio) {
        if (nativeResponseId === undefined) throw new TypeError(`${wireType}: native lifecycle response id was not observed`);
        const wireResponseId = string(wire['response_id'], '$.response_id');
        if (wireResponseId !== nativeResponseId) throw new TypeError(`${wireType}: response_id does not match the native lifecycle response id`);
        if (audioCarriers.size !== 1) throw new TypeError(`${wireType}: expected exactly one active output_audio carrier, found ${audioCarriers.size}`);
        audioCarrier = audioCarriers.values().next().value;
      }
      const functionArgumentEvent = wireType === 'response.function_call_arguments.delta'
        || wireType === 'response.function_call_arguments.done';
      const functionCallCarrier = functionArgumentEvent
        ? functionCallForWireEvent(wire)
        : undefined;
      const decoderInput = wireType === 'response.function_call_arguments.done'
        && wire['name'] === undefined
        && functionCallCarrier !== undefined
        ? { ...wire, name: functionCallCarrier.name }
        : host.streamsTextWithoutLogprobs === true
          && (wireType === 'response.output_text.delta' || wireType === 'response.output_text.done')
          && wire['logprobs'] === undefined
          ? { ...wire, logprobs: [] }
          : raw;
      const outputIndex = lifecycleResponse === undefined ? finite(wire['output_index']) ?? 0 : 0;
      const results = [...resultIndexes].filter((index) => index < outputIndex).length;
      const events = decodeResponsesEvent(decoderInput, context, assistantMessageAfter(assistantMessageId, results), audioCarrier);
      // An event nobody has named, and a hosted tool's progress, are kept whole.
      if (!events.some(({ event }) => event.type === 'opaque' || event.type === 'response.hosted_tool.progress')) {
        unknown.note(wire, typeof wire['item_id'] === 'string' ? RESPONSES_DELTA_PLACES : RESPONSES_PLACES);
      }
      for (const wrapped of events) {
        if (!isCandidateModelStreamEvent(wrapped)) throw new TypeError('OpenAI Responses stream cannot contain an invocation-level terminal');
        if (responseId !== undefined && wrapped.event.responseId !== responseId) throw new TypeError('OpenAI Responses stream response id changed');
        responseId ??= wrapped.event.responseId;
        if (wrapped.event.sequenceNumber <= lastSequence) throw new TypeError('OpenAI Responses stream sequence number did not increase');
        lastSequence = wrapped.event.sequenceNumber;
        terminal ||= wrapped.event.type === 'response.completed' || wrapped.event.type === 'response.incomplete' || wrapped.event.type === 'response.failed' || wrapped.event.type === 'error';
        const event = wrapped.event;
        if ((event.type === 'response.output_item.added' || event.type === 'response.output_item.done') && !('assistantMessageId' in event.item)) resultIndexes.add(event.outputIndex);
        if (event.type === 'response.output_item.added') {
          if (event.item.type === 'message' && Array.isArray(event.item.content)) {
            event.item.content.forEach((part, contentIndex) => {
              if (part.type !== 'output_audio') return;
              if (nativeResponseId === undefined) throw new TypeError('OpenAI Responses output_audio carrier arrived before the native lifecycle response id');
              const carrier = { publicResponseId: event.responseId, nativeResponseId, itemId: event.item.id, outputIndex: event.outputIndex, contentIndex };
              audioCarriers.set(`${carrier.outputIndex}:${carrier.contentIndex}:${carrier.itemId}`, carrier);
            });
          } else if (event.item.type === 'function_call') {
            addFunctionCall({
              itemId: event.item.id,
              outputIndex: event.outputIndex,
              callId: event.item.callId,
              name: event.item.name,
            });
          }
        } else if (event.type === 'response.content_part.added' && event.part.type === 'output_audio') {
          if (nativeResponseId === undefined) throw new TypeError('OpenAI Responses output_audio carrier arrived before the native lifecycle response id');
          const carrier = { publicResponseId: event.responseId, nativeResponseId, itemId: event.itemId, outputIndex: event.outputIndex, contentIndex: event.contentIndex };
          audioCarriers.set(`${carrier.outputIndex}:${carrier.contentIndex}:${carrier.itemId}`, carrier);
        } else if (event.type === 'response.content_part.done' && event.part.type === 'output_audio') {
          audioCarriers.delete(`${event.outputIndex}:${event.contentIndex}:${event.itemId}`);
        } else if (event.type === 'response.output_item.done') {
          for (const [key, carrier] of audioCarriers) if (carrier.itemId === event.item.id && carrier.outputIndex === event.outputIndex) audioCarriers.delete(key);
          if (event.item.type === 'function_call') {
            const carrier = activeFunctionCall(event.item.id, event.outputIndex);
            if (event.item.callId !== carrier.callId) throw new TypeError('$.item.call_id: does not match the active function call');
            if (event.item.name !== carrier.name) throw new TypeError('$.item.name: does not match the active function call');
            functionCallCarriers.delete(functionCallCarrierKey(carrier.itemId, carrier.outputIndex));
          }
        }
        if (terminal) {
          audioCarriers.clear();
          functionCallCarriers.clear();
        }
      }
      return terminal ? events.map((wrapped) => (isCandidateModelStreamEvent(wrapped) && (wrapped.event.type === 'response.completed' || wrapped.event.type === 'response.incomplete')
        ? { ...wrapped, event: { ...wrapped.event, response: unknown.on(wrapped.event.response) } } : wrapped)) : events;
    },
    finish() {
      if (responseId !== undefined && !terminal) throw new TypeError('OpenAI Responses stream ended before a terminal event');
      return [];
    },
  };
}
