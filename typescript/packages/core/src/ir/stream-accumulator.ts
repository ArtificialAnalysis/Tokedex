import { CanonicalValidationError } from './errors.js';
import type {
  CanonicalResponse,
  InvocationMetadata,
  InvocationMetadataDelta,
  ModelInvocationResult,
} from './response.js';
import { type CanonicalStreamEvent, type ModelStreamEvent, isCandidateModelStreamEvent } from './stream-events.js';
import type { OutputContentPart } from './content.js';
import type { OutputItem } from './items.js';
import { assertCanonicalResponse, assertModelInvocationResult, assertModelStreamEvent } from './validate.js';

const textEventCarriers = {
  'response.output_text.delta': 'output_text',
  'response.output_text.done': 'output_text',
  'response.refusal.delta': 'refusal',
  'response.refusal.done': 'refusal',
  'response.reasoning_text.delta': 'reasoning_text',
  'response.reasoning_text.done': 'reasoning_text',
  'response.audio.transcript.delta': 'output_audio',
  'response.audio.transcript.done': 'output_audio',
} as const;

const payloadEventCarriers = {
  'response.function_call_arguments.delta': 'function_call',
  'response.function_call_arguments.done': 'function_call',
  'response.custom_tool_call_input.delta': 'custom_tool_call',
  'response.custom_tool_call_input.done': 'custom_tool_call',
  'response.mcp_call_arguments.delta': 'mcp_call',
  'response.mcp_call_arguments.done': 'mcp_call',
  'response.code_interpreter_call_code.delta': 'code_interpreter_call',
  'response.code_interpreter_call_code.done': 'code_interpreter_call',
} as const;

function appendText(part: OutputContentPart, delta: string, path: string): OutputContentPart {
  switch (part.type) {
    case 'output_text': return { ...part, text: part.text + delta };
    case 'refusal': return { ...part, refusal: part.refusal + delta };
    case 'reasoning_text': return { ...part, text: part.text + delta };
    case 'output_audio': return { ...part, transcript: (part.transcript ?? '') + delta };
    case 'output_media': throw new CanonicalValidationError(path, 'does not accept text deltas');
  }
}

/** Accumulates native canonical stream events into the exact synchronous response shape. */
export class CanonicalStreamAccumulator {
  private response: CanonicalResponse | undefined;
  private output: OutputItem[] = [];
  private readonly addedOutputIndexes = new Set<number>();
  private terminal = false;
  private errored = false;
  private responseId: string | undefined;
  private lastSequenceNumber: number | undefined;

  /** Applies the next stream event; throws on an out-of-order, mismatched or post-terminal event. */
  apply(event: CanonicalStreamEvent): void {
    if (this.terminal) throw new CanonicalValidationError('$.stream', 'received an event after a terminal lifecycle event');
    if (this.responseId !== undefined && event.responseId !== this.responseId) {
      throw new CanonicalValidationError('$.stream.responseId', 'changed within one response stream');
    }
    if (this.lastSequenceNumber !== undefined && event.sequenceNumber <= this.lastSequenceNumber) {
      throw new CanonicalValidationError('$.stream.sequenceNumber', 'must increase monotonically');
    }
    this.responseId = event.responseId;
    this.lastSequenceNumber = event.sequenceNumber;
    switch (event.type) {
      case 'response.created':
      case 'response.queued':
      case 'response.in_progress':
        this.response = event.response;
        this.output = [...event.response.output];
        this.addedOutputIndexes.clear();
        event.response.output.forEach((_item, index) => this.addedOutputIndexes.add(index));
        return;
      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed':
        this.response = event.response;
        this.output = [...event.response.output];
        this.terminal = true;
        assertCanonicalResponse(event.response);
        return;
      case 'response.output_item.added':
        if (this.addedOutputIndexes.has(event.outputIndex)) throw new CanonicalValidationError('$.stream.outputIndex', `output[${event.outputIndex}] was already added`);
        this.setItem(event.outputIndex, event.item);
        this.addedOutputIndexes.add(event.outputIndex);
        return;
      case 'response.output_item.done':
        this.item(event.outputIndex, event.item.id);
        this.setItem(event.outputIndex, event.item);
        return;
      case 'response.content_part.added':
      case 'response.content_part.done':
        this.setPart(event.outputIndex, event.contentIndex, event.part, event.itemId);
        return;
      case 'response.output_text.delta':
      case 'response.refusal.delta':
      case 'response.reasoning_text.delta':
      case 'response.audio.transcript.delta':
        if (event.delta !== undefined) this.appendDelta(event.outputIndex, event.contentIndex, event.delta, event.itemId, event.type);
        return;
      case 'response.reasoning_summary_text.delta':
        if (event.delta !== undefined) this.appendSummary(event.outputIndex, event.summaryIndex ?? event.contentIndex, event.delta, event.itemId);
        return;
      case 'response.output_text.done':
      case 'response.reasoning_text.done':
        if (event.text !== undefined) this.replaceText(event.outputIndex, event.contentIndex, event.text, event.itemId, event.type);
        return;
      case 'response.reasoning_summary_text.done':
        if (event.text !== undefined) this.replaceSummary(event.outputIndex, event.summaryIndex ?? event.contentIndex, event.text, event.itemId);
        return;
      case 'response.refusal.done':
        if (event.refusal !== undefined) this.replaceText(event.outputIndex, event.contentIndex, event.refusal, event.itemId, event.type);
        return;
      case 'response.audio.delta':
        if (event.delta !== undefined) this.appendAudio(event.outputIndex, event.contentIndex, event.delta, event.itemId);
        return;
      case 'response.audio.done':
        if (event.audio !== undefined) this.replaceAudio(event.outputIndex, event.contentIndex, event.audio, event.itemId);
        return;
      case 'response.audio.transcript.done':
        if (event.transcript !== undefined) this.replaceText(event.outputIndex, event.contentIndex, event.transcript, event.itemId, event.type);
        return;
      case 'response.function_call_arguments.delta':
      case 'response.custom_tool_call_input.delta':
      case 'response.mcp_call_arguments.delta':
      case 'response.code_interpreter_call_code.delta':
        if (event.delta !== undefined) this.appendPayload(event.outputIndex, event.itemId, event.delta, event.type);
        return;
      case 'response.function_call_arguments.done': {
        const item = this.item(event.outputIndex, event.itemId);
        if (item.type !== 'function_call') throw new CanonicalValidationError('$.stream.name', 'target is not a function_call');
        if (event.name !== item.name) throw new CanonicalValidationError('$.stream.name', 'must match the target function name');
        if (event.value !== undefined) this.replacePayload(event.outputIndex, event.itemId, event.value, event.type);
        return;
      }
      case 'response.custom_tool_call_input.done':
      case 'response.mcp_call_arguments.done':
      case 'response.code_interpreter_call_code.done':
        if (event.value !== undefined) this.replacePayload(event.outputIndex, event.itemId, event.value, event.type);
        return;
      case 'response.output_text.annotation.added': {
        const part = this.part(event.outputIndex, event.contentIndex, event.itemId);
        if (part.type !== 'output_text') throw new CanonicalValidationError('$.stream.annotation', 'target is not output_text');
        const annotations = [...part.annotations];
        if (event.annotationIndex > annotations.length) throw new CanonicalValidationError('$.stream.annotationIndex', 'cannot create a sparse annotation list');
        annotations[event.annotationIndex] = event.annotation;
        this.setPart(event.outputIndex, event.contentIndex, { ...part, annotations }, event.itemId);
        return;
      }
      case 'response.provider_replay_state.added':
        this.addProviderState(event);
        return;
      case 'response.reasoning_summary_part.added':
      case 'response.reasoning_summary_part.done': {
        const item = this.item(event.outputIndex, event.itemId);
        if (item.type !== 'reasoning') throw new CanonicalValidationError('$.stream.summary', 'target is not reasoning');
        const summary = [...item.summary];
        if (event.summaryIndex > summary.length) throw new CanonicalValidationError('$.stream.summaryIndex', 'cannot create a sparse summary list');
        summary[event.summaryIndex] = event.part;
        this.setItem(event.outputIndex, { ...item, summary });
        return;
      }
      case 'response.hosted_tool.progress':
      case 'opaque':
        return;
      case 'error':
        this.errored = true;
        this.terminal = true;
        return;
    }
  }

  /** The terminal response; throws if the stream errored or has not yet reached a terminal event. */
  value(): CanonicalResponse {
    if (this.errored) {
      throw new CanonicalValidationError('$.stream', 'stream ended with an error event rather than a terminal response');
    }
    if (!this.terminal || this.response === undefined) {
      throw new CanonicalValidationError('$.stream', 'stream has not reached a terminal response');
    }
    return this.response;
  }

  /** Current non-terminal snapshot for provider decoder parity checks. */
  current(): CanonicalResponse | undefined {
    return this.response;
  }

  private setItem(index: number, item: OutputItem): void {
    if (index < 0 || !Number.isInteger(index)) throw new CanonicalValidationError('$.stream.outputIndex', 'must be non-negative');
    if (index > this.output.length) throw new CanonicalValidationError('$.stream.outputIndex', 'cannot create a sparse output list');
    this.output[index] = item;
    if (this.response !== undefined) this.response = { ...this.response, output: [...this.output] };
  }

  private item(index: number, itemId: string): OutputItem {
    const item = this.output[index];
    if (item === undefined || item.id !== itemId) throw new CanonicalValidationError('$.stream.itemId', `does not address output[${index}]`);
    return item;
  }

  private content(item: OutputItem): readonly OutputContentPart[] {
    if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) return item.content;
    if (item.type === 'reasoning') return item.content;
    throw new CanonicalValidationError('$.stream.contentIndex', 'target item has no addressable content');
  }

  private part(outputIndex: number, contentIndex: number, itemId: string): OutputContentPart {
    const part = this.content(this.item(outputIndex, itemId))[contentIndex];
    if (part === undefined) throw new CanonicalValidationError('$.stream.contentIndex', 'does not address an existing part');
    return part;
  }

  private setPart(outputIndex: number, contentIndex: number, part: OutputContentPart, itemId: string): void {
    const item = this.item(outputIndex, itemId);
    const content = [...this.content(item)];
    if (!Number.isInteger(contentIndex) || contentIndex < 0) throw new CanonicalValidationError('$.stream.contentIndex', 'must be non-negative');
    if (contentIndex > content.length) throw new CanonicalValidationError('$.stream.contentIndex', 'cannot create a sparse content list');
    if (item.type === 'reasoning' && part.type !== 'reasoning_text') {
      throw new CanonicalValidationError('$.stream.contentIndex', 'reasoning content only accepts reasoning_text parts');
    }
    content[contentIndex] = part;
    if (item.type === 'reasoning') this.setItem(outputIndex, { ...item, content: content as Extract<OutputContentPart, { type: 'reasoning_text' }>[] });
    else if (item.type === 'message' && item.role === 'assistant') this.setItem(outputIndex, { ...item, content });
  }

  private appendDelta(outputIndex: number, contentIndex: number, delta: string, itemId: string, eventType: keyof typeof textEventCarriers): void {
    const part = this.part(outputIndex, contentIndex, itemId);
    if (part.type !== textEventCarriers[eventType]) throw new CanonicalValidationError('$.stream.contentIndex', `target does not accept text deltas for ${eventType}`);
    this.setPart(outputIndex, contentIndex, appendText(part, delta, eventType), itemId);
  }

  private replaceText(outputIndex: number, contentIndex: number, text: string, itemId: string, eventType: keyof typeof textEventCarriers): void {
    const part = this.part(outputIndex, contentIndex, itemId);
    if (part.type !== textEventCarriers[eventType]) throw new CanonicalValidationError('$.stream.contentIndex', `target does not accept text values for ${eventType}`);
    if (part.type === 'output_text' || part.type === 'reasoning_text') this.setPart(outputIndex, contentIndex, { ...part, text }, itemId);
    else if (part.type === 'refusal') this.setPart(outputIndex, contentIndex, { ...part, refusal: text }, itemId);
    else if (part.type === 'output_audio') this.setPart(outputIndex, contentIndex, { ...part, transcript: text }, itemId);
    else throw new CanonicalValidationError('$.stream.contentIndex', 'target does not accept text values');
  }

  private appendAudio(outputIndex: number, contentIndex: number, delta: string, itemId: string): void {
    const part = this.part(outputIndex, contentIndex, itemId);
    if (part.type !== 'output_audio') throw new CanonicalValidationError('$.stream.audio', 'target is not output_audio');
    this.setPart(outputIndex, contentIndex, { ...part, data: (part.data ?? '') + delta }, itemId);
  }

  private replaceAudio(outputIndex: number, contentIndex: number, audio: string, itemId: string): void {
    const part = this.part(outputIndex, contentIndex, itemId);
    if (part.type !== 'output_audio') throw new CanonicalValidationError('$.stream.audio', 'target is not output_audio');
    this.setPart(outputIndex, contentIndex, { ...part, data: audio }, itemId);
  }

  private appendPayload(outputIndex: number, itemId: string, delta: string, eventType: keyof typeof payloadEventCarriers): void {
    const item = this.item(outputIndex, itemId);
    if (item.type !== payloadEventCarriers[eventType]) throw new CanonicalValidationError('$.stream.payload', `target item does not accept payload deltas for ${eventType}`);
    if (item.type === 'function_call' || item.type === 'mcp_call') this.setItem(outputIndex, { ...item, arguments: item.arguments + delta });
    else if (item.type === 'custom_tool_call') this.setItem(outputIndex, { ...item, input: item.input + delta });
    else if (item.type === 'code_interpreter_call') this.setItem(outputIndex, { ...item, code: (item.code ?? '') + delta });
    else throw new CanonicalValidationError('$.stream.payload', 'target item does not accept payload deltas');
  }

  private replacePayload(outputIndex: number, itemId: string, value: string, eventType: keyof typeof payloadEventCarriers): void {
    const item = this.item(outputIndex, itemId);
    if (item.type !== payloadEventCarriers[eventType]) throw new CanonicalValidationError('$.stream.payload', `target item does not accept payload values for ${eventType}`);
    if (item.type === 'function_call' || item.type === 'mcp_call') this.setItem(outputIndex, { ...item, arguments: value });
    else if (item.type === 'custom_tool_call') this.setItem(outputIndex, { ...item, input: value });
    else if (item.type === 'code_interpreter_call') this.setItem(outputIndex, { ...item, code: value });
    else throw new CanonicalValidationError('$.stream.payload', 'target item does not accept payload values');
  }

  private addProviderState(event: Extract<CanonicalStreamEvent, { type: 'response.provider_replay_state.added' }>): void {
    const item = this.item(event.outputIndex, event.itemId);
    if (event.contentIndex === undefined) {
      if (item.type === 'reasoning' && (
        event.state.type === 'openai.reasoning'
        || event.state.type === 'xai.reasoning'
        || event.state.type === 'anthropic.thinking'
        || event.state.type === 'minimax.thinking'
        || event.state.type === 'anthropic.redacted_thinking'
        || event.state.type === 'bedrock.reasoning'
        || event.state.type === 'bedrock.redacted_reasoning'
      )) {
        if (item.providerState !== undefined) throw new CanonicalValidationError('$.stream.providerState', 'carrier already owns provider replay state');
        this.setItem(event.outputIndex, { ...item, providerState: [event.state] });
        return;
      }
      if (item.type === 'function_call' && event.state.type === 'google.thought_signature') {
        if (item.providerState !== undefined) throw new CanonicalValidationError('$.stream.providerState', 'carrier already owns provider replay state');
        this.setItem(event.outputIndex, { ...item, providerState: [event.state] });
        return;
      }
      throw new CanonicalValidationError('$.stream.providerState', `${event.state.type} cannot target ${item.type}`);
    }

    const part = this.part(event.outputIndex, event.contentIndex, event.itemId);
    if ((part.type === 'output_text' || part.type === 'reasoning_text') && event.state.type === 'google.thought_signature') {
      if (part.providerState !== undefined) throw new CanonicalValidationError('$.stream.providerState', 'carrier already owns provider replay state');
      this.setPart(event.outputIndex, event.contentIndex, { ...part, providerState: [event.state] }, event.itemId);
      return;
    }
    if (part.type === 'output_audio' && event.state.type === 'openai.audio') {
      if (part.providerState !== undefined) throw new CanonicalValidationError('$.stream.providerState', 'carrier already owns provider replay state');
      this.setPart(event.outputIndex, event.contentIndex, { ...part, providerState: [event.state] }, event.itemId);
      return;
    }
    throw new CanonicalValidationError('$.stream.providerState', `${event.state.type} cannot target ${part.type}`);
  }

  private appendSummary(outputIndex: number, summaryIndex: number, delta: string, itemId: string): void {
    const item = this.item(outputIndex, itemId);
    if (item.type !== 'reasoning') throw new CanonicalValidationError('$.stream.summary', 'target is not reasoning');
    const summary = [...item.summary];
    if (summaryIndex > summary.length) throw new CanonicalValidationError('$.stream.summaryIndex', 'cannot create a sparse summary list');
    const prior = summary[summaryIndex] ?? { type: 'summary_text' as const, text: '' };
    summary[summaryIndex] = { ...prior, text: prior.text + delta };
    this.setItem(outputIndex, { ...item, summary });
  }

  private replaceSummary(outputIndex: number, summaryIndex: number, text: string, itemId: string): void {
    const item = this.item(outputIndex, itemId);
    if (item.type !== 'reasoning') throw new CanonicalValidationError('$.stream.summary', 'target is not reasoning');
    const summary = [...item.summary];
    if (summaryIndex > summary.length) throw new CanonicalValidationError('$.stream.summaryIndex', 'cannot create a sparse summary list');
    summary[summaryIndex] = { ...(summary[summaryIndex] ?? { type: 'summary_text' as const }), text };
    this.setItem(outputIndex, { ...item, summary });
  }
}

/** Folds a model invocation stream into one response per candidate, in candidate order. */
export function accumulateCanonicalStream(events: Iterable<ModelStreamEvent>): readonly CanonicalResponse[] {
  const accumulators = new Map<number, CanonicalStreamAccumulator>();
  for (const wrapped of events) {
    assertModelStreamEvent(wrapped);
    if (!isCandidateModelStreamEvent(wrapped)) {
      throw new CanonicalValidationError('$.stream', 'candidate response accumulation does not accept an invocation terminal');
    }
    const accumulator = accumulators.get(wrapped.responseIndex) ?? new CanonicalStreamAccumulator();
    accumulator.apply(wrapped.event);
    accumulators.set(wrapped.responseIndex, accumulator);
  }
  return [...accumulators.entries()].sort(([a], [b]) => a - b).map(([, accumulator]) => accumulator.value());
}

function mergeInvocationMetadata(
  current: InvocationMetadata | undefined,
  delta: InvocationMetadataDelta,
): InvocationMetadata {
  const id = delta.id ?? current?.id;
  if (id === undefined) throw new CanonicalValidationError('$.stream.invocation.id', 'must be observed before other invocation metadata');
  if (current?.id !== undefined && delta.id !== undefined && current.id !== delta.id) {
    throw new CanonicalValidationError('$.stream.invocation.id', 'changed within one invocation');
  }
  const stable = (key: 'providerInvocationId' | 'model' | 'createdAt', prior: string | number | null | undefined, next: string | number | null | undefined): string | number | null | undefined => {
    if (prior !== undefined && next !== undefined && prior !== next) throw new CanonicalValidationError(`$.stream.invocation.${key}`, 'changed within one invocation');
    return next ?? prior;
  };
  const providerInvocationId = stable('providerInvocationId', current?.providerInvocationId, delta.providerInvocationId) as string | null | undefined;
  const model = stable('model', current?.model, delta.model) as string | null | undefined;
  const createdAt = stable('createdAt', current?.createdAt, delta.createdAt) as number | null | undefined;
  return {
    id,
    ...(providerInvocationId !== undefined ? { providerInvocationId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(delta.usage !== undefined ? { usage: delta.usage } : current?.usage !== undefined ? { usage: current.usage } : {}),
  };
}

/** Accumulates candidate responses while merging wrapper metadata exactly once per invocation. */
export function accumulateModelInvocationStream(events: Iterable<ModelStreamEvent>): ModelInvocationResult {
  const accumulators = new Map<number, CanonicalStreamAccumulator>();
  const coordinates = new Map<number, { readonly responseIndex: number; readonly inputIndex: number; readonly candidateIndex: number }>();
  let invocation: InvocationMetadata | undefined;
  let invocationTerminal: ModelInvocationResult | undefined;
  for (const wrapped of events) {
    assertModelStreamEvent(wrapped);
    if (invocationTerminal !== undefined) {
      throw new CanonicalValidationError('$.stream', 'received an event after an invocation terminal');
    }
    if (!isCandidateModelStreamEvent(wrapped)) {
      if (accumulators.size !== 0) throw new CanonicalValidationError('$.stream', 'cannot mix invocation and candidate events');
      assertModelInvocationResult(wrapped.event.result);
      invocationTerminal = wrapped.event.result;
      continue;
    }
    const priorCoordinate = coordinates.get(wrapped.responseIndex);
    if (priorCoordinate !== undefined && (priorCoordinate.inputIndex !== wrapped.inputIndex || priorCoordinate.candidateIndex !== wrapped.candidateIndex)) {
      throw new CanonicalValidationError('$.stream.coordinate', 'changed within one response');
    }
    coordinates.set(wrapped.responseIndex, { responseIndex: wrapped.responseIndex, inputIndex: wrapped.inputIndex, candidateIndex: wrapped.candidateIndex });
    if (wrapped.invocation !== undefined) invocation = mergeInvocationMetadata(invocation, wrapped.invocation);
    const accumulator = accumulators.get(wrapped.responseIndex) ?? new CanonicalStreamAccumulator();
    accumulator.apply(wrapped.event);
    accumulators.set(wrapped.responseIndex, accumulator);
  }
  if (invocationTerminal !== undefined) return invocationTerminal;
  const ordered = [...accumulators.entries()].sort(([left], [right]) => left - right);
  const responses = ordered.map(([, accumulator]) => accumulator.value());
  if (responses.length > 1 && invocation === undefined) throw new CanonicalValidationError('$.stream.invocation', 'is required for a multi-response invocation');
  return {
    ...(invocation !== undefined ? { invocation } : {}),
    responses,
    coordinates: ordered.map(([responseIndex]) => coordinates.get(responseIndex)!),
  };
}
