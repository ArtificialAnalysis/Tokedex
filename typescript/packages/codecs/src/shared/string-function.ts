import { FidelityError, fidelityReport, type CanonicalResponse, type CanonicalResponseRequest, type InputItem, type ModelInvocationResult, type ModelStreamEvent, type OutputItem, type ProviderRequestFeature, type ToolChoiceTarget, type ToolDefinition } from '@tokedex/core/ir';
import type { ProviderClient } from '@tokedex/core';
import { duplicateToolNames } from './tool-names.js';

const CUSTOM_TOOL_INPUT = 'input';

export function customToolAsFunction(tool: Extract<ToolDefinition, { type: 'custom' }>): ToolDefinition {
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
    ...(tool.promptCacheBreakpoint !== undefined ? { promptCacheBreakpoint: tool.promptCacheBreakpoint } : {}),
    ...(tool.extensions !== undefined ? { extensions: tool.extensions } : {}),
  };
}

function customToolInput(argumentsJson: string, name: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(argumentsJson === '' ? '{}' : argumentsJson); } catch { throw new TypeError(`custom tool ${name} call arguments are not JSON`); }
  const value = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>)[CUSTOM_TOOL_INPUT] : undefined;
  if (typeof value !== 'string' || Object.keys(parsed as object).length !== 1) throw new TypeError(`custom tool ${name} call arguments are not a single string`);
  return value;
}

// Only top-level declarations are translated. A namespace may reuse the same name.
function isCustomCarrier(item: OutputItem, names: ReadonlySet<string> | undefined): item is Extract<OutputItem, { type: 'function_call' }> {
  return item.type === 'function_call' && item.namespace === undefined && names?.has(item.name) === true;
}

/** A completed function call to a declared custom tool, as the custom call it stands for. */
export function withCustomCall(item: OutputItem, customToolNames: ReadonlySet<string> | undefined): OutputItem {
  if (!isCustomCarrier(item, customToolNames)) return item;
  const { arguments: args, argumentsMalformed: _malformed, providerState: _state, type: _type, ...call } = item;
  return { ...call, type: 'custom_tool_call', input: customToolInput(args, item.name) };
}

function withEvent(packet: ModelStreamEvent, event: Record<string, unknown>): ModelStreamEvent {
  return { ...packet, event } as unknown as ModelStreamEvent;
}

/** Hold function argument fragments until the wrapped string can be decoded. */
export function customArgumentEvents(packet: ModelStreamEvent, names: ReadonlySet<string> | undefined, calls: Set<string>): readonly ModelStreamEvent[] | undefined {
  const { event } = packet;
  if (event.type === 'response.output_item.added' && isCustomCarrier(event.item, names)) {
    calls.add(event.item.id);
    const { arguments: _args, argumentsMalformed: _malformed, providerState: _state, type: _type, ...call } = event.item;
    return [withEvent(packet, { ...event, item: { ...call, type: 'custom_tool_call', input: '' } })];
  }
  // The function arguments only wrap the custom input, so it is sent whole
  // once they are complete.
  if (event.type === 'response.function_call_arguments.delta' && calls.has(event.itemId)) return [];
  if (event.type === 'response.function_call_arguments.done' && calls.has(event.itemId)) {
    const { name, value, type: _type, ...rest } = event;
    const input = customToolInput(value ?? '', name ?? '(unnamed)');
    return [
      ...(input === '' ? [] : [withEvent(packet, { ...rest, type: 'response.custom_tool_call_input.delta', delta: input })]),
      withEvent(packet, { ...rest, type: 'response.custom_tool_call_input.done', value: input }),
    ];
  }
  return undefined;
}

function unsupported(path: string, feature: string): never {
  throw new FidelityError([{ path, feature, fidelity: 'unsupported' }], 'request');
}

function lower(request: CanonicalResponseRequest, bestEffort: boolean, dialect: string | undefined): CanonicalResponseRequest {
  const custom = request.tools?.filter((tool) => tool.type === 'custom') ?? [];
  const items: readonly InputItem[] = [request.input, request.instructions].flatMap((field) => Array.isArray(field) ? field : []);
  const choice = request.toolChoice;
  const customChoice = typeof choice === 'object' && choice !== null && (
    choice.type === 'custom' || choice.type === 'allowed_tools' && choice.tools.some((target) => target.type === 'custom')
  );
  if (!custom.length && !customChoice && !items.some((item) => item.type === 'custom_tool_call' || item.type === 'custom_tool_call_output')) return request;
  if (!bestEffort) unsupported('$.tools', 'custom tool approximation');
  const names = new Set(custom.map((tool) => tool.name));
  const duplicates = duplicateToolNames(request.tools, names);
  if (duplicates.length > 0) throw new FidelityError(duplicates, 'request');
  function lowerTarget(target: ToolChoiceTarget, path: string): ToolChoiceTarget {
    if (target.type !== 'custom') return target;
    if (!target.name || !names.has(target.name)) unsupported(path, 'undeclared custom tool');
    return { type: 'function', name: target.name };
  }
  const tools = request.tools?.map((tool, index) => {
    if (tool.type !== 'custom') return tool;
    if (tool.format != null && tool.format['type'] !== 'text') unsupported(`$.tools[${index}].format`, 'custom tool grammar');
    // The field was for a custom tool. The other APIs refuse one on a function too.
    const raw = dialect === 'openai.responses' ? Object.entries(tool.extensions?.[dialect] ?? {}).find(([, value]) => value !== null) : undefined;
    if (raw !== undefined) unsupported(`$.tools[${index}].extensions.openai.responses.${raw[0]}`, 'raw field on a custom tool sent as a function');
    return customToolAsFunction(tool);
  });
  const history = (field: 'input' | 'instructions') => !Array.isArray(request[field]) ? {} : { [field]: request[field].map((item: InputItem, index: number): InputItem => {
    if (item.type !== 'custom_tool_call' && item.type !== 'custom_tool_call_output') return item;
    if (item.type === 'custom_tool_call' && item.namespace !== undefined) unsupported(`$.${field}[${index}]`, 'custom tool metadata');
    if (item.type === 'custom_tool_call_output') return { ...item, type: 'function_call_output' };
    const { input: value, ...rest } = item;
    return { ...rest, type: 'function_call', arguments: JSON.stringify({ input: value }) };
  }) };
  const lowered = { ...request, ...history('input'), ...history('instructions'), ...(tools === undefined ? {} : { tools }) };
  if (!customChoice) return lowered;
  const toolChoice = choice.type === 'allowed_tools'
    ? { ...choice, tools: choice.tools.map((target, index) => lowerTarget(target, `$.toolChoice.tools[${index}]`)) }
    : lowerTarget(choice, '$.toolChoice');
  return { ...lowered, toolChoice };
}

function restore(request: CanonicalResponseRequest) {
  const names = new Set(request.tools?.flatMap((tool) => tool.type === 'custom' ? [tool.name] : []));
  const calls = new Set<string>();
  const response = (r: CanonicalResponse): CanonicalResponse => ({ ...r, output: r.output.map((item) => withCustomCall(item, names)) });
  const result = (r: ModelInvocationResult): ModelInvocationResult => ({ ...r, responses: r.responses.map(response) });
  let sequenceNumber = 0;
  function events(packet: ModelStreamEvent): readonly ModelStreamEvent[] {
    const e = packet.event;
    if (e.type === 'invocation.completed') return [withEvent(packet, { ...e, result: result(e.result) })];
    const projected = customArgumentEvents(packet, names, calls);
    if (projected !== undefined) return projected;
    if (e.type === 'response.output_item.done') return [withEvent(packet, { ...e, item: withCustomCall(e.item, names) })];
    if ('response' in e && e.response !== undefined) return [withEvent(packet, { ...e, response: response(e.response) })];
    return [packet];
  }
  return { result, events: (packet: ModelStreamEvent) => events(packet).map((p) => withEvent(p, { ...p.event, sequenceNumber: sequenceNumber++ })) };
}

/** Wrap only an approved compiled operation whose underlying codec serves functions. */
export function withStringFunctionTools(provider: ProviderClient): ProviderClient {
  const { analyzeRequest, invoke, streamEvents } = provider;
  return {
    ...provider,
    ...(analyzeRequest && { analyzeRequest: (request, policy) => {
      let wire: CanonicalResponseRequest;
      try {
        wire = lower(request, policy === 'best_effort', provider.profile?.dialect);
      } catch (error) {
        if (!(error instanceof FidelityError)) throw error;
        return { ...fidelityReport(error.issues, policy), features: new Set<ProviderRequestFeature>() };
      }
      return analyzeRequest.call(provider, wire, policy);
    } }),
    ...(invoke && { invoke: async (request, context) => {
      const wire = lower(request, context.fidelity.policy === 'best_effort', provider.profile?.dialect);
      const result = await invoke.call(provider, wire, context);
      return wire === request ? result : restore(request).result(result);
    } }),
    ...(streamEvents && { streamEvents: async function* (request, context) {
      const wire = lower(request, context.fidelity.policy === 'best_effort', provider.profile?.dialect);
      const packets = streamEvents.call(provider, wire, context);
      if (wire === request) { yield* packets; return; }
      const projection = restore(request);
      for await (const packet of packets) yield* projection.events(packet);
    } }),
  };
}
