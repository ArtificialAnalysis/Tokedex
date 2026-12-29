import { type SensitiveValueRegistry, type ToolDefinition, type JsonValue, type JsonObject, FidelityError } from '@tokedex/core/ir';
import { object, string, exactObject, exactJson, mapKnownKeys, mapKnownKeysToWire } from './wire-values.js';
import { attachExtension, extensionFor } from './content-parts.js';
import { WireParseError } from '../../shared/errors.js';
import { WIRE_TO_CANONICAL_KEYS, CANONICAL_TO_WIRE_KEYS } from './wire-keys.js';
import { mergeExtension } from '../wire-common.js';

const TOOL_KEYS = new Set([
  'type', 'name', 'description', 'format', 'search_context_size', 'user_location', 'filters',
  'vector_store_ids', 'max_num_results', 'ranking_options', 'display_width', 'display_height',
  'environment', 'container', 'model', 'quality', 'size', 'output_format', 'output_compression',
  'background', 'input_fidelity', 'moderation', 'config', 'tools',
]);

const CONFIGURED_TOOL_TYPES = new Set(['namespace', 'tool_search', 'deferred']);

export function decodeTool(raw: unknown, secrets: SensitiveValueRegistry, path: string): ToolDefinition {
  const value = object(raw, path);
  const type = string(value['type'], `${path}.type`);
  if (type === 'function') {
    const parameters = value['parameters'] === undefined
      ? undefined
      : value['parameters'] === null
        ? null
        : exactObject(value['parameters'], `${path}.parameters`);
    const outputSchema = value['output_schema'] === undefined
      ? undefined
      : value['output_schema'] === null
        ? null
        : exactObject(value['output_schema'], `${path}.output_schema`);
    return attachExtension({
      type,
      name: string(value['name'], `${path}.name`),
      ...(value['description'] === null || typeof value['description'] === 'string' ? { description: value['description'] } : {}),
      ...(parameters !== undefined ? { parameters } : {}),
      ...(value['strict'] === null || typeof value['strict'] === 'boolean' ? { strict: value['strict'] } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      ...(value['allowed_callers'] === null || Array.isArray(value['allowed_callers']) ? { allowedCallers: value['allowed_callers'] as never } : {}),
      ...(value['defer_loading'] === null || typeof value['defer_loading'] === 'boolean' ? { deferLoading: value['defer_loading'] } : {}),
    }, extensionFor(value, new Set(['type', 'name', 'description', 'parameters', 'strict', 'output_schema', 'allowed_callers', 'defer_loading'])));
  }
  if (type === 'mcp') {
    if (Object.hasOwn(value, 'authorization') && typeof value['authorization'] !== 'string') {
      throw new WireParseError(`${path}.authorization: expected a string`);
    }
    const headers = value['headers'] === undefined
      ? undefined
      : Object.fromEntries(Object.entries(object(value['headers'], `${path}.headers`)).map(([name, cleartext]) => {
          if (typeof cleartext !== 'string') throw new WireParseError(`${path}.headers.${name}: expected a string`);
          return [name, secrets.store(cleartext)];
        }));
    return attachExtension({
      type,
      serverLabel: string(value['server_label'], `${path}.server_label`),
      ...(typeof value['server_url'] === 'string' ? { serverUrl: value['server_url'] } : {}),
      ...(typeof value['connector_id'] === 'string' ? { connectorId: value['connector_id'] } : {}),
      ...(typeof value['authorization'] === 'string' ? { authorization: secrets.store(value['authorization']) } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(value['allowed_tools'] !== undefined ? { allowedTools: exactJson(value['allowed_tools'], `${path}.allowed_tools`) as never } : {}),
      ...(value['require_approval'] !== undefined ? { requireApproval: exactJson(value['require_approval'], `${path}.require_approval`) as never } : {}),
    }, extensionFor(value, new Set(['type', 'server_label', 'server_url', 'connector_id', 'authorization', 'headers', 'allowed_tools', 'require_approval'])));
  }
  const extension = extensionFor(value, TOOL_KEYS);
  if (CONFIGURED_TOOL_TYPES.has(type)) {
    const hasConfig = Object.prototype.hasOwnProperty.call(value, 'config');
    const topLevelConfig = Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== 'type' && key !== 'config' && TOOL_KEYS.has(key)),
    );
    if (hasConfig && Object.keys(topLevelConfig).length > 0) {
      throw new WireParseError(`${path}: cannot combine config with top-level configured-tool fields`);
    }
    const rawConfig = hasConfig ? object(value['config'], `${path}.config`) : topLevelConfig;
    const rawTools = rawConfig['tools'];
    let tools: JsonValue | undefined;
    if (rawTools !== undefined) {
      if (!Array.isArray(rawTools)) throw new WireParseError(`${hasConfig ? `${path}.config` : path}.tools: expected an array`);
      tools = rawTools.map((entry, index) => decodeTool(
        entry,
        secrets,
        `${hasConfig ? `${path}.config` : path}.tools[${index}]`,
      )) as unknown as JsonValue;
    }
    const config = {
      ...mapKnownKeys(rawConfig, WIRE_TO_CANONICAL_KEYS, hasConfig ? `${path}.config` : path),
      ...(tools !== undefined ? { tools } : {}),
    };
    return attachExtension({ type, config }, extension) as ToolDefinition;
  }
  const knownValue = Object.fromEntries(Object.entries(value).filter(([key]) => TOOL_KEYS.has(key)));
  const decoded = mapKnownKeys(knownValue, WIRE_TO_CANONICAL_KEYS, path);
  // A Code Interpreter container lists the files to mount as `file_ids`.
  const container = decoded['container'];
  if (type === 'code_interpreter' && container !== null && typeof container === 'object' && !Array.isArray(container)) {
    return attachExtension({ ...decoded, container: mapKnownKeys(container as Record<string, unknown>, WIRE_TO_CANONICAL_KEYS, `${path}.container`) }, extension) as unknown as ToolDefinition;
  }
  return attachExtension(decoded, extension) as unknown as ToolDefinition;
}

function toolChoiceTargetFromWire(value: unknown, path: string): JsonObject {
  const target = object(value, path);
  const decoded: Record<string, JsonValue> = {};
  for (const key of ['type', 'name'] as const) {
    if (Object.prototype.hasOwnProperty.call(target, key)) decoded[key] = exactJson(target[key], `${path}.${key}`);
  }
  if (Object.prototype.hasOwnProperty.call(target, 'server_label')) decoded['serverLabel'] = exactJson(target['server_label'], `${path}.server_label`);
  const residual = extensionFor(target, new Set(['type', 'name', 'server_label']));
  if (residual !== undefined) throw new WireParseError(`${path}: unsupported fields ${Object.keys(residual).join(', ')}`);
  return decoded;
}

export function toolChoiceFromWire(value: unknown, path: string): JsonValue {
  if (value === null || typeof value === 'string') return exactJson(value, path);
  const choice = object(value, path);
  if (choice['type'] === 'allowed_tools') {
    const residual = extensionFor(choice, new Set(['type', 'mode', 'tools']));
    if (residual !== undefined) throw new WireParseError(`${path}: unsupported fields ${Object.keys(residual).join(', ')}`);
    return {
      type: 'allowed_tools',
      mode: exactJson(choice['mode'], `${path}.mode`),
      tools: Array.isArray(choice['tools'])
        ? choice['tools'].map((entry, index) => toolChoiceTargetFromWire(entry, `${path}.tools[${index}]`))
        : exactJson(choice['tools'], `${path}.tools`),
    };
  }
  return toolChoiceTargetFromWire(choice, path);
}

export function toolToWire(tool: ToolDefinition, path: string): unknown {
  if (tool.type === 'mcp' && (tool.authorization !== undefined || tool.headers !== undefined)) {
    throw new FidelityError([{ path, feature: 'sensitive MCP credentials in public response', fidelity: 'unsupported' }]);
  }
  if (tool.type === 'function') return mergeExtension({
    type: tool.type,
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(Object.prototype.hasOwnProperty.call(tool, 'parameters') ? { parameters: tool.parameters } : {}),
    ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    ...(tool.outputSchema !== undefined ? { output_schema: tool.outputSchema } : {}),
    ...(tool.allowedCallers !== undefined ? { allowed_callers: tool.allowedCallers } : {}),
    ...(tool.deferLoading !== undefined ? { defer_loading: tool.deferLoading } : {}),
  }, tool, path);
  if (tool.type === 'namespace' || tool.type === 'tool_search' || tool.type === 'deferred') {
    const nested = tool.config['tools'];
    if (nested !== undefined && !Array.isArray(nested)) {
      throw new FidelityError([{ path: `${path}.config.tools`, feature: 'non-array configured tools', fidelity: 'unsupported' }]);
    }
    const { tools: _tools, ...config } = tool.config;
    const wireConfig = mapKnownKeysToWire(config, CANONICAL_TO_WIRE_KEYS);
    if ('type' in wireConfig) {
      throw new FidelityError([{ path: `${path}.config.type`, feature: 'canonical field override', fidelity: 'unsupported' }]);
    }
    return mergeExtension({
      type: tool.type,
      ...wireConfig,
      ...(Array.isArray(nested)
        ? { tools: nested.map((entry, index) => toolToWire(entry as unknown as ToolDefinition, `${path}.config.tools[${index}]`)) }
        : {}),
    }, tool, path);
  }
  const { extensions: _extensions, ...rest } = tool;
  if (tool.type === 'code_interpreter' && typeof tool.container === 'object') {
    return mergeExtension({ ...mapKnownKeysToWire(rest, CANONICAL_TO_WIRE_KEYS), container: mapKnownKeysToWire(tool.container, CANONICAL_TO_WIRE_KEYS) }, tool, path);
  }
  return mergeExtension(mapKnownKeysToWire(rest, CANONICAL_TO_WIRE_KEYS), tool, path);
}
