import {
  type ProviderIngressContext,
  createCanonicalIdGenerator,
  type ModelStreamEvent,
  type CanonicalStreamEvent,
  type CanonicalResponse,
  canonicalJson,
  type JsonObject,
} from '@tokedex/core/ir';
import { object, string, finite } from '../../shared/wire.js';
import { decodeResponsesResponseObject, responseErrorFromWire } from './decode-response.js';
import { outputItemFromWire, outputPartFromWire, genericFromWire, annotationFromWire } from './output-items.js';

export interface ResponsesAudioCarrier {
  readonly publicResponseId: string;
  readonly nativeResponseId: string;
  readonly itemId: string;
  readonly outputIndex: number;
  readonly contentIndex: number;
}

export interface ResponsesFunctionCallCarrier {
  readonly itemId: string;
  readonly outputIndex: number;
  readonly callId: string;
  readonly name: string;
}

export function functionCallCarrierKey(itemId: string, outputIndex: number): string {
  return `${outputIndex}:${itemId}`;
}

export function decodeResponsesEvent(
  raw: unknown,
  context: ProviderIngressContext,
  assistantMessageId = createCanonicalIdGenerator().next('message'),
  audioCarrier?: ResponsesAudioCarrier,
): readonly ModelStreamEvent[] {
  const value = object(raw, '$');
  const type = string(value['type'], '$.type');
  const sequenceNumber = finite(value['sequence_number']) ?? 0;
  const nativeResponse = typeof value['response'] === 'object' && value['response'] !== null ? value['response'] as Record<string, unknown> : undefined;
  const nativeResponseId = nativeResponse !== undefined && typeof nativeResponse['id'] === 'string' ? nativeResponse['id'] : typeof value['response_id'] === 'string' ? value['response_id'] : '';
  const responseId = audioCarrier?.publicResponseId
    ?? context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, nativeResponseId || undefined);
  const common = { type, sequenceNumber, responseId };
  let event: CanonicalStreamEvent;
  if (type.startsWith('response.') && ['response.created', 'response.queued', 'response.in_progress', 'response.completed', 'response.incomplete', 'response.failed'].includes(type) && nativeResponse !== undefined) {
    event = { ...common, type: type as Extract<CanonicalStreamEvent, { response: CanonicalResponse }>['type'], response: decodeResponsesResponseObject(nativeResponse, context, assistantMessageId, type === 'response.completed') };
  } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    const item = object(value['item'], '$.item');
    const inProgress = item['status'] === undefined || ['in_progress', 'searching', 'interpreting', 'generating', 'calling'].includes(String(item['status']));
    event = { ...common, type, outputIndex: finite(value['output_index']) ?? 0, item: outputItemFromWire(item, assistantMessageId, type === 'response.output_item.added' && inProgress) };
  } else if (type === 'response.content_part.added' || type === 'response.content_part.done') {
    const part = outputPartFromWire(value['part']);
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? 0, part };
  } else if (type === 'response.output_text.delta' || type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta') {
    const summaryIndex = finite(value['summary_index']);
    const logprobs = type === 'response.output_text.delta'
      ? Array.isArray(value['logprobs'])
        ? genericFromWire(value['logprobs'])
        : (() => { throw new TypeError('$.logprobs: expected array'); })()
      : undefined;
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? summaryIndex ?? 0, ...(summaryIndex !== undefined ? { summaryIndex } : {}), delta: string(value['delta'], '$.delta'), ...(logprobs !== undefined ? { logprobs } : {}) } as CanonicalStreamEvent;
  } else if (type === 'response.output_text.done' || type === 'response.reasoning_text.done' || type === 'response.reasoning_summary_text.done') {
    const summaryIndex = finite(value['summary_index']);
    const logprobs = type === 'response.output_text.done'
      ? Array.isArray(value['logprobs'])
        ? genericFromWire(value['logprobs'])
        : (() => { throw new TypeError('$.logprobs: expected array'); })()
      : undefined;
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? summaryIndex ?? 0, ...(summaryIndex !== undefined ? { summaryIndex } : {}), text: string(value['text'], '$.text'), ...(logprobs !== undefined ? { logprobs } : {}) } as CanonicalStreamEvent;
  } else if (type === 'response.reasoning_summary_part.added' || type === 'response.reasoning_summary_part.done') {
    const part = object(value['part'], '$.part');
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, summaryIndex: finite(value['summary_index']) ?? 0, part: { type: 'summary_text', text: typeof part['text'] === 'string' ? part['text'] : '' } };
  } else if (type === 'response.output_text.annotation.added') {
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? 0, annotationIndex: finite(value['annotation_index']) ?? 0, annotation: annotationFromWire(value['annotation']) };
  } else if (type === 'response.refusal.delta') {
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? 0, delta: string(value['delta'], '$.delta') };
  } else if (type === 'response.audio.delta' || type === 'response.audio.transcript.delta') {
    const audioResponseId = string(value['response_id'], '$.response_id');
    if (audioCarrier === undefined) throw new TypeError(`${type}: expected exactly one active output_audio carrier`);
    if (audioCarrier.nativeResponseId !== audioResponseId) throw new TypeError(`${type}: response_id does not match the native lifecycle response id`);
    event = {
      ...common,
      type,
      itemId: audioCarrier.itemId,
      outputIndex: audioCarrier.outputIndex,
      contentIndex: audioCarrier.contentIndex,
      delta: string(value['delta'], '$.delta'),
    };
  } else if (type === 'response.refusal.done') {
    event = { ...common, type, itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, contentIndex: finite(value['content_index']) ?? 0, refusal: string(value['refusal'], '$.refusal') };
  } else if (type === 'response.audio.done' || type === 'response.audio.transcript.done') {
    const audioResponseId = string(value['response_id'], '$.response_id');
    if (audioCarrier === undefined) throw new TypeError(`${type}: expected exactly one active output_audio carrier`);
    if (audioCarrier.nativeResponseId !== audioResponseId) throw new TypeError(`${type}: response_id does not match the native lifecycle response id`);
    event = {
      ...common,
      type,
      itemId: audioCarrier.itemId,
      outputIndex: audioCarrier.outputIndex,
      contentIndex: audioCarrier.contentIndex,
    };
  } else if (type.endsWith('.delta') && (type.includes('function_call_arguments') || type.includes('custom_tool_call_input') || type.includes('mcp_call_arguments') || type.includes('code_interpreter_call_code'))) {
    event = { ...common, type: type as Extract<CanonicalStreamEvent, { delta?: string; value?: string }>['type'], itemId: string(value['item_id'], '$.item_id'), outputIndex: finite(value['output_index']) ?? 0, delta: string(value['delta'], '$.delta') } as CanonicalStreamEvent;
  } else if (type.endsWith('.done') && (type.includes('function_call_arguments') || type.includes('custom_tool_call_input') || type.includes('mcp_call_arguments') || type.includes('code_interpreter_call_code'))) {
    const payloadField = type.includes('function_call') || type.includes('mcp_call')
      ? 'arguments'
      : type.includes('custom_tool')
        ? 'input'
        : 'code';
    event = {
      ...common,
      type: type as Extract<CanonicalStreamEvent, { delta?: string; value?: string }>['type'],
      itemId: string(value['item_id'], '$.item_id'),
      outputIndex: finite(value['output_index']) ?? 0,
      ...(type === 'response.function_call_arguments.done' ? { name: string(value['name'], '$.name') } : {}),
      value: string(value[payloadField], `$.${payloadField}`),
    } as CanonicalStreamEvent;
  } else if (type === 'error') {
    const error = responseErrorFromWire(value, '$', true);
    event = {
      ...common,
      type,
      error,
    };
  } else {
    const hostedFamily = ([
      'file_search_call', 'web_search_call', 'computer_call', 'computer_call_output', 'code_interpreter_call',
      'image_generation_call', 'mcp_call', 'mcp_list_tools', 'mcp_approval_request', 'mcp_approval_response',
      'local_shell_call', 'local_shell_call_output', 'shell_call', 'shell_call_output', 'apply_patch_call',
      'apply_patch_call_output', 'tool_search_call', 'tool_search_output', 'program', 'program_output',
    ] as const).find((family) => type.startsWith(`response.${family}.`));
    if (hostedFamily !== undefined) {
      const nativeStatus = type.slice(`response.${hostedFamily}.`.length);
      event = {
        ...common,
        type: 'response.hosted_tool.progress',
        itemId: string(value['item_id'], '$.item_id'),
        outputIndex: finite(value['output_index']) ?? 0,
        family: hostedFamily,
        nativeEventType: type,
        status: nativeStatus,
        payload: canonicalJson(value) as JsonObject,
      };
    } else {
    event = { ...common, type: 'opaque', dialect: 'openai.responses', nativeType: type, data: canonicalJson(value) as JsonObject };
    }
  }
  return [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event }];
}
