import {
  type CanonicalResponseRequest,
  type FunctionCallItem,
  type InputItem,
  type ToolDefinition,
  type FidelityPolicy,
  FidelityError,
} from '@tokedex/core/ir';
import { requestItems } from './content-parts.js';
import { toolCallSignatureField } from '../../shared/tool-call-signature.js';
import type { OpenAiChatHostConventions } from './host-conventions.js';

// A custom tool's single string rides this function argument.
export const CUSTOM_TOOL_INPUT = 'input';

/** The custom tool names a request declares, for the decoders. */
export function openAiChatCustomToolNames(request: CanonicalResponseRequest): ReadonlySet<string> {
  return new Set([
    ...(request.tools ?? []).flatMap((tool) => tool.type === 'custom' ? [tool.name] : []),
    ...requestItems(request).flatMap((item) => item.type === 'custom_tool_call' ? [item.name] : []),
  ]);
}

/** A declared custom tool's call: the string its single argument carries. */
export function customToolInput(argumentsJson: string, name: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(argumentsJson === '' ? '{}' : argumentsJson); } catch { throw new TypeError(`custom tool ${name} call arguments are not JSON`); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError(`custom tool ${name} call arguments are not an object`);
  const value = (parsed as Record<string, unknown>)[CUSTOM_TOOL_INPUT];
  if (Object.keys(parsed).length !== 1 || typeof value !== 'string') throw new TypeError(`custom tool ${name} call arguments are not a single string`);
  return value;
}

export function toolCall(item: FunctionCallItem): Record<string, unknown> {
  const signature = item.providerState?.find((state) => state.type === 'google.thought_signature');
  return {
    id: item.callId,
    type: 'function',
    function: { name: item.name, arguments: item.arguments },
    ...toolCallSignatureField(signature?.type === 'google.thought_signature' ? signature.signature : undefined),
  };
}

// One renamer per request numbers calls across the instructions, then the input.
export function kimiToolCallIds(): (items: readonly InputItem[]) => readonly InputItem[] {
  const renamed = new Map<string, string>();
  let calls = 0;
  return (items) => items.map((item) => {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const callId = `functions.${item.name}:${calls}`;
      calls += 1;
      renamed.set(item.callId, callId);
      return { ...item, callId };
    }
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const callId = renamed.get(item.callId);
      return callId === undefined ? item : { ...item, callId };
    }
    return item;
  });
}

export function encodeTool(tool: ToolDefinition, index: number, conventions: OpenAiChatHostConventions, policy: FidelityPolicy): unknown {
  if (tool.type === 'web_search' && policy === 'best_effort' && conventions.webSearchTool !== undefined && Object.keys(tool).length === 1) {
    return { type: conventions.webSearchTool === 'orchestrated' ? 'web_search' : conventions.webSearchTool };
  }
  if (tool.type === 'custom' && conventions.customToolsAsStringFunctions === true) {
    return {
      type: 'function',
      function: {
        name: tool.name,
        ...(conventions.explicitFunctionStrictDefault ? { strict: false } : {}),
        ...(tool.description != null ? { description: tool.description } : {}),
        parameters: {
          type: 'object',
          properties: {
            [CUSTOM_TOOL_INPUT]: {
              type: 'string',
              ...(tool.format != null ? { description: `Input constrained by the caller's custom format: ${JSON.stringify(tool.format)}` } : {}),
            },
          },
          required: [CUSTOM_TOOL_INPUT],
          additionalProperties: false,
        },
      },
    };
  }
  if (tool.type !== 'function') throw new FidelityError([{ path: `$.tools[${index}]`, feature: tool.type, fidelity: 'unsupported' }]);
  return {
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description !== undefined && tool.description !== null ? { description: tool.description } : {}),
      ...(Object.prototype.hasOwnProperty.call(tool, 'parameters') ? { parameters: tool.parameters } : {}),
      ...(tool.strict != null || conventions.explicitFunctionStrictDefault ? { strict: tool.strict ?? false } : {}),
    },
  };
}

export function encodeToolChoice(choice: NonNullable<CanonicalResponseRequest['toolChoice']>, conventions: OpenAiChatHostConventions = {}): unknown {
  if (typeof choice === 'string') return choice;
  if (choice.type === 'custom' && conventions.customToolsAsStringFunctions === true && choice.name !== undefined) {
    return { type: 'function', function: { name: choice.name } };
  }
  if (choice.type !== 'function' || choice.name === undefined) throw new FidelityError([{ path: '$.toolChoice', feature: choice.type, fidelity: 'unsupported' }]);
  return { type: 'function', function: { name: choice.name } };
}

// The tool a named choice forces on a host that takes it as `required`. A
// choice naming no declared tool is sent as it came, for the host to refuse.
export function namedChoiceAsRequired(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): string | undefined {
  const choice = request.toolChoice;
  if (conventions.namedToolChoiceAsRequired !== true || typeof choice !== 'object' || choice === null) return undefined;
  if (choice.type !== 'function' && !(choice.type === 'custom' && conventions.customToolsAsStringFunctions === true)) return undefined;
  return request.tools?.some((tool) => (tool.type === 'function' || tool.type === 'custom') && tool.name === choice.name) === true ? choice.name : undefined;
}
