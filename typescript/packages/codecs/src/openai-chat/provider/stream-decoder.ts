import { ChatWebSearch, chatSearchUsage } from '../web-search.js';
import {
  CanonicalStreamAccumulator,
  type OutputItem,
  type OutputContentPart,
  type Termination,
  type ModelStreamEvent,
  type ProviderProfile,
  type Usage,
  type ProviderIngressContext,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  createCanonicalIdGenerator,
  type JsonObject,
  canonicalJson,
} from '@tokedex/core/ir';
import { type RawUsage, rawUsage, completeUsageAccumulator } from './usage.js';
import type { OpenAiChatHostConventions } from './host-conventions.js';
import { string, finite as number, object } from '../../shared/wire.js';
import { plainReasoningEnvelope } from './reasoning-replay.js';
import {
  callArguments,
  assertAssistantDelta,
  reasoningText,
  refuseChunkLogprobs,
  rawLogprobsObject,
  assertFunctionToolCall,
  chatPlaces,
  termination,
} from './decode-response.js';
import { chunkLanes, contentChunks } from './content-chunks.js';
import { extractToolCallSignature } from '../../shared/tool-call-signature.js';
import { customToolInput } from './tools.js';
import { responseStatus } from '../../shared/termination.js';
import { carriesContent } from '../../shared/unknown-event.js';
import { UnknownMembers } from '../../shared/unknown-members.js';

interface ChoiceStreamState {
  readonly search?: ChatWebSearch;
  readonly responseIndex: number;
  readonly candidateIndex: number;
  readonly responseId: string;
  readonly providerResponseId: string;
  readonly accumulator: CanonicalStreamAccumulator;
  readonly assistantMessageId: string;
  sequence: number;
  nextOutputIndex: number;
  active?: { type: 'text' | 'refusal' | 'reasoning'; outputIndex: number; item: OutputItem; content: OutputContentPart };
  // Whether the active reasoning's latest thinking chunk was left open.
  reasoningOpen?: boolean;
  // A chunk list and a refusal are refused together, in one delta or in separate ones.
  chunkListSeen?: boolean;
  refusalSeen?: boolean;
  // `argumentShape` is how a call's object-or-string arguments have arrived so far.
  readonly tools: Map<number,
    | { outputIndex: number; item: Extract<OutputItem, { type: 'function_call' }>; argumentShape?: 'fragments' | 'object' }
    // A custom tool's arguments are buffered: its input is the one string
    // they carry, known only once they are complete.
    | { outputIndex: number; item: Extract<OutputItem, { type: 'custom_tool_call' }>; arguments: string; argumentShape?: 'fragments' | 'object' }>;
  // The tools key each wire index now feeds, once a new call id reused the index.
  readonly toolKeys: Map<number, number>;
  termination?: Termination;
  model: string;
  createdAt: number;
  // Some hosts (Moonshot) report usage only inside the choice when the
  // request did not ask for a top-level usage chunk. Kept raw: it is read
  // only when no top-level usage arrives.
  choiceUsage?: RawUsage[];
}

const DIALECT = 'openai.chat-completions';

/** The name of a frame that is no chunk of the answer, such as a host's own progress event. Undefined for one without choices that is, such as the usage. */
function unknownEventType(frame: Record<string, unknown>): string | undefined {
  if (frame['usage'] != null || frame['error'] != null || frame['object'] === 'chat.completion.chunk' || Object.keys(frame).length === 0) return undefined;
  for (const name of [frame['type'], frame['object']]) if (typeof name === 'string' && name !== '') return name;
  return 'unnamed';
}

export interface OpenAiChatStreamDecoder {
  decode(raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

function keepChoiceUsage(state: ChoiceStreamState, raw: unknown, conventions: OpenAiChatHostConventions): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
  const snapshot = rawUsage(raw as Record<string, unknown>, conventions);
  if (Object.values(snapshot).every((count) => count === undefined)) return;
  (state.choiceUsage ??= []).push(snapshot);
}

function choiceUsage(state: ChoiceStreamState, profile: ProviderProfile): Usage | undefined {
  if (state.choiceUsage === undefined) return undefined;
  const accumulator = completeUsageAccumulator(profile);
  let usage: Usage | undefined;
  for (const snapshot of state.choiceUsage) usage = accumulator.apply(snapshot);
  return usage;
}

export function createOpenAiChatStreamDecoder(context: ProviderIngressContext, conventions: OpenAiChatHostConventions = {}): OpenAiChatStreamDecoder {
  const states = new Map<number, ChoiceStreamState>();
  let latestUsage: Usage | undefined;
  let searchUsage: CanonicalResponse['extensions'];
  // DigitalOcean sends one complete usage report per server-side tool round,
  // all under the same completion id. These are per-round totals.
  const usageAccumulator = completeUsageAccumulator(conventions.webSearchTool === 'orchestrated'
    ? { ...context.profile, usage: { ...context.profile.usage, streaming: 'delta' } }
    : context.profile);
  let providerResponseId: string | undefined;
  const unknown = new UnknownMembers();
  // Events nobody has named that came before the first choice.
  const early: [type: string, event: Record<string, unknown>][] = [];

  const wrap = (state: ChoiceStreamState, event: CanonicalStreamEvent): ModelStreamEvent => {
    state.accumulator.apply(event);
    return { responseIndex: state.responseIndex, inputIndex: 0, candidateIndex: state.candidateIndex, event };
  };
  const base = (state: ChoiceStreamState) => ({ sequenceNumber: state.sequence++, responseId: state.responseId });
  const unknownEvent = (state: ChoiceStreamState, type: string, event: Record<string, unknown>): ModelStreamEvent => wrap(state, {
    type: 'opaque', ...base(state), dialect: DIALECT, nativeType: type, data: canonicalJson(event) as JsonObject,
  });
  const snapshot = (state: ChoiceStreamState, status: CanonicalResponse['status']): CanonicalResponse => ({
    id: state.responseId, providerResponseId: state.providerResponseId, object: 'response', provider: context.profile.provider,
    model: state.model, createdAt: state.createdAt, status, output: [],
  });
  const ensure = (candidateIndex: number, rawResponse: Record<string, unknown>, out: ModelStreamEvent[]): ChoiceStreamState => {
    const existing = states.get(candidateIndex);
    if (existing !== undefined) return existing;
    const nativeId = string(rawResponse['id'], '$.id');
    if (providerResponseId !== undefined && providerResponseId !== nativeId) throw new TypeError('OpenAI stream response id changed');
    providerResponseId = nativeId;
    const responseIndex = states.size;
    const state: ChoiceStreamState = {
      ...(conventions.webSearchTool === undefined ? {} : { search: new ChatWebSearch(conventions.webSearchTool) }),
      responseIndex, candidateIndex, providerResponseId: nativeId,
      responseId: context.publicResponseIdFor({ inputIndex: 0, candidateIndex }, nativeId),
      accumulator: new CanonicalStreamAccumulator(), assistantMessageId: createCanonicalIdGenerator().next('message'), sequence: 0, nextOutputIndex: 0, tools: new Map(), toolKeys: new Map(),
      model: typeof rawResponse['model'] === 'string' && rawResponse['model'] !== '' ? rawResponse['model'] : (context.requestModel ?? ''),
      createdAt: number(rawResponse['created']) ?? Math.floor(Date.now() / 1000),
    };
    states.set(candidateIndex, state);
    out.push(wrap(state, { type: 'response.created', ...base(state), response: snapshot(state, 'in_progress') }));
    for (const [type, event] of early.splice(0)) out.push(unknownEvent(state, type, event));
    return state;
  };
  const closeActive = (state: ChoiceStreamState, out: ModelStreamEvent[]): void => {
    const active = state.active;
    if (active === undefined) return;
    if (state.search !== undefined && active.content.type === 'output_text' && active.item.type === 'message' && active.item.role === 'assistant') {
      const annotations = state.search.annotations(active.content.text);
      active.content = { ...active.content, annotations };
      active.item = { ...active.item, content: [active.content] };
      annotations.forEach((annotation, annotationIndex) => out.push(wrap(state, {
        type: 'response.output_text.annotation.added', ...base(state), itemId: active.item.id,
        outputIndex: active.outputIndex, contentIndex: 0, annotationIndex, annotation,
      })));
    }
    out.push(wrap(state, { type: active.type === 'text' ? 'response.output_text.done' : active.type === 'refusal' ? 'response.refusal.done' : 'response.reasoning_text.done', ...base(state), itemId: active.item.id, outputIndex: active.outputIndex, contentIndex: 0, ...(active.type === 'refusal' ? { refusal: (active.content as Extract<OutputContentPart, { type: 'refusal' }>).refusal } : { text: (active.content as Extract<OutputContentPart, { type: 'output_text' | 'reasoning_text' }>).text }) }));
    out.push(wrap(state, { type: 'response.content_part.done', ...base(state), itemId: active.item.id, outputIndex: active.outputIndex, contentIndex: 0, part: active.content }));
    // Reasoning whose latest thinking chunk was left open ends unfinished, as buffered.
    active.item = { ...active.item, status: active.type === 'reasoning' && state.reasoningOpen === true ? 'incomplete' : 'completed' } as OutputItem;
    delete state.reasoningOpen;
    if (active.item.type === 'reasoning' && conventions.plainReasoningEnvelope === true) {
      active.item = { ...active.item, encryptedContent: plainReasoningEnvelope(active.item.content.map((part) => part.text).join('')) };
    }
    out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex: active.outputIndex, item: active.item }));
    delete state.active;
  };
  const emitSearches = (state: ChoiceStreamState, out: ModelStreamEvent[], final: boolean): void => {
    for (const item of state.search?.takeCalls(state.assistantMessageId, final) ?? []) {
      const outputIndex = state.nextOutputIndex++;
      out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex, item: { ...item, status: 'in_progress' } }));
      out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex, item }));
    }
  };
  const finishSearchRound = (state: ChoiceStreamState, out: ModelStreamEvent[]): void => {
    for (const { item, outputIndex } of state.search?.finishRound() ?? []) {
      out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex, item }));
    }
  };
  // An object is a call's whole arguments, so it can neither follow nor precede string fragments.
  const streamedArguments = (tool: { argumentShape?: 'fragments' | 'object' }, value: unknown): string | undefined => {
    const args = callArguments(value, conventions, '$.choices[].delta.tool_calls[].function.arguments');
    if (args === undefined || (typeof value === 'string' && value === '')) return args;
    const shape = typeof value === 'string' ? 'fragments' : 'object';
    if (tool.argumentShape === 'object' || (shape === 'object' && tool.argumentShape === 'fragments')) throw new TypeError('$.choices[].delta.tool_calls[].function.arguments: object arguments must carry the whole call in one delta');
    tool.argumentShape = shape;
    return args;
  };
  const textDelta = (state: ChoiceStreamState, type: 'text' | 'refusal' | 'reasoning', delta: string, out: ModelStreamEvent[], rawLogprobs?: JsonObject): void => {
    if (state.active?.type !== type) {
      closeActive(state, out);
      const id = createCanonicalIdGenerator().next(type === 'reasoning' ? 'reasoning' : 'message');
      const content: OutputContentPart = type === 'text' ? { type: 'output_text', text: '', annotations: [] } : type === 'refusal' ? { type: 'refusal', refusal: '' } : { type: 'reasoning_text', text: '' };
      const item: OutputItem = type === 'reasoning'
        ? { type: 'reasoning', id, idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'in_progress', content: [content as Extract<OutputContentPart, { type: 'reasoning_text' }>], summary: [] }
        : { type: 'message', id, idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'in_progress', role: 'assistant', content: [content] };
      const outputIndex = state.nextOutputIndex++;
      state.active = { type, outputIndex, item, content };
      out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex, item }));
      out.push(wrap(state, { type: 'response.content_part.added', ...base(state), itemId: id, outputIndex, contentIndex: 0, part: content }));
    }
    const active = state.active;
    if (active === undefined) return;
    active.content = active.content.type === 'output_text' ? { ...active.content, text: active.content.text + delta } : active.content.type === 'refusal' ? { ...active.content, refusal: active.content.refusal + delta } : active.content.type === 'reasoning_text' ? { ...active.content, text: active.content.text + delta } : active.content;
    if (active.item.type === 'reasoning' && active.content.type === 'reasoning_text') active.item = { ...active.item, content: [active.content] };
    else if (active.item.type === 'message' && active.item.role === 'assistant') active.item = { ...active.item, content: [active.content] };
    const eventType = type === 'text' ? 'response.output_text.delta' : type === 'refusal' ? 'response.refusal.delta' : 'response.reasoning_text.delta';
    out.push(wrap(state, {
      type: eventType, ...base(state), itemId: active.item.id, outputIndex: active.outputIndex, contentIndex: 0, delta,
      ...(rawLogprobs !== undefined ? { extensions: { 'openai.chat': { logprobs: rawLogprobs } } } : {}),
    }));
  };

  return {
    decode(raw) {
      const wire = object(raw, '$');
      const out: ModelStreamEvent[] = [];
      if (wire['usage'] !== undefined && wire['usage'] !== null) {
        latestUsage = usageAccumulator.apply(rawUsage(object(wire['usage'], '$.usage'), conventions));
        searchUsage = chatSearchUsage(wire['usage'], conventions) ?? searchUsage;
      }
      const choices = wire['choices'];
      if (!Array.isArray(choices)) {
        const type = unknownEventType(wire);
        if (type === undefined) return out;
        if (carriesContent(DIALECT, type)) throw new TypeError(`unsupported OpenAI Chat content event ${JSON.stringify(type)}`);
        const first = states.values().next().value;
        if (first === undefined) early.push([type, wire]);
        else out.push(unknownEvent(first, type, wire));
        return out;
      }
      unknown.note(wire, chatPlaces(conventions));
      for (const rawChoice of choices) {
        const choice = object(rawChoice, '$.choices[]');
        const candidateIndex = number(choice['index']) ?? 0;
        const state = ensure(candidateIndex, wire, out);
        keepChoiceUsage(state, choice['usage'], conventions);
        const delta = typeof choice['delta'] === 'object' && choice['delta'] !== null ? choice['delta'] as Record<string, unknown> : {};
        assertAssistantDelta(delta, '$.choices[].delta', conventions);
        for (const item of state.search?.resume(delta, state.assistantMessageId, state.nextOutputIndex) ?? []) {
          out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex: state.nextOutputIndex++, item }));
        }
        state.search?.observe(delta);
        // A confirmed server round precedes its resumed answer. A summary
        // received after the text stays after it, even if it cites the text.
        if (state.search && state.active?.type !== 'text') emitSearches(state, out, false);
        const reasoning = reasoningText(delta, '$.choices[].delta', conventions);
        if (reasoning !== undefined && reasoning !== '') textDelta(state, 'reasoning', reasoning, out);
        if (Array.isArray(delta['content'])) {
          refuseChunkLogprobs(choice['logprobs'], '$.choices[].logprobs');
          state.chunkListSeen = true;
        }
        if (delta['refusal'] != null) state.refusalSeen = true;
        if (state.chunkListSeen === true && state.refusalSeen === true) throw new TypeError('$.choices[].delta.refusal: Mistral content chunks carry no refusal');
        if (Array.isArray(delta['content'])) {
          // Mistral streams thinking as chunk lists, often marked closed mid-thought or
          // with no closed key, and may send the answer in the same list or as strings.
          // Only closed: false keeps the reasoning open; text after it ends the item incomplete,
          // and a later thinking chunk without closed: false completes it.
          for (const fragment of chunkLanes(contentChunks(delta['content'], '$.choices[].delta.content'))) {
            if (fragment.text !== '') textDelta(state, fragment.lane, fragment.text, out);
            if (fragment.lane === 'reasoning' && state.active?.type === 'reasoning') state.reasoningOpen = fragment.open;
          }
        } else if (typeof delta['content'] === 'string' && delta['content'] !== '') textDelta(state, 'text', delta['content'], out, rawLogprobsObject(choice['logprobs']));
        if (typeof delta['refusal'] === 'string' && delta['refusal'] !== '') textDelta(state, 'refusal', delta['refusal'], out);
        const calls = state.search?.clientCalls(delta['tool_calls']) ?? delta['tool_calls'];
        // Some hosts send an empty call list beside each text delta.
        if (Array.isArray(calls) && calls.length > 0) {
          // A provider can send citations for this same turn after the
          // client function. Keep the text open until they can be attached.
          if (!state.search || state.active?.type !== 'text') closeActive(state, out);
          for (const rawCall of calls) {
            const call = object(rawCall, '$.choices[].delta.tool_calls[]');
            const toolIndex = number(call['index']);
            if (toolIndex === undefined) throw new TypeError('tool call delta requires index');
            // A continuation delta may send an empty or null id or name; neither replaces the value already accumulated.
            const callId = typeof call['id'] === 'string' && call['id'] !== '' ? call['id'] : undefined;
            const fn = typeof call['function'] === 'object' && call['function'] !== null ? call['function'] as Record<string, unknown> : {};
            let toolKey = state.toolKeys.get(toolIndex) ?? toolIndex;
            let tool = state.tools.get(toolKey);
            // Some hosts repeat empty metadata on argument fragments of a declared call.
            const argumentFragment = tool !== undefined && call['type'] === '' && callId === undefined
              && (fn['name'] == null || fn['name'] === '') && typeof fn['arguments'] === 'string';
            if (!argumentFragment) assertFunctionToolCall(call, '$.choices[].delta.tool_calls[]');
            // Some hosts send each whole call at index 0: a named delta with a new id starts a new call.
            if (tool !== undefined && callId !== undefined && typeof fn['name'] === 'string' && fn['name'] !== '' && tool.item.callIdSource === 'provider' && tool.item.callId !== callId) {
              toolKey = Math.max(...state.tools.keys()) + 1;
              state.toolKeys.set(toolIndex, toolKey);
              tool = undefined;
            }
            // vLLM can number a call's last fragment one too high: with neither id nor name it continues the latest call.
            const latest = [...state.tools.keys()].at(-1);
            if (tool === undefined && latest !== undefined && callId === undefined && (fn['name'] == null || fn['name'] === '')) {
              toolKey = latest;
              state.toolKeys.set(toolIndex, toolKey);
              tool = state.tools.get(toolKey);
            }
            const custom = conventions.customToolsAsStringFunctions === true
              && typeof fn['name'] === 'string' && context.customToolNames?.has(fn['name']) === true;
            if (tool === undefined && custom) {
              const item: Extract<OutputItem, { type: 'custom_tool_call' }> = {
                type: 'custom_tool_call', id: createCanonicalIdGenerator().next('call'), idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'in_progress',
                callId: callId ?? createCanonicalIdGenerator().next('call'),
                callIdSource: callId !== undefined ? 'provider' : 'router', name: fn['name'] as string, input: '',
              };
              tool = { outputIndex: state.nextOutputIndex++, item, arguments: '' };
              state.tools.set(toolKey, tool);
              out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex: tool.outputIndex, item }));
            }
            if (tool !== undefined && 'arguments' in tool && tool.item.type === 'custom_tool_call') {
              if (typeof fn['name'] === 'string' && fn['name'] !== '' && fn['name'] !== tool.item.name) throw new TypeError('custom tool call delta renames the call');
              if (callId !== undefined) tool.item = { ...tool.item, callId, callIdSource: 'provider' };
              tool.arguments += streamedArguments(tool, fn['arguments']) ?? '';
              continue;
            }
            if (tool !== undefined && custom) throw new TypeError('a tool call delta names a custom tool after the call began');
            if (tool === undefined) {
              const signature = extractToolCallSignature(call['extra_content']);
              const item: Extract<OutputItem, { type: 'function_call' }> = {
                type: 'function_call', id: createCanonicalIdGenerator().next('call'), idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'in_progress',
                callId: callId ?? createCanonicalIdGenerator().next('call'),
                callIdSource: callId !== undefined ? 'provider' : 'router', name: typeof fn['name'] === 'string' ? fn['name'] : '', arguments: '',
                ...(signature !== undefined ? { providerState: [{ type: 'google.thought_signature', signature, encoding: 'base64' }] } : {}),
              };
              tool = { outputIndex: state.nextOutputIndex++, item };
              state.tools.set(toolKey, tool);
              out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex: tool.outputIndex, item }));
            }
            if (tool.item.type !== 'function_call') throw new TypeError('tool call delta lost its function call');
            const args = streamedArguments(tool, fn['arguments']);
            tool.item = { ...tool.item, ...(callId !== undefined ? { callId, callIdSource: 'provider' } : {}), ...(typeof fn['name'] === 'string' && fn['name'] !== '' ? { name: fn['name'] } : {}), ...(args !== undefined ? { arguments: tool.item.arguments + args } : {}) };
            if (args !== undefined && args !== '') out.push(wrap(state, { type: 'response.function_call_arguments.delta', ...base(state), itemId: tool.item.id, outputIndex: tool.outputIndex, delta: args }));
          }
        }
        const finish = choice['finish_reason'];
        if (finish != null) {
          if (state.search?.endRound(finish, state.tools.size > 0)) {
            closeActive(state, out);
            finishSearchRound(state, out);
          }
          else state.termination = termination(finish, state.tools.size > 0, conventions);
        }
      }
      return out;
    },
    finish() {
      const out: ModelStreamEvent[] = [];
      const orderedStates = [...states.values()].sort((a, b) => a.responseIndex - b.responseIndex);
      if (orderedStates.length === 0) throw new TypeError('OpenAI Chat stream ended without any candidates');
      if (orderedStates.some((state) => state.termination === undefined)) throw new TypeError('OpenAI Chat stream ended before every candidate had a finish reason');
      for (const state of orderedStates) {
        closeActive(state, out);
        finishSearchRound(state, out);
        emitSearches(state, out, true);
        for (const tool of [...state.tools.values()].sort((a, b) => a.outputIndex - b.outputIndex)) {
          if ('arguments' in tool && tool.item.type === 'custom_tool_call') {
            const input = customToolInput(tool.arguments, tool.item.name);
            if (input !== '') out.push(wrap(state, { type: 'response.custom_tool_call_input.delta', ...base(state), itemId: tool.item.id, outputIndex: tool.outputIndex, delta: input }));
            out.push(wrap(state, { type: 'response.custom_tool_call_input.done', ...base(state), itemId: tool.item.id, outputIndex: tool.outputIndex, value: input }));
            out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex: tool.outputIndex, item: { ...tool.item, input, status: 'completed' as const } }));
            continue;
          }
          if (tool.item.type !== 'function_call') continue;
          out.push(wrap(state, { type: 'response.function_call_arguments.done', ...base(state), itemId: tool.item.id, outputIndex: tool.outputIndex, name: tool.item.name, value: tool.item.arguments }));
          const doneItem = { ...tool.item, status: 'completed' as const };
          out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex: tool.outputIndex, item: doneItem }));
        }
        const accumulated = state.accumulator.current();
        const output = accumulated?.output ?? [];
        const finalTermination = state.termination ?? termination(undefined, state.tools.size > 0, conventions);
        const status = responseStatus(finalTermination);
        // A top-level usage chunk wins; choice usage is used only without one, never added to it.
        const responseUsage = orderedStates.length === 1 ? latestUsage ?? choiceUsage(state, context.profile) : undefined;
        const response = unknown.on({
          id: state.responseId, providerResponseId: state.providerResponseId, object: 'response', provider: context.profile.provider,
          model: state.model, createdAt: state.createdAt, completedAt: Math.floor(Date.now() / 1000), status, output,
          ...(searchUsage !== undefined ? { extensions: searchUsage } : {}),
          ...(responseUsage !== undefined ? { usage: responseUsage } : {}), termination: finalTermination,
        });
        const type = status === 'failed' ? 'response.failed' : status === 'incomplete' ? 'response.incomplete' : 'response.completed';
        const wrapped = wrap(state, { type, ...base(state), response });
        out.push(state.responseIndex === 0 && orderedStates.length > 1 ? {
          ...wrapped,
          invocation: {
            id: orderedStates[0]!.responseId,
            ...(providerResponseId !== undefined ? { providerInvocationId: providerResponseId } : {}),
            model: state.model,
            createdAt: state.createdAt,
            ...(latestUsage !== undefined ? { usage: latestUsage } : {}),
          },
        } : wrapped);
      }
      return out;
    },
  };
}
