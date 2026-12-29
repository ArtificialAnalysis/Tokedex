import {
  type ToolDefinition,
  type ProviderEgressContext,
  FidelityError,
  type JsonValue,
  type FunctionInputSchemaTarget,
  type FunctionTool,
  type CanonicalResponseRequest,
} from '@tokedex/core/ir';
import { mergeExtension } from '../wire-common.js';
import { ownFieldsToWire } from '../../shared/wire.js';
import { configuredToolConfigToWire } from './configured-tools.js';

export const MAX_NESTED_TOOL_DEPTH = 8;

export function tool(tool: ToolDefinition, index: number, context: ProviderEgressContext | undefined, depth = 0): unknown {
  const path = `$.tools[${index}]`;
  if (tool.type === 'function') {
    // The request analysis reports a cache breakpoint here.
    const { extensions: _extensions, promptCacheBreakpoint: _mark, description, ...rest } = tool;
    return mergeExtension({ type: 'function', name: tool.name, ...(description != null ? { description } : {}), ...ownFieldsToWire(rest) }, tool, path);
  }
  if (tool.type === 'mcp') {
    if (context === undefined) throw new FidelityError([{ path, feature: 'MCP tool declaration analysis without egress context', fidelity: 'unsupported' }]);
    return mergeExtension({
      type: 'mcp', server_label: tool.serverLabel,
      ...(tool.serverUrl !== undefined ? { server_url: tool.serverUrl } : {}),
      ...(tool.connectorId !== undefined ? { connector_id: tool.connectorId } : {}),
      ...(tool.authorization !== undefined ? { authorization: context.sensitiveValues.resolve(tool.authorization) } : {}),
      ...(tool.headers !== undefined ? { headers: Object.fromEntries(Object.entries(tool.headers).map(([name, reference]) => [name, context.sensitiveValues.resolve(reference)])) } : {}),
      ...(tool.allowedTools !== undefined ? { allowed_tools: tool.allowedTools } : {}),
      ...(tool.requireApproval !== undefined ? { require_approval: tool.requireApproval } : {}),
    }, tool, path);
  }
  if (tool.type === 'namespace' || tool.type === 'tool_search' || tool.type === 'deferred') {
    if (depth >= MAX_NESTED_TOOL_DEPTH) {
      throw new FidelityError([{ path, feature: 'nested tool declaration exceeds the codec depth limit', fidelity: 'unsupported' }]);
    }
    const nested = tool.config['tools'];
    if (nested !== undefined && !Array.isArray(nested)) {
      throw new FidelityError([{ path: `${path}.config.tools`, feature: 'non-array configured tools', fidelity: 'unsupported' }]);
    }
    const { tools: _tools, ...config } = tool.config;
    const wireConfig = configuredToolConfigToWire(config);
    if ('type' in wireConfig) throw new FidelityError([{ path: `${path}.config.type`, feature: 'canonical field override', fidelity: 'unsupported' }]);
    return mergeExtension({
      type: tool.type,
      ...wireConfig,
      ...(Array.isArray(nested)
        ? { tools: nested.map((entry, nestedIndex) => toolDefinitionToWire(entry, nestedIndex, context, depth + 1)) }
        : {}),
    }, tool, path);
  }
  if (tool.type === 'custom') {
    // The request analysis reports a cache breakpoint here.
    const { extensions: _extensions, promptCacheBreakpoint: _mark, ...rest } = tool;
    return mergeExtension(ownFieldsToWire(rest), tool, path);
  }
  const { extensions: _extensions, ...rest } = tool;
  return mergeExtension({
    ...ownFieldsToWire(rest),
    ...(tool.type === 'code_interpreter' && typeof tool.container === 'object' ? { container: ownFieldsToWire(tool.container) } : {}),
  }, tool, path);
}

export function toolDefinitionToWire(raw: JsonValue, index: number, context: ProviderEgressContext | undefined, depth = 0): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  return tool(raw as unknown as ToolDefinition, index, context, depth);
}

function nestedFunctionSchemaTargets(rawTools: unknown, basePath: string): FunctionInputSchemaTarget[] {
  if (!Array.isArray(rawTools)) return [];
  const targets: FunctionInputSchemaTarget[] = [];
  for (const [index, raw] of rawTools.entries()) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (entry['type'] === 'function' && typeof entry['name'] === 'string') {
      targets.push({ tool: entry as unknown as FunctionTool, path: `${basePath}[${index}].parameters` });
      continue;
    }
    if (entry['type'] === 'namespace' || entry['type'] === 'tool_search' || entry['type'] === 'deferred') {
      const config = entry['config'];
      if (config !== null && typeof config === 'object' && !Array.isArray(config)) {
        targets.push(...nestedFunctionSchemaTargets((config as Record<string, unknown>)['tools'], `${basePath}[${index}].config.tools`));
      }
    }
  }
  return targets;
}

export function functionSchemaTargets(request: CanonicalResponseRequest) {
  const targets = nestedFunctionSchemaTargets(request.tools, '$.tools');
  if (!Array.isArray(request.input)) return targets;
  for (const [itemIndex, item] of request.input.entries()) {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') continue;
    targets.push(...nestedFunctionSchemaTargets(item.tools, `$.input[${itemIndex}].tools`));
  }
  return targets;
}
