import { bad, object, onlyKeys, finiteJson, string, type NativeObject } from './wire-values.js';
import {
  type ToolDefinition,
  type ToolChoice,
  type CanonicalResponseRequest,
  type ReasoningEffort,
  type SensitiveValueRegistry,
  createCanonicalIdGenerator,
  type InputItem,
} from '@tokedex/core/ir';
import { isOutputEffort } from '../efforts.js';
import { MESSAGES_SEARCH_TOOL, validAnthropicSearchOptions } from '../web-search.js';
import { cacheControl, rejectV1CacheControls } from './cache-control.js';
import {
  THINKING_DISPLAY_UPDATES_BETA,
  type NativeRequestAssociation,
  type NativeRequestBodyState,
  type CompiledAnthropicRequestHeaders,
  compiledHeaders,
  bodiesByCapability,
  fingerprint,
  headersByCapability,
} from './request-state.js';
import { assertWireRequestBounds } from '../../shared/errors.js';
import { decodeMcpServers } from '../mcp-servers.js';
import { systemItems, userItems, assistantItems } from './request-content.js';
import { validatePreservedFallbackRequest } from './fallback-fields.js';
import { issueNativeRequestPreservationMarker } from '@tokedex/core/internal/native-request-preservation';
import { toWire } from '../../shared/wire.js';
import { askedNativeBody } from './inert-fields.js';

export const COMPILED_NATIVE_KEYS = new Set([
  'model', 'system', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream',
  'stop_sequences', 'tools', 'tool_choice', 'thinking', 'output_config',
  'metadata', 'context_management',
]);

function optionalFinite(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) bad(`${path}: expected a finite number`);
  return value;
}

// Canonical tools have no carrier for eager_input_streaming or defer_loading,
// so only a preserved native body, which an Anthropic target receives
// verbatim, admits them.
function nativeTools(value: unknown, preserved: boolean): readonly ToolDefinition[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) bad('$.tools: expected an array');
  if (value.length === 0) return undefined;
  const tools = value.map((entry, index): ToolDefinition => {
    const tool = object(entry, `$.tools[${index}]`);
    if (tool.type === MESSAGES_SEARCH_TOOL || tool.type === 'web_search_20260209' || tool.type === 'web_search_20260318') {
      const path = `$.tools[${index}]`;
      onlyKeys(tool, path, ['type', 'name', 'max_uses', 'allowed_domains', 'blocked_domains', 'cache_control']);
      cacheControl(tool.cache_control, `${path}.cache_control`);
      if (tool.name !== 'web_search') bad(`${path}.name: expected "web_search"`);
      const { type: _type, name: _name, cache_control: mark, ...limits } = tool;
      const options = { ...limits, ...(mark == null ? {} : { cache_control: mark }) };
      if (Object.keys(options).length === 0) return { type: 'web_search' };
      const search: ToolDefinition = { type: 'web_search', extensions: { 'anthropic.messages': finiteJson(options, path) } };
      if (!validAnthropicSearchOptions(search)) bad(`${path}: expected a positive max_uses and at most one non-empty domain list`);
      return search;
    }
    onlyKeys(tool, `$.tools[${index}]`, ['name', 'input_schema', 'description', 'strict', 'cache_control', ...(preserved ? ['eager_input_streaming', 'defer_loading'] : [])]);
    if (tool.eager_input_streaming !== undefined && typeof tool.eager_input_streaming !== 'boolean') bad(`$.tools[${index}].eager_input_streaming: expected a boolean`);
    if (tool.defer_loading !== undefined && typeof tool.defer_loading !== 'boolean') bad(`$.tools[${index}].defer_loading: expected a boolean`);
    const breakpoint = cacheControl(tool.cache_control, `$.tools[${index}].cache_control`);
    const name = string(tool.name, `$.tools[${index}].name`);
    const schema = finiteJson(tool.input_schema, `$.tools[${index}].input_schema`);
    if (schema.type !== 'object') bad(`$.tools[${index}].input_schema.type: expected "object"`);
    if (tool.description !== undefined && typeof tool.description !== 'string') bad(`$.tools[${index}].description: expected a string`);
    if (tool.strict !== undefined && typeof tool.strict !== 'boolean') bad(`$.tools[${index}].strict: expected a boolean`);
    return {
      type: 'function', name, ...(tool.description === undefined ? {} : { description: tool.description }), parameters: schema,
      ...(tool.strict === undefined ? {} : { strict: tool.strict }),
      ...(breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint }),
    };
  });
  if (tools.some((tool) => tool.type === 'web_search') && tools.filter((tool) =>
    tool.type === 'web_search' || (tool.type === 'function' && tool.name === 'web_search')).length !== 1) {
    bad('$.tools: ambiguous web_search declaration');
  }
  return tools;
}

function nativeToolChoice(value: unknown, tools: readonly ToolDefinition[] | undefined): { readonly choice?: ToolChoice; readonly parallel?: boolean } {
  if (value === undefined) return {};
  const choice = object(value, '$.tool_choice');
  onlyKeys(choice, '$.tool_choice', choice.type === 'tool'
    ? ['type', 'name', 'disable_parallel_tool_use']
    : ['type', 'disable_parallel_tool_use']);
  const disable = choice.disable_parallel_tool_use;
  if (disable !== undefined && typeof disable !== 'boolean') bad('$.tool_choice.disable_parallel_tool_use: expected a boolean');
  const parallel = typeof disable === 'boolean' ? !disable : undefined;
  if (choice.type === 'auto') return { choice: 'auto', ...(parallel === undefined ? {} : { parallel }) };
  if (choice.type === 'none') return { choice: 'none', ...(parallel === undefined ? {} : { parallel }) };
  if (choice.type === 'any') return { choice: 'required', ...(parallel === undefined ? {} : { parallel }) };
  if (choice.type === 'tool') {
    const name = string(choice.name, '$.tool_choice.name');
    if (name === 'web_search' && tools?.some((tool) => tool.type === 'web_search')) {
      return { choice: { type: 'web_search' }, ...(parallel === undefined ? {} : { parallel }) };
    }
    if (!tools?.some((tool) => tool.type === 'function' && tool.name === name)) bad('$.tool_choice.name: must name a declared tool');
    return { choice: { type: 'function', name }, ...(parallel === undefined ? {} : { parallel }) };
  }
  bad('$.tool_choice.type: expected "auto", "none", "any", or "tool"');
}

function nativeOutputConfig(value: unknown): NativeObject | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) bad('$.output_config: expected an object');
  const output = value as NativeObject;
  if (Object.keys(output).some((key) => key !== 'effort' && key !== 'format')) {
    bad('Anthropic provider parameters are not installed on this gateway');
  }
  return output;
}

// Anthropic names no schema, but every cross-dialect json_schema carrier
// requires one, so the gateway uses the same default the public Chat
// decoder already applies to an unnamed schema.
const UNNAMED_STRUCTURED_OUTPUT = 'response';

export function nativeOutputFormat(outputConfig: NativeObject | undefined): CanonicalResponseRequest['text'] | undefined {
  const value = outputConfig?.format;
  if (value === undefined) return undefined;
  const format = object(value, '$.output_config.format');
  onlyKeys(format, '$.output_config.format', ['type', 'schema']);
  if (format.type !== 'json_schema') bad('$.output_config.format.type: expected "json_schema"');
  const schema = finiteJson(format.schema, '$.output_config.format.schema');
  if (schema.type !== 'object') bad('$.output_config.format.schema.type: expected "object"');
  return { format: { type: 'json_schema', name: UNNAMED_STRUCTURED_OUTPUT, schema } };
}

interface NativeReasoning {
  readonly reasoning?: CanonicalResponseRequest['reasoning'];
  readonly providerOptions?: CanonicalResponseRequest['providerOptions'];
}

export function nativeReasoning(thinking: unknown, outputConfig: NativeObject | undefined, betas?: readonly string[]): NativeReasoning {
  const effort = outputConfig?.effort;
  if (effort !== undefined && !isOutputEffort(effort)) {
    bad('$.output_config.effort: expected a supported effort level');
  }
  const typedEffort = effort as ReasoningEffort | undefined;
  if (thinking === undefined) return typedEffort === undefined ? {} : { reasoning: { effort: typedEffort } };
  const raw = object(thinking, '$.thinking');
  const type = raw.type;
  if (type !== 'enabled' && type !== 'adaptive' && type !== 'disabled') bad('$.thinking.type: expected "enabled", "adaptive", or "disabled"');
  const nativeDisplay = raw.display;
  if (nativeDisplay === 'updates') {
    if (type === 'disabled') bad('$.thinking.display: "updates" requires adaptive or enabled thinking');
    if (!betas?.includes(THINKING_DISPLAY_UPDATES_BETA)) bad(`$.thinking.display: "updates" requires anthropic-beta: ${THINKING_DISPLAY_UPDATES_BETA}`);
  } else if (nativeDisplay !== undefined && nativeDisplay !== null && nativeDisplay !== 'summarized' && nativeDisplay !== 'omitted') {
    bad('$.thinking.display: expected "summarized", "omitted", "updates", or null');
  }
  // The canonical request retains the caller's choice to hide reasoning text.
  // The native envelope alone carries the beta-specific progress updates.
  const display = nativeDisplay === 'updates' ? 'omitted' : nativeDisplay;
  if (type !== 'enabled' && raw.budget_tokens !== undefined) bad(`$.thinking.budget_tokens: must be omitted when thinking.type is "${type}"`);
  const unknown = Object.keys(raw).filter((key) => !['type', 'budget_tokens', 'display'].includes(key));
  if (unknown.length > 0) bad(`$.thinking.${unknown[0]}: parameter is not installed on this gateway`);
  // `disabled` asks for no reasoning rather than for a level. It canonicalizes
  // to the effort every target codec already reads as "thinking off"; whether a
  // Group can state it is fidelity admission's call, not the grammar's.
  // Anthropic's output effort still governs text and tool calls with thinking
  // off, so it stays an Anthropic option instead of contradicting `none`.
  if (type === 'disabled') {
    return {
      reasoning: { effort: 'none', ...(display === undefined ? {} : { display }) },
      ...(typedEffort === undefined ? {} : { providerOptions: { anthropic: { outputConfig: { effort: typedEffort } } } }),
    };
  }
  if (type === 'enabled') {
    const budgetTokens = optionalFinite(raw.budget_tokens, '$.thinking.budget_tokens');
    if (budgetTokens === undefined) bad('$.thinking.budget_tokens: required finite number when thinking.type is "enabled"');
    // Beside a manual budget the output effort stays an Anthropic option, as
    // beside thinking off, rather than turning this native intent adaptive.
    return {
      reasoning: { mode: 'manual', budgetTokens, ...(display === undefined ? {} : { display }) },
      ...(typedEffort === undefined ? {} : { providerOptions: { anthropic: { outputConfig: { effort: typedEffort } } } }),
    };
  }
  return { reasoning: { mode: 'adaptive', ...(typedEffort === undefined ? {} : { effort: typedEffort }), ...(display === undefined ? {} : { display }) } };
}

function nativeMetadata(value: unknown): CanonicalResponseRequest['metadata'] | undefined {
  if (value === undefined) return undefined;
  const metadata = object(value, '$.metadata');
  const output: Record<string, string> = {};
  for (const [key, entry] of Object.entries(metadata)) output[key] = string(entry, `$.metadata.${key}`);
  return output;
}

function nativeContextManagement(value: unknown): CanonicalResponseRequest['contextManagement'] | undefined {
  if (value === undefined) return undefined;
  const context = object(value, '$.context_management');
  if (!Array.isArray(context.edits)) bad('$.context_management.edits: expected an array');
  return context.edits.map((entry, index) => finiteJson(entry, `$.context_management.edits[${index}]`));
}

/** Decode the native Messages history directly; no Chat-shaped content bridge. */
export function decodeCompiledAnthropicRequest(body: unknown, association?: NativeRequestAssociation, headers?: Headers, secrets?: SensitiveValueRegistry): CanonicalResponseRequest {
  assertWireRequestBounds(body);
  const raw = object(body, '$');
  const asked = askedNativeBody(raw);
  // Same-native associations preserve reviewed opaque body extras verbatim.
  // Cross-dialect canonicalization revalidates the retained original body
  // immediately before it discards that preservation capability.
  if (association === undefined) {
    for (const key of Object.keys(asked)) if (!COMPILED_NATIVE_KEYS.has(key)) bad('Anthropic provider parameters are not installed on this gateway');
    rejectV1CacheControls(raw);
  }
  const mcpServers = decodeMcpServers(asked.mcp_servers, secrets);
  const model = raw.model;
  if (typeof model !== 'string' || model === '') bad('$.model: expected a non-empty string');
  const rawMessages = raw.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) bad('$.messages: expected a non-empty array');
  const ids = createCanonicalIdGenerator();
  const input: InputItem[] = [...systemItems(raw.system, '$.system')];
  const reasoningSlots: NativeRequestBodyState['reasoningSlots'][number][] = [];
  rawMessages.forEach((entry, index) => {
    const message = object(entry, `$.messages[${index}]`);
    onlyKeys(message, `$.messages[${index}]`, ['role', 'content', ...(association === undefined ? [] : ['output_config'])]);
    if (message.output_config !== undefined) {
      const path = `$.messages[${index}].output_config`;
      if (message.role !== 'system') bad(`${path}: only system messages carry per-message effort`);
      const config = object(message.output_config, path);
      onlyKeys(config, path, ['effort']);
      if (!isOutputEffort(config.effort)) bad(`${path}.effort: expected a supported effort level`);
    }
    if (message.role === 'user') input.push(...userItems(message.content, `$.messages[${index}].content`));
    else if (message.role === 'assistant') {
      const items = assistantItems(message.content, `$.messages[${index}].content`, ids);
      items.forEach((item, block) => {
        if (item === undefined) return;
        if (item.type === 'reasoning') reasoningSlots.push({ id: item.id!, message: index, block });
        input.push(item);
      });
    }
    // A mid-conversation instruction keeps its history position here. Only a
    // cross-dialect target without positional instructions hoists it, and that
    // hoist is a reported degradation, never a silent codec rewrite.
    else if (message.role === 'system') input.push(...systemItems(message.content, `$.messages[${index}].content`));
    else bad(`$.messages[${index}].role: expected "user", "assistant", or "system"`);
  });
  const stop = raw.stop_sequences;
  if (stop !== undefined && (!Array.isArray(stop) || !stop.every((entry) => typeof entry === 'string'))) bad('$.stop_sequences: expected an array of strings');
  const tools = nativeTools(raw.tools, association !== undefined);
  const tool = nativeToolChoice(raw.tool_choice, tools);
  const outputConfig = nativeOutputConfig(raw.output_config);
  const admittedHeaders: CompiledAnthropicRequestHeaders = association === undefined ? {} : compiledHeaders(headers);
  const { reasoning, providerOptions: reasoningOptions } = nativeReasoning(raw.thinking, outputConfig, admittedHeaders.betas);
  // Retry classification sees the canonical request, not the preserved Messages body.
  const container = typeof raw.container === 'string' ? raw.container
    : raw.container != null && typeof raw.container === 'object' && !Array.isArray(raw.container) ? finiteJson(raw.container, '$.container') : undefined;
  const providerOptions = mcpServers === undefined && container === undefined ? reasoningOptions : {
    ...reasoningOptions,
    anthropic: {
      ...reasoningOptions?.anthropic,
      ...(mcpServers === undefined ? {} : { mcpServers }),
      ...(container === undefined ? {} : { container }),
    },
  };
  const text = nativeOutputFormat(outputConfig);
  const temperature = optionalFinite(raw.temperature, '$.temperature');
  const topP = optionalFinite(raw.top_p, '$.top_p');
  const maxOutputTokens = optionalFinite(raw.max_tokens, '$.max_tokens');
  const metadata = nativeMetadata(asked.metadata);
  const contextManagement = nativeContextManagement(asked.context_management);
  if (raw.stream !== undefined && typeof raw.stream !== 'boolean') bad('$.stream: expected a boolean');
  const request: CanonicalResponseRequest = {
    model, input,
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(raw.stream === true ? { stream: true } : {}),
    ...(stop === undefined ? {} : { stop }),
    ...(tools === undefined ? {} : { tools }),
    ...(tool.choice === undefined ? {} : { toolChoice: tool.choice }),
    ...(tool.parallel === undefined ? {} : { parallelToolCalls: tool.parallel }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(text === undefined ? {} : { text }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(contextManagement === undefined ? {} : { contextManagement }),
    ...(providerOptions === undefined ? {} : { providerOptions }),
  };
  if (association !== undefined) {
    validatePreservedFallbackRequest(raw, admittedHeaders);
    const capability = issueNativeRequestPreservationMarker(request, { association, publicModel: model });
    bodiesByCapability.set(capability, Object.freeze({ originalBody: finiteJson(mcpServers === undefined ? raw : { ...raw, mcp_servers: mcpServers.map(({ authorizationToken: _token, ...server }) => toWire(server)) }, '$'), fingerprint: fingerprint(request), reasoningSlots }));
    headersByCapability.set(capability, admittedHeaders);
  }
  return request;
}
